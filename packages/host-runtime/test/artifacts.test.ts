import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import {
  ARTIFACTS_CAPABILITY,
  ARTIFACTS_COMMENTS_CREATE_DRAFT_METHOD,
  ARTIFACTS_COMMENTS_LIST_METHOD,
  ARTIFACTS_COMMENTS_MARK_SENT_METHOD,
  ARTIFACTS_CREATE_USER_METHOD,
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD,
  ARTIFACTS_LIST_METHOD,
  ARTIFACTS_OPEN_LOCAL_METHOD,
  ARTIFACTS_PROMOTE_FROM_UI_CARD_METHOD,
  ARTIFACTS_RENAME_METHOD,
  ARTIFACTS_SHARES_LIST_METHOD,
  ARTIFACTS_SHARES_REMOVE_METHOD,
  ARTIFACTS_SHARES_UPSERT_METHOD,
  ARTIFACTS_UPDATE_USER_EDIT_METHOD,
  ARTIFACTS_WORKSPACE_SYNC_METHOD,
  ARTIFACT_ERROR_CODES,
  ARTIFACT_INLINE_FILE_MAX_BYTES,
  hostThreadIdSchema,
  type UiCardRecord,
} from "@codexhost/shared-contracts";
import {
  ARTIFACTS_SKILL_PREVIOUS_MANAGED_DIGESTS,
  ARTIFACTS_SKILL_VERSION,
  ArtifactsService,
  ClientChannelEvents,
  ensureArtifactsSkill,
  handleArtifactsRequest,
  routeArtifactsPostRequest,
  runArtifactCli,
  startClientChannelServer,
} from "../src/index.js";
import { prepareClientNativeThreadStart } from "../src/client-channel-host.js";
import {
  formatGroupArtifactsRule,
  formatHostSkillsPrompt,
  mergeDeveloperInstructionsWithHostSkills,
} from "../src/host-skills-prompt.js";
import { CODEXHOST_ARTIFACTS_SKILL_REFERENCES } from "../src/artifacts/skill.js";
import {
  markGroupClientChannelRoom,
  packGroupContextWithSidebarBrowserPrompt,
  prepareExternalTurnInjection,
} from "../src/sidebar-browser-prompt.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { runDelegationCli } from "../src/delegation-cli.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("ArtifactsService, RPC, CLI, and Control Routes", () => {
  it.each(["source", "explicit", "unresolved"])(
    "keeps a %s workspace binding in the assigned Thread's worktree",
    async (mode) => {
      const directory = await makeTempDir("codexhost-artifacts-data-");
      const cwd = await makeTempDir("codexhost-artifacts-worktree-");
      const projectPath = await makeTempDir("codexhost-artifacts-project-");
      const file = path.join(cwd, "report.md");
      const other = path.join(projectPath, "report.md");
      await writeFile(other, "Main checkout");
      if (mode === "source") await writeFile(file, "Worktree");
      let service = new ArtifactsService({
        directory,
        resolveThreadCwd: () => ({ cwd, projectPath: mode === "unresolved" ? null : projectPath }),
        sweepIntervalMs: 0,
      });
      try {
        const { artifact } = await service.createFromCli({
          threadId: "thread-assigned",
          title: "Report",
          ...(mode === "source"
            ? { diskFiles: [{ path: "document.md", diskPath: file }], bindWorkspace: true }
            : {
                inlineFiles: [{ path: "document.md", content: "Worktree" }],
                workspaceSyncPath: "report.md",
              }),
        });
        expect(artifact.projectPath).toBe(mode === "unresolved" ? null : projectPath);
        expect(artifact.workspaceSyncPath).toBe("report.md");
        expect(await readFile(file, "utf8")).toBe("Worktree");
        service.close();
        service = new ArtifactsService({
          directory,
          localFileOpener: async () => {},
          sweepIntervalMs: 0,
        });
        const artifactId = artifact.id;
        expect((await service.workspaceSync({ artifactId, action: "status" })).state).toBe(
          "synced",
        );
        expect((await service.openLocal({ artifactId })).path).toBe(await realpath(file));
        await writeFile(file, "Edited in the worktree");
        await service.workspaceSync({ artifactId, action: "pull", baseVersion: 1 });
        expect((await service.get({ artifactId })).artifact.headVersion).toBe(2);
        await service.updateUserEdit({ artifactId, baseVersion: 2, content: "Edited in the app" });
        expect(await readFile(file, "utf8")).toBe("Edited in the app");
        await writeFile(file, "Edited externally");
        expect((await service.get({ artifactId })).artifact.headVersion).toBe(4);
        expect(await readFile(other, "utf8")).toBe("Main checkout");
      } finally {
        service.close();
      }
    },
  );

  it("runs CLI create/update/read/list/versions/restore and enforces workspace containment + inline limits", async () => {
    const root = await makeTempDir("codexhost-artifacts-host-");
    const workspaceDir = await makeTempDir("codexhost-artifacts-ws-");
    const outsideDir = await makeTempDir("codexhost-artifacts-out-");
    const dataDir = path.join(root, "data");

    const service = new ArtifactsService({
      directory: path.join(dataDir, "artifacts"),
      resolveThreadCwd: () => workspaceDir,
      resolveActiveTurnId: () => "turn-active-1",
      sweepIntervalMs: 0,
    });
    const registry = new DelegationControlRegistry();
    const unregister = registry.register(
      {
        artifacts: service,
        listHarnesses: async () => ({ harnesses: [] }),
        inspect: async () => {
          throw new Error("unused");
        },
        start: async () => {
          throw new Error("unused");
        },
        send: async () => {
          throw new Error("unused");
        },
        cancel: async () => {
          throw new Error("unused");
        },
        read: async () => {
          throw new Error("unused");
        },
        wait: async () => {
          throw new Error("unused");
        },
        answer: async () => {
          throw new Error("unused");
        },
        list: async () => ({ threads: [], nextCursor: null }),
      },
      { harnessCatalog: true },
    );
    const controlServer = await startDelegationControlServer({
      token: "test-control-token",
      api: registry,
      environment: { CODEXHOST_DATA_DIR: dataDir },
    });

    try {
      const cliEnv: NodeJS.ProcessEnv = {
        CODEXHOST_RUNTIME_ENDPOINT: controlServer.endpoint,
        CODEXHOST_RUNTIME_TOKEN: "test-control-token",
        CODEXHOST_THREAD_ID: "thread-cli-1",
      };

      // 1. CLI create via stdin
      const createOut = await runArtifactCli({
        command: "create",
        arguments: ["--title", "RFC 001", "--file", "-", "--note", "first", "--json"],
        environment: cliEnv,
        cwd: workspaceDir,
        stdin: Readable.from(["# RFC 001\n\nOriginal paragraph.\n"]),
      });
      const created = JSON.parse(createOut) as {
        artifact: { id: string; headVersion: number; projectPath: string };
      };
      expect(created.artifact.headVersion).toBe(1);
      expect(created.artifact.projectPath).toBe(workspaceDir);
      const artifactId = created.artifact.id;

      // 2. CLI update via --patch-file / --old / --new
      const updateOut = await runArtifactCli({
        command: "update",
        arguments: [
          artifactId,
          "--base-version",
          "1",
          "--patch-file",
          "document.md",
          "--old",
          "Original paragraph.",
          "--new",
          "Updated paragraph.",
          "--json",
        ],
        environment: cliEnv,
        cwd: workspaceDir,
      });
      expect(JSON.parse(updateOut).artifact.headVersion).toBe(2);

      // 3. CLI update via --patches-stdin
      const patchesStdinOut = await runArtifactCli({
        command: "update",
        arguments: [artifactId, "--base-version", "2", "--patches-stdin", "--json"],
        environment: cliEnv,
        cwd: workspaceDir,
        stdin: Readable.from([
          JSON.stringify([{ path: "document.md", old: "Updated paragraph.", new: "Third draft." }]),
        ]),
      });
      expect(JSON.parse(patchesStdinOut).artifact.headVersion).toBe(3);

      // 4. CLI read & versions & list & restore
      const readOut = await runArtifactCli({
        command: "read",
        arguments: [artifactId, "--json"],
        environment: cliEnv,
        cwd: workspaceDir,
      });
      expect(JSON.parse(readOut).file.content).toContain("Third draft.");

      const versionsOut = await runArtifactCli({
        command: "versions",
        arguments: [artifactId, "--json"],
        environment: cliEnv,
        cwd: workspaceDir,
      });
      expect(JSON.parse(versionsOut).versions.map((v: { version: number }) => v.version)).toEqual([
        3, 2, 1,
      ]);

      const restoreOut = await runArtifactCli({
        command: "restore",
        arguments: [artifactId, "--version", "1", "--base-version", "3", "--json"],
        environment: cliEnv,
        cwd: workspaceDir,
      });
      expect(JSON.parse(restoreOut).artifact.headVersion).toBe(4);
      expect(JSON.parse(restoreOut).version.restoredFromVersion).toBe(1);

      const listOut = await runArtifactCli({
        command: "list",
        arguments: ["--query", "RFC", "--json"],
        environment: cliEnv,
        cwd: workspaceDir,
      });
      expect(JSON.parse(listOut).items.map((i: { id: string }) => i.id)).toContain(artifactId);

      // 5. Inline > 1.5 MiB fails with ARTIFACT_INLINE_TOO_LARGE
      const hugeInline = "x".repeat(ARTIFACT_INLINE_FILE_MAX_BYTES + 100);
      await expect(
        routeArtifactsPostRequest(
          service,
          "/v1/artifacts/create",
          {
            threadId: "thread-cli-1",
            title: "Huge inline",
            inlineFiles: [{ path: "document.md", content: hugeInline }],
          },
          { kind: "agent", boundThreadId: "thread-cli-1" },
        ),
      ).rejects.toMatchObject({
        details: { code: ARTIFACT_ERROR_CODES.INLINE_TOO_LARGE },
      });

      // 6. Disk file inside workspace succeeds, symlink escaping workspace is rejected
      const largeFile = path.join(workspaceDir, "large.md");
      await writeFile(largeFile, "a".repeat(ARTIFACT_INLINE_FILE_MAX_BYTES + 1024), "utf8");
      const diskCreated = (await routeArtifactsPostRequest(
        service,
        "/v1/artifacts/create",
        {
          threadId: "thread-cli-1",
          title: "Large Disk Doc",
          diskFiles: [{ path: "document.md", diskPath: largeFile }],
        },
        { kind: "agent", boundThreadId: "thread-cli-1" },
      )) as { artifact: { totalBytes: number } };
      expect(diskCreated.artifact.totalBytes).toBe(ARTIFACT_INLINE_FILE_MAX_BYTES + 1024);

      const secretOutside = path.join(outsideDir, "secret.txt");
      await writeFile(secretOutside, "secret", "utf8");
      const escapeLink = path.join(workspaceDir, "escape.md");
      await symlink(secretOutside, escapeLink);
      await expect(
        routeArtifactsPostRequest(
          service,
          "/v1/artifacts/create",
          {
            threadId: "thread-cli-1",
            title: "Escape attempt",
            diskFiles: [{ path: "document.md", diskPath: escapeLink }],
          },
          { kind: "agent", boundThreadId: "thread-cli-1" },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // 7. Bound thread spoof rejection
      await expect(
        routeArtifactsPostRequest(
          service,
          "/v1/artifacts/list",
          { threadId: "other-thread" },
          { kind: "agent", boundThreadId: "thread-cli-1" },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // 8. Host RPC handler works for read/edit/rename and returns structured conflict errors
      const listResp = await handleArtifactsRequest(
        { id: 1, method: ARTIFACTS_LIST_METHOD, params: {} },
        service,
      );
      expect("result" in listResp && (listResp.result as { items: unknown[] }).items.length).toBe(
        2,
      );

      const editResp = await handleArtifactsRequest(
        {
          id: 2,
          method: ARTIFACTS_UPDATE_USER_EDIT_METHOD,
          params: { artifactId, baseVersion: 4, content: "# Edited by user\n" },
        },
        service,
      );
      expect(
        "result" in editResp &&
          (editResp.result as { artifact: { headVersion: number } }).artifact.headVersion,
      ).toBe(5);

      const conflictResp = await handleArtifactsRequest(
        {
          id: 3,
          method: ARTIFACTS_UPDATE_USER_EDIT_METHOD,
          params: { artifactId, baseVersion: 4, content: "stale" },
        },
        service,
      );
      expect("error" in conflictResp && conflictResp.error?.data).toEqual({
        code: ARTIFACT_ERROR_CODES.VERSION_CONFLICT,
        currentVersion: 5,
        deleted: false,
      });

      const renameResp = await handleArtifactsRequest(
        {
          id: 4,
          method: ARTIFACTS_RENAME_METHOD,
          params: { artifactId, title: "RFC 001 Renamed" },
        },
        service,
      );
      expect("result" in renameResp && (renameResp.result as { title: string }).title).toBe(
        "RFC 001 Renamed",
      );

      const missingResp = await handleArtifactsRequest(
        {
          id: 5,
          method: ARTIFACTS_GET_METHOD,
          params: { artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV" },
        },
        service,
      );
      expect("error" in missingResp && missingResp.error?.data).toMatchObject({
        code: ARTIFACT_ERROR_CODES.NOT_FOUND,
      });
    } finally {
      await controlServer.close();
      unregister();
      registry.close();
      service.close();
    }
  });

  it("supports Promote RPC, Comments draft-hiding + scope isolation in CLI, Workspace sync RPC, and Shares ledger RPC", async () => {
    const root = await makeTempDir("codexhost-artifacts-w23-host-");
    const workspaceDir = await makeTempDir("codexhost-artifacts-w23-ws-");
    const dataDir = path.join(root, "data");

    const htmlCardId = "card-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const specCardId = "card-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const cards = new Map<string, UiCardRecord>([
      [
        htmlCardId,
        {
          cardId: htmlCardId,
          scope: { kind: "thread", threadId: "thread-a", turnId: "turn-1" },
          kind: "html",
          interactionMode: "passive",
          status: "pending",
          payload: {
            kind: "html",
            title: "Interactive Mockup",
            interactionMode: "passive",
            html: "<main><script>window.codexhostUi.submit({ ok: true })</script></main>",
          },
          version: 1,
          createdAt: "2026-06-05T10:00:00.000Z",
          updatedAt: "2026-06-05T10:00:00.000Z",
        },
      ],
      [
        specCardId,
        {
          cardId: specCardId,
          scope: { kind: "thread", threadId: "thread-a" },
          kind: "spec",
          interactionMode: "passive",
          status: "pending",
          payload: {
            kind: "spec",
            title: "Spec Calculator",
            interactionMode: "passive",
            nodes: [{ type: "text", content: "Hello" }],
          },
          version: 1,
          createdAt: "2026-06-05T10:00:00.000Z",
          updatedAt: "2026-06-05T10:00:00.000Z",
        },
      ],
    ]);

    const changedEvents: Array<{ artifactId?: string }> = [];
    const service = new ArtifactsService({
      directory: path.join(dataDir, "artifacts"),
      getUiCard: async (cardId) => cards.get(cardId) ?? null,
      resolveThreadCwd: () => workspaceDir,
      changed: (event) => changedEvents.push(event),
      sweepIntervalMs: 0,
    });
    const registry = new DelegationControlRegistry();
    const unregister = registry.register(
      {
        artifacts: service,
        listHarnesses: async () => ({ harnesses: [] }),
        inspect: async () => {
          throw new Error("unused");
        },
        start: async () => {
          throw new Error("unused");
        },
        send: async () => {
          throw new Error("unused");
        },
        cancel: async () => {
          throw new Error("unused");
        },
        read: async () => {
          throw new Error("unused");
        },
        wait: async () => {
          throw new Error("unused");
        },
        answer: async () => {
          throw new Error("unused");
        },
        list: async () => ({ threads: [], nextCursor: null }),
      },
      { harnessCatalog: true },
    );
    const controlServer = await startDelegationControlServer({
      token: "test-w23-token",
      api: registry,
      environment: { CODEXHOST_DATA_DIR: dataDir },
    });

    try {
      // 1. Non-HTML card promote rejected with ARTIFACT_PROMOTE_UNSUPPORTED
      const badPromote = await handleArtifactsRequest(
        {
          id: 10,
          method: ARTIFACTS_PROMOTE_FROM_UI_CARD_METHOD,
          params: { cardId: specCardId },
        },
        service,
      );
      expect("error" in badPromote && badPromote.error?.data).toMatchObject({
        code: ARTIFACT_ERROR_CODES.PROMOTE_UNSUPPORTED,
      });

      // 2. HTML card promote creates web artifact, detects window.codexhostUi, is idempotent, and reports inTrash
      const promote1 = await handleArtifactsRequest(
        {
          id: 11,
          method: ARTIFACTS_PROMOTE_FROM_UI_CARD_METHOD,
          params: { cardId: htmlCardId },
        },
        service,
      );
      expect("result" in promote1).toBe(true);
      const promotedRes = (
        promote1 as {
          result: {
            created: boolean;
            containsCardBridgeCalls: boolean;
            artifact: { id: string; kind: string; sourceUiCardId: string };
          };
        }
      ).result;
      expect(promotedRes.created).toBe(true);
      expect(promotedRes.containsCardBridgeCalls).toBe(true);
      expect(promotedRes.artifact.kind).toBe("web");
      expect(promotedRes.artifact.sourceUiCardId).toBe(htmlCardId);

      const promote2 = await handleArtifactsRequest(
        {
          id: 12,
          method: ARTIFACTS_PROMOTE_FROM_UI_CARD_METHOD,
          params: { cardId: htmlCardId },
        },
        service,
      );
      expect("result" in promote2 && (promote2.result as { created: boolean }).created).toBe(false);

      const byCards = await handleArtifactsRequest(
        {
          id: 13,
          method: ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD,
          params: { cardIds: [htmlCardId, specCardId] },
        },
        service,
      );
      expect(
        "result" in byCards &&
          Object.keys((byCards.result as { items: Record<string, unknown> }).items),
      ).toEqual([htmlCardId]);

      await service.delete(promotedRes.artifact.id);
      const promoteTrashed = await handleArtifactsRequest(
        {
          id: 14,
          method: ARTIFACTS_PROMOTE_FROM_UI_CARD_METHOD,
          params: { cardId: htmlCardId },
        },
        service,
      );
      expect("result" in promoteTrashed && promoteTrashed.result).toMatchObject({
        created: false,
        inTrash: true,
      });

      // 3. Comments RPC + Agent CLI strict draft hiding & scope isolation
      const doc = await service.createFromCli({
        threadId: "thread-a",
        title: "Agent Reviewed Doc",
        inlineFiles: [{ path: "document.md", content: "# Doc\n\nParagraph A.\n" }],
      });
      const artifactId = doc.artifact.id;

      const draftResp = await handleArtifactsRequest(
        {
          id: 20,
          method: ARTIFACTS_COMMENTS_CREATE_DRAFT_METHOD,
          params: {
            artifactId,
            anchorVersion: 1,
            anchor: { kind: "document_text", filePath: "document.md", quote: "Paragraph A." },
            body: "Private unsent draft",
            targetScope: { hostId: "local", scopeKind: "thread", threadId: "thread-a" },
          },
        },
        service,
      );
      const draftId = (draftResp as { result: { id: string } }).result.id;

      const sentAResp = await handleArtifactsRequest(
        {
          id: 21,
          method: ARTIFACTS_COMMENTS_CREATE_DRAFT_METHOD,
          params: {
            artifactId,
            anchorVersion: 1,
            anchor: { kind: "document_text", filePath: "document.md", quote: "Paragraph A." },
            body: "Fix paragraph A",
            targetScope: { hostId: "local", scopeKind: "thread", threadId: "thread-a" },
          },
        },
        service,
      );
      const sentAId = (sentAResp as { result: { id: string } }).result.id;

      const sentBResp = await handleArtifactsRequest(
        {
          id: 22,
          method: ARTIFACTS_COMMENTS_CREATE_DRAFT_METHOD,
          params: {
            artifactId,
            anchorVersion: 1,
            anchor: { kind: "general" },
            body: "Comment for thread B",
            targetScope: { hostId: "local", scopeKind: "thread", threadId: "thread-b" },
          },
        },
        service,
      );
      const sentBId = (sentBResp as { result: { id: string } }).result.id;

      await handleArtifactsRequest(
        {
          id: 23,
          method: ARTIFACTS_COMMENTS_MARK_SENT_METHOD,
          params: { commentIds: [sentAId, sentBId] },
        },
        service,
      );

      // User RPC sees all 3 comments (including draft)
      const userComments = await handleArtifactsRequest(
        { id: 24, method: ARTIFACTS_COMMENTS_LIST_METHOD, params: { artifactId } },
        service,
      );
      expect(
        "result" in userComments &&
          (userComments.result as { comments: unknown[] }).comments.length,
      ).toBe(3);

      // Agent CLI in thread-a sees ONLY sentAId (never draftId, never sentBId)
      const cliEnvA: NodeJS.ProcessEnv = {
        CODEXHOST_RUNTIME_ENDPOINT: controlServer.endpoint,
        CODEXHOST_RUNTIME_TOKEN: "test-w23-token",
        CODEXHOST_THREAD_ID: "thread-a",
      };
      const cliListA = JSON.parse(
        await runArtifactCli({
          command: "comments",
          arguments: [artifactId, "list", "--json"],
          environment: cliEnvA,
        }),
      ) as { comments: Array<{ id: string }> };
      expect(cliListA.comments.map((c) => c.id)).toEqual([sentAId]);

      // Agent CLI cannot reply/resolve unsent draft or another thread's comment
      await expect(
        runArtifactCli({
          command: "comments",
          arguments: ["reply", draftId, "--text", "peeking"],
          environment: cliEnvA,
        }),
      ).rejects.toMatchObject({ details: { code: ARTIFACT_ERROR_CODES.COMMENT_NOT_FOUND } });

      await expect(
        runArtifactCli({
          command: "comments",
          arguments: ["resolve", sentBId],
          environment: cliEnvA,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Agent CLI replies and resolves sentAId
      const replyOut = JSON.parse(
        await runArtifactCli({
          command: "comments",
          arguments: ["reply", sentAId, "--text", "Updated paragraph A", "--json"],
          environment: cliEnvA,
        }),
      ) as { replies: Array<{ authorKind: string; body: string }> };
      expect(replyOut.replies[0]).toMatchObject({
        authorKind: "agent",
        body: "Updated paragraph A",
      });

      const resolveOut = JSON.parse(
        await runArtifactCli({
          command: "comments",
          arguments: ["resolve", sentAId, "--json"],
          environment: cliEnvA,
        }),
      ) as { status: string; resolvedBy: string };
      expect(resolveOut.status).toBe("resolved");
      expect(resolveOut.resolvedBy).toBe("thread-a");

      // Without --all, resolved comment is hidden; with --all, it is returned
      const afterResolve = JSON.parse(
        await runArtifactCli({
          command: "comments",
          arguments: [artifactId, "list", "--json"],
          environment: cliEnvA,
        }),
      ) as { comments: unknown[] };
      expect(afterResolve.comments).toHaveLength(0);

      const withAll = JSON.parse(
        await runArtifactCli({
          command: "comments",
          arguments: [artifactId, "list", "--all", "--json"],
          environment: cliEnvA,
        }),
      ) as { comments: Array<{ id: string }> };
      expect(withAll.comments.map((c) => c.id)).toEqual([sentAId]);

      // 4. Workspace sync & Shares RPCs
      const syncBind = await handleArtifactsRequest(
        {
          id: 30,
          method: ARTIFACTS_WORKSPACE_SYNC_METHOD,
          params: { artifactId, action: "bind", relPath: "README.md" },
        },
        service,
      );
      expect("result" in syncBind && (syncBind.result as { state: string }).state).toBe("missing");

      const shareUpsert = await handleArtifactsRequest(
        {
          id: 31,
          method: ARTIFACTS_SHARES_UPSERT_METHOD,
          params: {
            share: {
              artifactId,
              provider: "cloudflare_byo",
              remoteRef: "cf-1",
              shareUrl: "https://artifacts.example.workers.dev/cf-1",
              accountId: "cf-acct",
              titleSnapshot: "Agent Reviewed Doc",
              publishedVersion: 1,
              revision: 1,
              accessMode: "code",
              expiresAt: null,
              publishedAt: "2026-06-05T10:10:00.000Z",
              updatedAt: "2026-06-05T10:10:00.000Z",
            },
          },
        },
        service,
      );
      expect("result" in shareUpsert).toBe(true);

      const shareList = await handleArtifactsRequest(
        { id: 32, method: ARTIFACTS_SHARES_LIST_METHOD, params: { artifactId } },
        service,
      );
      expect(
        "result" in shareList && (shareList.result as { shares: unknown[] }).shares.length,
      ).toBe(1);

      const shareRemove = await handleArtifactsRequest(
        {
          id: 33,
          method: ARTIFACTS_SHARES_REMOVE_METHOD,
          params: { artifactId, provider: "cloudflare_byo" },
        },
        service,
      );
      expect("result" in shareRemove && (shareRemove.result as { removed: boolean }).removed).toBe(
        true,
      );
      expect(changedEvents.length).toBeGreaterThan(0);
    } finally {
      await controlServer.close();
      unregister();
      registry.close();
      service.close();
    }
  });

  it("supports CLI --bind-workspace (auto-derived and explicit) plus automatic two-way sync across get/edit/update/restore", async () => {
    const root = await makeTempDir("codexhost-artifacts-w9a-host-");
    const workspaceDir = await makeTempDir("codexhost-artifacts-w9a-ws-");
    const outsideDir = await makeTempDir("codexhost-artifacts-w9a-out-");
    const dataDir = path.join(root, "data");

    const changedEvents: Array<{ artifactId?: string }> = [];
    const service = new ArtifactsService({
      directory: path.join(dataDir, "artifacts"),
      resolveThreadCwd: () => workspaceDir,
      resolveActiveTurnId: () => "turn-w9a-1",
      changed: (event) => changedEvents.push(event),
      sweepIntervalMs: 0,
    });
    const registry = new DelegationControlRegistry();
    const unregister = registry.register(
      {
        artifacts: service,
        listHarnesses: async () => ({ harnesses: [] }),
        inspect: async () => {
          throw new Error("unused");
        },
        start: async () => {
          throw new Error("unused");
        },
        send: async () => {
          throw new Error("unused");
        },
        cancel: async () => {
          throw new Error("unused");
        },
        read: async () => {
          throw new Error("unused");
        },
        wait: async () => {
          throw new Error("unused");
        },
        answer: async () => {
          throw new Error("unused");
        },
        list: async () => ({ threads: [], nextCursor: null }),
      },
      { harnessCatalog: true },
    );
    const controlServer = await startDelegationControlServer({
      token: "test-w9a-token",
      api: registry,
      environment: { CODEXHOST_DATA_DIR: dataDir },
    });

    try {
      const cliEnv: NodeJS.ProcessEnv = {
        CODEXHOST_RUNTIME_ENDPOINT: controlServer.endpoint,
        CODEXHOST_RUNTIME_TOKEN: "test-w9a-token",
        CODEXHOST_THREAD_ID: "thread-w9a-1",
      };

      // Help text documents --bind-workspace [relPath]
      const createHelp = await runArtifactCli({
        command: "create",
        arguments: ["--help"],
        environment: cliEnv,
        cwd: workspaceDir,
      });
      expect(createHelp).toContain("--bind-workspace [relPath]");

      // 1. Switch-mode --bind-workspace auto-derives relPath from local --file inside projectPath
      await mkdir(path.join(workspaceDir, "docs"), { recursive: true });
      const specPath = path.join(workspaceDir, "docs", "design.md");
      await writeFile(specPath, "# Design Spec\n\nInitial version.\n", "utf8");

      const boundDoc = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "Design Spec",
            "--file",
            "docs/design.md",
            "--bind-workspace",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as { artifact: { id: string; workspaceSyncPath: string; headVersion: number } };
      expect(boundDoc.artifact.workspaceSyncPath).toBe("docs/design.md");
      expect(boundDoc.artifact.headVersion).toBe(1);
      expect(
        (await service.workspaceSync({ artifactId: boundDoc.artifact.id, action: "status" })).state,
      ).toBe("synced");

      // 2. Explicit --bind-workspace <relPath> for web .html writes missing file atomically
      const boundWeb = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "Analytics Report",
            "--kind",
            "web",
            "--content",
            "<h1>Analytics v1</h1>",
            "--bind-workspace",
            "reports/dashboard.html",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as { artifact: { id: string; workspaceSyncPath: string } };
      expect(boundWeb.artifact.workspaceSyncPath).toBe("reports/dashboard.html");
      expect(await readFile(path.join(workspaceDir, "reports/dashboard.html"), "utf8")).toBe(
        "<h1>Analytics v1</h1>",
      );

      // 3. Switch-mode --bind-workspace for diagram .svg infers diagram.svg entry and syncs
      const svgPath = path.join(workspaceDir, "docs", "arch.svg");
      await writeFile(svgPath, "<svg><text>Arch v1</text></svg>", "utf8");
      const boundSvg = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "Arch Diagram",
            "--kind",
            "diagram",
            "--file",
            "docs/arch.svg",
            "--bind-workspace",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as { artifact: { id: string; entryPath: string; workspaceSyncPath: string } };
      expect(boundSvg.artifact.entryPath).toBe("diagram.svg");
      expect(boundSvg.artifact.workspaceSyncPath).toBe("docs/arch.svg");

      // 3b. --kind web with --file *.tsx / *.jsx infers entryPath automatically and supports --bind-workspace
      const tsxPath = path.join(workspaceDir, "reports", "Dashboard.tsx");
      await mkdir(path.join(workspaceDir, "reports"), { recursive: true });
      await writeFile(
        tsxPath,
        'import React from "react";\nexport default function App() { return <h1>KPI</h1>; }\n',
        "utf8",
      );
      const boundTsx = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "KPI Dashboard",
            "--kind",
            "web",
            "--file",
            "reports/Dashboard.tsx",
            "--bind-workspace",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as { artifact: { id: string; entryPath: string; workspaceSyncPath: string } };
      expect(boundTsx.artifact.entryPath).toBe("Dashboard.tsx");
      expect(boundTsx.artifact.workspaceSyncPath).toBe("reports/Dashboard.tsx");

      const jsxPath = path.join(workspaceDir, "reports", "App.jsx");
      await writeFile(
        jsxPath,
        "export default function App() { return <main>Hi</main>; }\n",
        "utf8",
      );
      const createdJsx = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "JSX Widget",
            "--kind",
            "web",
            "--file",
            "reports/App.jsx",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as { artifact: { id: string; entryPath: string } };
      expect(createdJsx.artifact.entryPath).toBe("App.jsx");

      // 4. Invalid extension or outside file rejects cleanly BEFORE creating an orphan artifact
      const countBeforeInvalid = (await service.list()).items.length;
      await expect(
        runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "Bad Ext",
            "--content",
            "export const x = 1;",
            "--bind-workspace",
            "src/app.ts",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ).rejects.toMatchObject({
        details: { code: ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH },
      });

      const outsideMd = path.join(outsideDir, "outside.md");
      await writeFile(outsideMd, "# Outside\n", "utf8");
      await expect(
        runArtifactCli({
          command: "create",
          arguments: ["--title", "Outside File", "--file", outsideMd, "--bind-workspace"],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ).rejects.toMatchObject({
        details: { code: ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH },
      });

      await expect(
        runArtifactCli({
          command: "create",
          arguments: ["--title", "No File", "--content", "hello", "--bind-workspace"],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect((await service.list()).items.length).toBe(countBeforeInvalid);

      // 5. Auto-pull on get() when disk is ahead (and NOT when reading historical version)
      await writeFile(specPath, "# Design Spec\n\nEdited externally in IDE.\n", "utf8");
      const historical = await service.get({ artifactId: boundDoc.artifact.id, version: 1 });
      expect(historical.artifact.headVersion).toBe(1);

      const eventsBeforePull = changedEvents.length;
      const latestAfterPull = await service.get({ artifactId: boundDoc.artifact.id });
      expect(latestAfterPull.artifact.headVersion).toBe(2);
      expect(latestAfterPull.version.authorKind).toBe("sync");
      expect(changedEvents.length).toBeGreaterThan(eventsBeforePull);

      // CLI read also sees the auto-pulled disk content cleanly
      await writeFile(specPath, "# Design Spec\n\nEdited again in IDE.\n", "utf8");
      const cliRead = JSON.parse(
        await runArtifactCli({
          command: "read",
          arguments: [boundDoc.artifact.id, "--json"],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as { artifact: { headVersion: number }; file: { version: number; content: string } };
      expect(cliRead.artifact.headVersion).toBe(3);
      expect(cliRead.file.version).toBe(3);
      expect(cliRead.file.content).toContain("Edited again in IDE.");

      // 6. Auto-push on updateUserEdit, updateFromCli, restoreVersion, and restoreFromCli
      await service.updateUserEdit({
        artifactId: boundDoc.artifact.id,
        baseVersion: 3,
        content: "# Design Spec\n\nEdited in Artifact UI.\n",
      });
      expect(await readFile(specPath, "utf8")).toBe("# Design Spec\n\nEdited in Artifact UI.\n");

      await runArtifactCli({
        command: "update",
        arguments: [
          boundDoc.artifact.id,
          "--base-version",
          "4",
          "--patch-file",
          "document.md",
          "--old",
          "Edited in Artifact UI.",
          "--new",
          "Patched by Agent CLI.",
          "--json",
        ],
        environment: cliEnv,
        cwd: workspaceDir,
      });
      expect(await readFile(specPath, "utf8")).toBe("# Design Spec\n\nPatched by Agent CLI.\n");

      await service.restoreVersion({
        artifactId: boundDoc.artifact.id,
        targetVersion: 1,
        baseVersion: 5,
      });
      expect(await readFile(specPath, "utf8")).toBe("# Design Spec\n\nInitial version.\n");

      await runArtifactCli({
        command: "restore",
        arguments: [boundDoc.artifact.id, "--version", "5", "--base-version", "6", "--json"],
        environment: cliEnv,
        cwd: workspaceDir,
      });
      expect(await readFile(specPath, "utf8")).toBe("# Design Spec\n\nPatched by Agent CLI.\n");

      // 7. Diverged conflict protection: external IDE edit + artifact edit NEVER overwrites disk
      await writeFile(specPath, "# Design Spec\n\nConcurrent IDE edit.\n", "utf8");
      await service.updateUserEdit({
        artifactId: boundDoc.artifact.id,
        baseVersion: 7,
        content: "# Design Spec\n\nConcurrent UI edit.\n",
      });
      expect(await readFile(specPath, "utf8")).toBe("# Design Spec\n\nConcurrent IDE edit.\n");
      expect(
        (await service.workspaceSync({ artifactId: boundDoc.artifact.id, action: "status" })).state,
      ).toBe("diverged");

      // 8. Wave 11A multi-format CLI inference (--kind omitted, --entry auto-inferred, --bind-workspace)
      await mkdir(path.join(workspaceDir, "exports"), { recursive: true });
      await mkdir(path.join(workspaceDir, "assets"), { recursive: true });

      const csvPath = path.join(workspaceDir, "exports", "metrics.csv");
      await writeFile(csvPath, "service,p99_ms\napi,42\nworker,18\n", "utf8");
      const createdCsv = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "Latency Metrics",
            "--file",
            "exports/metrics.csv",
            "--bind-workspace",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as {
        artifact: { id: string; kind: string; entryPath: string; workspaceSyncPath: string };
        files: Array<{ mediaType: string }>;
      };
      expect(createdCsv.artifact.kind).toBe("data");
      expect(createdCsv.artifact.entryPath).toBe("metrics.csv");
      expect(createdCsv.artifact.workspaceSyncPath).toBe("exports/metrics.csv");
      expect(createdCsv.files[0]!.mediaType).toBe("text/csv");

      const jsonPath = path.join(workspaceDir, "exports", "schema.json");
      await writeFile(
        jsonPath,
        '{"type":"object","properties":{"id":{"type":"string"}}}\n',
        "utf8",
      );
      const createdJson = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "Exported API Schema",
            "--kind",
            "data",
            "--file",
            "exports/schema.json",
            "--bind-workspace",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as { artifact: { id: string; kind: string; entryPath: string; workspaceSyncPath: string } };
      expect(createdJson.artifact.kind).toBe("data");
      expect(createdJson.artifact.entryPath).toBe("schema.json");
      expect(createdJson.artifact.workspaceSyncPath).toBe("exports/schema.json");

      const pngBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x01, 0xfe,
      ]);
      const pngPath = path.join(workspaceDir, "assets", "hero.png");
      await writeFile(pngPath, pngBytes);
      const createdPng = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "Hero Graphic",
            "--file",
            "assets/hero.png",
            "--bind-workspace",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as {
        artifact: { id: string; kind: string; entryPath: string; workspaceSyncPath: string };
        files: Array<{ mediaType: string }>;
      };
      expect(createdPng.artifact.kind).toBe("image");
      expect(createdPng.artifact.entryPath).toBe("hero.png");
      expect(createdPng.artifact.workspaceSyncPath).toBe("assets/hero.png");
      expect(createdPng.files[0]!.mediaType).toBe("image/png");
      const readBackPng = await service.readFile({ artifactId: createdPng.artifact.id });
      expect(readBackPng.encoding).toBe("base64");
      expect(Buffer.from(readBackPng.content, "base64").equals(pngBytes)).toBe(true);

      const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xff]);
      const pdfPath = path.join(workspaceDir, "docs", "report.pdf");
      await writeFile(pdfPath, pdfBytes);
      const createdPdf = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "Q4 Audit Report",
            "--file",
            "docs/report.pdf",
            "--bind-workspace",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as {
        artifact: { id: string; kind: string; entryPath: string; workspaceSyncPath: string };
        files: Array<{ mediaType: string }>;
      };
      expect(createdPdf.artifact.kind).toBe("document");
      expect(createdPdf.artifact.entryPath).toBe("report.pdf");
      expect(createdPdf.artifact.workspaceSyncPath).toBe("docs/report.pdf");
      expect(createdPdf.files[0]!.mediaType).toBe("application/pdf");

      const docxPath = path.join(workspaceDir, "docs", "spec.docx");
      await writeFile(docxPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x14, 0xff]));
      const createdDocx = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "Product Spec",
            "--file",
            "docs/spec.docx",
            "--bind-workspace",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as {
        artifact: { id: string; kind: string; entryPath: string; workspaceSyncPath: string };
        files: Array<{ mediaType: string }>;
      };
      expect(createdDocx.artifact.kind).toBe("document");
      expect(createdDocx.artifact.entryPath).toBe("spec.docx");
      expect(createdDocx.artifact.workspaceSyncPath).toBe("docs/spec.docx");
      expect(createdDocx.files[0]!.mediaType).toBe(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      );

      const pptxPath = path.join(workspaceDir, "docs", "deck.pptx");
      await writeFile(pptxPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x15, 0xfe]));
      const createdPptx = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "Architecture Deck",
            "--file",
            "docs/deck.pptx",
            "--bind-workspace",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as {
        artifact: { id: string; kind: string; entryPath: string; workspaceSyncPath: string };
        files: Array<{ mediaType: string }>;
      };
      expect(createdPptx.artifact.kind).toBe("document");
      expect(createdPptx.artifact.entryPath).toBe("deck.pptx");
      expect(createdPptx.artifact.workspaceSyncPath).toBe("docs/deck.pptx");
      expect(createdPptx.files[0]!.mediaType).toBe(
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      );

      const boardPath = path.join(workspaceDir, "docs", "board.excalidraw");
      await writeFile(
        boardPath,
        JSON.stringify({ type: "excalidraw", version: 2, elements: [] }),
        "utf8",
      );
      const createdBoard = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "System Whiteboard",
            "--file",
            "docs/board.excalidraw",
            "--bind-workspace",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as {
        artifact: { id: string; kind: string; entryPath: string; workspaceSyncPath: string };
        files: Array<{ mediaType: string }>;
      };
      expect(createdBoard.artifact.kind).toBe("diagram");
      expect(createdBoard.artifact.entryPath).toBe("board.excalidraw");
      expect(createdBoard.artifact.workspaceSyncPath).toBe("docs/board.excalidraw");
      expect(createdBoard.files[0]!.mediaType).toBe("application/vnd.excalidraw+json");

      const dataList = JSON.parse(
        await runArtifactCli({
          command: "list",
          arguments: ["--kind", "data", "--json"],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as { items: Array<{ id: string }> };
      expect(dataList.items.map((item) => item.id).sort()).toEqual(
        [createdCsv.artifact.id, createdJson.artifact.id].sort(),
      );

      const imageList = JSON.parse(
        await runArtifactCli({
          command: "list",
          arguments: ["--kind", "image", "--json"],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as { items: Array<{ id: string }> };
      expect(imageList.items.map((item) => item.id)).toEqual([createdPng.artifact.id]);
    } finally {
      await controlServer.close();
      unregister();
      registry.close();
      service.close();
    }
  });

  it("routes CLI & control-route delete by ownership: unregisters workspace-bound artifacts immediately without touching local files and trashes self-hosted artifacts", async () => {
    const root = await makeTempDir("codexhost-artifacts-delete-host-");
    const workspaceDir = await makeTempDir("codexhost-artifacts-delete-ws-");
    const dataDir = path.join(root, "data");
    const changedEvents: Array<{ artifactId?: string; threadId?: string; roomId?: string }> = [];

    const service = new ArtifactsService({
      directory: path.join(dataDir, "artifacts"),
      resolveThreadCwd: () => workspaceDir,
      resolveActiveTurnId: () => "turn-del-1",
      changed: (event) => changedEvents.push(event),
      sweepIntervalMs: 0,
    });
    const registry = new DelegationControlRegistry();
    const unregister = registry.register(
      {
        artifacts: service,
        listHarnesses: async () => ({ harnesses: [] }),
        inspect: async () => {
          throw new Error("unused");
        },
        start: async () => {
          throw new Error("unused");
        },
        send: async () => {
          throw new Error("unused");
        },
        cancel: async () => {
          throw new Error("unused");
        },
        read: async () => {
          throw new Error("unused");
        },
        wait: async () => {
          throw new Error("unused");
        },
        answer: async () => {
          throw new Error("unused");
        },
        list: async () => ({ threads: [], nextCursor: null }),
      },
      { harnessCatalog: true },
    );
    const controlServer = await startDelegationControlServer({
      token: "test-delete-token",
      api: registry,
      environment: { CODEXHOST_DATA_DIR: dataDir },
    });

    try {
      const cliEnv: NodeJS.ProcessEnv = {
        CODEXHOST_RUNTIME_ENDPOINT: controlServer.endpoint,
        CODEXHOST_RUNTIME_TOKEN: "test-delete-token",
        CODEXHOST_THREAD_ID: "thread-del-1",
      };

      // Help output documents delete command and dual-path behavior
      const topHelp = await runArtifactCli({
        command: "--help",
        arguments: [],
        environment: cliEnv,
        cwd: workspaceDir,
      });
      expect(topHelp).toContain("delete");
      const deleteHelp = await runArtifactCli({
        command: "delete",
        arguments: ["--help"],
        environment: cliEnv,
        cwd: workspaceDir,
      });
      expect(deleteHelp).toContain("codexhost artifact delete <artifactId> [--json]");
      expect(deleteHelp).toContain("never deletes local project files");
      expect(deleteHelp).toContain("Trash");

      // 1. Self-hosted artifact -> soft-deleted to Trash (disposition: "trashed") and restorable
      const hostedCreated = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "Standalone Notes",
            "--content",
            "# Standalone\n\nTemporary deliverable.\n",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as { artifact: { id: string; workspaceSyncPath: string | null } };
      const hostedId = hostedCreated.artifact.id;
      expect(hostedCreated.artifact.workspaceSyncPath).toBeNull();

      const eventsBeforeHostedDelete = changedEvents.length;
      const hostedDeleteJson = JSON.parse(
        await runArtifactCli({
          command: "delete",
          arguments: [hostedId, "--json"],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as {
        disposition: string;
        artifact: { id: string; title: string; deletedAt: string | null };
      };
      expect(hostedDeleteJson.disposition).toBe("trashed");
      expect(hostedDeleteJson.artifact.id).toBe(hostedId);
      expect(hostedDeleteJson.artifact.title).toBe("Standalone Notes");
      expect(hostedDeleteJson.artifact.deletedAt).not.toBeNull();
      expect(changedEvents.length).toBeGreaterThan(eventsBeforeHostedDelete);
      expect(changedEvents.at(-1)?.artifactId).toBe(hostedId);

      // Hidden from default list, visible with includeDeleted, and restorable from Trash
      expect((await service.list()).items.map((item) => item.id)).not.toContain(hostedId);
      const deletedList = await service.list({ includeDeleted: true });
      expect(deletedList.items.find((item) => item.id === hostedId)?.deletedAt).not.toBeNull();
      const restoredHosted = await service.restoreDeleted(hostedId);
      expect(restoredHosted.deletedAt).toBeNull();
      expect((await service.list()).items.map((item) => item.id)).toContain(hostedId);

      // Default text output for self-hosted artifact
      const hostedDeleteText = await runArtifactCli({
        command: "delete",
        arguments: [hostedId],
        environment: cliEnv,
        cwd: workspaceDir,
      });
      expect(hostedDeleteText).toBe(
        `Moved self-hosted artifact ${hostedId} ("Standalone Notes") to Trash (30-day retention).\n`,
      );

      // 2. Workspace-bound artifact -> immediately unregistered (disposition: "unregistered"), NOT in Trash, local file untouched
      await mkdir(path.join(workspaceDir, "docs"), { recursive: true });
      const localFile = path.join(workspaceDir, "docs", "spec.md");
      const originalContent = "# Local Spec\n\nMust never be removed from disk.\n";
      await writeFile(localFile, originalContent, "utf8");

      const boundCreated = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "Bound Spec",
            "--file",
            "docs/spec.md",
            "--bind-workspace",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as { artifact: { id: string; workspaceSyncPath: string } };
      const boundId = boundCreated.artifact.id;
      expect(boundCreated.artifact.workspaceSyncPath).toBe("docs/spec.md");

      const eventsBeforeBoundDelete = changedEvents.length;
      const boundDeleteText = await runArtifactCli({
        command: "delete",
        arguments: [boundId],
        environment: cliEnv,
        cwd: workspaceDir,
      });
      expect(boundDeleteText).toBe(
        `Unregistered artifact ${boundId} ("Bound Spec") from library (local project file untouched).\n`,
      );
      expect(changedEvents.length).toBeGreaterThan(eventsBeforeBoundDelete);
      expect(changedEvents.at(-1)?.artifactId).toBe(boundId);

      // Local file on disk is completely intact
      expect(await readFile(localFile, "utf8")).toBe(originalContent);

      // Completely removed from library (not even present in Trash / includeDeleted)
      expect((await service.list()).items.map((item) => item.id)).not.toContain(boundId);
      expect(
        (await service.list({ includeDeleted: true })).items.map((item) => item.id),
      ).not.toContain(boundId);
      await expect(
        service.get({ artifactId: boundId, includeDeleted: true }),
      ).rejects.toMatchObject({ code: ARTIFACT_ERROR_CODES.NOT_FOUND });

      // JSON output for workspace-bound unregister
      const boundCreated2 = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "Bound Spec JSON",
            "--file",
            "docs/spec.md",
            "--bind-workspace",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as { artifact: { id: string } };
      const boundDeleteJson = JSON.parse(
        await runArtifactCli({
          command: "delete",
          arguments: [boundCreated2.artifact.id, "--json"],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as { disposition: string; artifact: { id: string; workspaceSyncPath: string | null } };
      expect(boundDeleteJson.disposition).toBe("unregistered");
      expect(boundDeleteJson.artifact.id).toBe(boundCreated2.artifact.id);
      expect(boundDeleteJson.artifact.workspaceSyncPath).toBe("docs/spec.md");
      expect(await readFile(localFile, "utf8")).toBe(originalContent);
      expect(
        (await service.list({ includeDeleted: true })).items.map((item) => item.id),
      ).not.toContain(boundCreated2.artifact.id);

      // 3. Invalid arguments, missing artifact, and unauthorized callers fail cleanly
      await expect(
        runArtifactCli({
          command: "delete",
          arguments: ["not-a-valid-id"],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

      await expect(
        runArtifactCli({
          command: "delete",
          arguments: ["art_01ARZ3NDEKTSV4RRFFQ69G5FAV"],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ).rejects.toMatchObject({
        code: "THREAD_NOT_FOUND",
        details: { code: ARTIFACT_ERROR_CODES.NOT_FOUND },
      });

      await expect(
        runArtifactCli({
          command: "delete",
          arguments: [hostedId, "extra-arg"],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

      await expect(
        runArtifactCli({
          command: "delete",
          arguments: [hostedId, "--unknown-flag"],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

      await expect(
        routeArtifactsPostRequest(
          service,
          "/v1/artifacts/delete",
          { threadId: "thread-del-1", artifactId: hostedId },
          undefined,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await controlServer.close();
      unregister();
      registry.close();
      service.close();
    }
  });
});

describe("Artifacts Skill, Native Desktop Zero-Pollution Gate, and ClientChannel Compat", () => {
  it("installs concise v9 SKILL.md plus references idempotently, upgrades cleanly from v8, and protects user edits", async () => {
    const dataDir = await makeTempDir("codexhost-artifacts-skill-");
    const first = await ensureArtifactsSkill({ dataDirectory: dataDir });
    expect(first.status).toBe("installed");
    expect(first.version).toBe(ARTIFACTS_SKILL_VERSION);
    expect(ARTIFACTS_SKILL_VERSION).toBe(9);
    expect(ARTIFACTS_SKILL_PREVIOUS_MANAGED_DIGESTS).toEqual([
      "d0197d667ce107c07a5668e9ac57e5a3ecb2f7708a33945165f20eb8b15943c4",
      "d1d341459d4af4b547e1cfa8537d9ebd2e7802927d9901bad736fcf2e8746aaf",
      "16d24f31a15bfe973bb1f800f8e7e9a4f1e50fc838f9c4d882a55ed380cc4a91",
      "bd2c56452126c8d960f5290c60af721fa6caff58359af79e8f6657b64c9d0a8a",
      "c88830fa223fa032e5a1a431542aa49dc023ae1057de08d8402298b20e382652",
      "cf4052aa5221362cc50c7a9df2dd722d70d11860ca169ce9c853a6bb027ebaba",
      "e9f16acda103fe6492395512c338aad8f5bcd49cc3935a11fb52a1a197627aab",
      "74e9646bdba7050ce5b164a20cfc95435846f44a847badfd98b96871a875dde0",
    ]);
    const skillDir = path.join(dataDir, "skills", "codexhost-artifacts");
    expect(first.path).toBe(path.join(skillDir, "SKILL.md"));

    // Main SKILL.md stays concise (progressive disclosure) and links all 3 reference docs
    const content = await readFile(first.path, "utf8");
    expect(content.trimEnd().split("\n").length).toBeLessThanOrEqual(80);
    expect(content).toContain("version: 9");
    expect(content).toContain("codexhost artifact");
    expect(content).toContain("`delete`");
    expect(content).toContain("codexhost://artifact/<id>");
    expect(content).toContain("## When to Create an Artifact");
    expect(content).toContain("Explicit user request only");
    expect(content).toContain("UI/frontend screenshots");
    expect(content).toContain("when genuinely in doubt, keep it in chat");
    expect(content).toContain(".pdf");
    expect(content).toContain(".docx");
    expect(content).toContain(".pptx");
    expect(content).toContain(".excalidraw");
    expect(content).toContain("`data`");
    expect(content).toContain("`image`");
    expect(content).toContain("--bind-workspace");
    expect(content).toContain("package.json");
    expect(content).toContain("tsconfig.json");
    expect(content).toContain("README.md");
    expect(content).toContain("CHANGELOG.md");
    expect(content).toContain("AGENTS.md");
    expect(content).toContain("references/diagrams.md");
    expect(content).toContain("references/web-offline.md");
    expect(content).toContain("references/comments-and-revisions.md");
    expect(content).not.toContain("1.5 MiB");

    // All 3 references/*.md files are installed atomically alongside SKILL.md
    expect(Object.keys(CODEXHOST_ARTIFACTS_SKILL_REFERENCES).sort()).toEqual([
      "references/comments-and-revisions.md",
      "references/diagrams.md",
      "references/web-offline.md",
    ]);
    const diagramsRef = await readFile(path.join(skillDir, "references", "diagrams.md"), "utf8");
    expect(diagramsRef).toContain("diagram.mmd");
    expect(diagramsRef).toContain("diagram.svg");
    expect(diagramsRef).toContain('"type": "excalidraw"');
    expect(diagramsRef).toContain("fontFamily: 2");
    expect(diagramsRef).toContain("boundElements");
    expect(diagramsRef).toContain("artifact read <artifactId> --json");

    const webRef = await readFile(path.join(skillDir, "references", "web-offline.md"), "utf8");
    expect(webRef).toContain("about:srcdoc");
    expect(webRef).toContain("connect-src 'none'");
    expect(webRef).toContain("export default function App()");
    expect(webRef).toContain("--dsw-*");
    expect(webRef).toContain("window.codexhostUi");

    const commentsRef = await readFile(
      path.join(skillDir, "references", "comments-and-revisions.md"),
      "utf8",
    );
    expect(commentsRef).toContain("<artifact-annotations>");
    expect(commentsRef).toContain("artifact comments <artifactId> list");
    expect(commentsRef).toContain("ARTIFACT_VERSION_CONFLICT");
    expect(commentsRef).toContain("artifact restore");

    const second = await ensureArtifactsSkill({ dataDirectory: dataDir });
    expect(second.status).toBe("current");

    // Missing reference is repaired idempotently while user-edited reference is preserved
    const diagramsRefPath = path.join(skillDir, "references", "diagrams.md");
    const webRefPath = path.join(skillDir, "references", "web-offline.md");
    await rm(diagramsRefPath);
    await writeFile(webRefPath, "# custom web reference\n", "utf8");
    const repaired = await ensureArtifactsSkill({ dataDirectory: dataDir });
    expect(repaired.status).toBe("current");
    expect(await readFile(diagramsRefPath, "utf8")).toBe(
      CODEXHOST_ARTIFACTS_SKILL_REFERENCES["references/diagrams.md"],
    );
    expect(await readFile(webRefPath, "utf8")).toBe("# custom web reference\n");

    // Exact v8 managed SKILL.md upgrades cleanly to v9 via PREVIOUS_MANAGED_DIGESTS (no conflict)
    const v8Content = `---
name: codexhost-artifacts
version: 8
description: >
  Create, read, patch, version, restore, and respond to comments on standalone durable
  CodexHost Artifacts (documents, diagrams/whiteboards, offline web bundles, data
  reports/schemas, and visual images) via \`codexhost artifact\`.
---

# CodexHost Artifacts

Use only inside a CodexHost-managed session (\`CODEXHOST_CLI_PATH\`, \`CODEXHOST_RUNTIME_TOKEN\`,
and \`CODEXHOST_THREAD_ID\` / \`CODEX_THREAD_ID\` set).

## Deliverable Kinds

Proactively register substantial, self-contained deliverables the user will read, annotate,
revise, diff, sync, export, or share (even if they do not say "artifact"):

| Kind | Extensions | Use for |
| --- | --- | --- |
| \`document\` | \`.md\`/\`.markdown\`, \`.pdf\`, \`.docx\`, \`.pptx\` | Specs, RFCs, PRDs, audits, runbooks, slide decks, formal reports (>15–20 lines for Markdown) |
| \`diagram\` | \`.mmd\`/\`.mermaid\`, \`.svg\`, \`.excalidraw\` | Standalone Mermaid, pure-SVG, or editable Excalidraw whiteboards |
| \`web\` | \`.html\`/\`.htm\`, \`.jsx\`/\`.tsx\` | Offline interactive HTML or React JSX/TSX pages, dashboards, prototypes |
| \`data\` | \`.csv\`/\`.tsv\`, \`.xlsx\`/\`.xls\`, \`.json\`, \`.yaml\`/\`.yml\`, \`.toml\`, \`.xml\` | Analysis outputs, benchmark spreadsheets, exported datasets, standalone API schemas |
| \`image\` | \`.png\`, \`.jpg\`/\`.jpeg\`, \`.webp\`, \`.gif\` | Generated visual images, rendered charts, mockups, illustrations |

\`--kind\` and \`--entry\` infer automatically from \`--file <path>\`. Only write into the project
directory and pass \`--bind-workspace\` (or \`--bind-workspace <relPath>\`) when the user asks to
save to a project path or the deliverable belongs in the repository; otherwise pass \`--file -\`
or a temporary file without \`--bind-workspace\` so standalone deliverables do not clutter the repo.

## Do NOT Auto-Register

Keep artifacts focused on standalone deliverables: never auto-register repository source code,
lockfiles, project configs (\`package.json\`, \`tsconfig.json\`, linter/bundler/CI files), meta
files (\`README.md\`, \`CHANGELOG.md\`, \`CONTRIBUTING.md\`, \`LICENSE*\`, \`AGENTS.md\`, \`SKILL.md\`,
\`.github/**\`, \`dist/**\`, \`node_modules/**\`), icon assets, test fixtures/snapshots, small
edits to unbound files, short chat answers, or ephemeral interactive cards (use \`codexhost-ui\`).

## Core Commands

- **Create**:
  \`"$CODEXHOST_CLI_PATH" artifact create --title "<Title>" --file <path|-> [--kind <kind>] [--entry <relPath>] [--files-dir <dir>] [--bind-workspace [relPath]] [--json]\`
- **Update** (always pass current \`--base-version <N>\`):
  \`"$CODEXHOST_CLI_PATH" artifact update <id> --base-version <N> --patch-file <relPath> --old "<exact>" --new "<replacement>" [--json]\`
  Use \`--patches-stdin\` for atomic multi-patch JSON, or \`--file <path|relPath=localPath>\` / \`--files-dir <dir>\` to replace or add files.
- **Inspect & manage**: \`read\`, \`list\`, \`versions\`, \`restore\`, \`delete\` (unregisters
  workspace-bound artifacts immediately without deleting local files, or moves self-hosted
  artifacts to Trash), \`comments\` — call \`create\` / \`update\` directly with the flags above (no
  need to probe \`--help\` or \`list\` first unless you need extra options or must locate an existing
  artifact).
- **Delivery**: revise existing artifacts in place via \`artifact update\` instead of spawning
  duplicates; reply with a 2–3 line summary and \`[Title](codexhost://artifact/<id>)\` (or
  \`?v=N\`) rather than pasting the full content back into chat.

## Mode-Specific References

Read only the reference needed for the current task:

- Creating or revising \`--kind diagram\` (Mermaid, SVG, or Excalidraw whiteboard) → read [\`references/diagrams.md\`](references/diagrams.md)
- Creating or revising \`--kind web\` (offline HTML or React JSX/TSX sandbox) → read [\`references/web-offline.md\`](references/web-offline.md)
- Addressing \`<artifact-annotations>\` user comments or resolving \`ARTIFACT_VERSION_CONFLICT\` → read [\`references/comments-and-revisions.md\`](references/comments-and-revisions.md)
`;
    await writeFile(first.path, v8Content, "utf8");
    const upgradedFromV8 = await ensureArtifactsSkill({ dataDirectory: dataDir });
    expect(upgradedFromV8.status).toBe("updated");
    expect(upgradedFromV8.version).toBe(9);
    expect(await readFile(first.path, "utf8")).toBe(content);

    // User-customized SKILL.md returns conflict without overwriting SKILL.md or references
    await writeFile(first.path, "# custom user skill\n", "utf8");
    await rm(diagramsRefPath);
    const conflict = await ensureArtifactsSkill({ dataDirectory: dataDir });
    expect(conflict.status).toBe("conflict");
    expect(await readFile(first.path, "utf8")).toBe("# custom user skill\n");
    await expect(stat(diagramsRefPath)).rejects.toMatchObject({ code: "ENOENT" });

    // Known prior managed digest upgrades cleanly to v9 and restores references
    const upgraded = await ensureArtifactsSkill({
      dataDirectory: dataDir,
      previousManagedDigests: [conflict.digest],
    });
    expect(upgraded.status).toBe("updated");
    expect(upgraded.version).toBe(9);
    expect(await readFile(diagramsRefPath, "utf8")).toBe(
      CODEXHOST_ARTIFACTS_SKILL_REFERENCES["references/diagrams.md"],
    );
  });

  it("folds codexhost-artifacts into <codexhost_skills> with balanced criteria and explicit-only image rule, injecting ZERO prompt for native Desktop/ephemeral/delegated/schedule origins", async () => {
    const dataDir = "/tmp/test-codexhost-data";
    const env = { CODEXHOST_DATA_DIR: dataDir };

    // Single <codexhost_skills> block with deduplication and balanced trigger criteria
    const initial = formatHostSkillsPrompt({ uiCards: true, dataDirectory: dataDir });
    const merged = mergeDeveloperInstructionsWithHostSkills(initial, {
      artifacts: true,
      dataDirectory: dataDir,
    });
    expect(merged).toContain("- codexhost-ui (");
    expect(merged).toContain("- codexhost-artifacts (");
    expect(merged!.match(/<codexhost_skills>/gu)?.length).toBe(1);

    const artifactsOnlyPrompt = formatHostSkillsPrompt({
      artifacts: true,
      dataDirectory: dataDir,
      platform: "linux",
    })!;
    const artifactEntryLine = artifactsOnlyPrompt
      .split("\n")
      .find((line) => line.startsWith("- codexhost-artifacts ("))!;
    const artifactEntryBody = artifactEntryLine.slice(artifactEntryLine.indexOf("): ") + 3);
    expect(artifactEntryBody.length).toBeGreaterThanOrEqual(520);
    expect(artifactEntryBody.length).toBeLessThanOrEqual(760);
    for (const token of [
      "substantial (>15-20 lines)",
      "self-contained",
      "Markdown/PDF/Word/PPT",
      "Excalidraw",
      "React",
      "CSV/Excel/JSON/YAML",
      "project-path",
      "explicitly asks to save an image as an artifact",
      "never register screenshots",
      "When in doubt, keep it in chat",
      "ephemeral in-chat interactive cards",
    ]) {
      expect(artifactEntryBody).toContain(token);
    }
    expect(artifactEntryBody).not.toContain("visual images");
    expect(artifactEntryBody).not.toContain("codexhost-ui");
    expect(artifactEntryBody).not.toContain("codexhost://artifact/");
    expect(artifactEntryBody).not.toContain("artifact update");

    const groupRule = formatGroupArtifactsRule({ dataDirectory: dataDir, platform: "linux" });
    for (const token of [
      "substantial (>15-20 lines)",
      "self-contained",
      "Markdown/PDF/Word/PPT",
      "Excalidraw",
      "React",
      "CSV/Excel/JSON/YAML",
      "project-path",
      "explicitly asks to save an image as an artifact",
      "never register screenshots",
      "when in doubt, keep it in chat",
      "ephemeral in-chat interactive cards",
    ]) {
      expect(groupRule).toContain(token);
    }
    expect(groupRule).not.toContain("visual images");
    expect(groupRule).not.toContain("codexhost-ui");
    expect(groupRule).not.toContain("codexhost://artifact/");
    expect(groupRule).not.toContain("artifact update");

    // Client-origin native thread gets artifacts; ephemeral gets none
    const clientStart = await prepareClientNativeThreadStart({}, env);
    expect(String(clientStart.params?.developerInstructions)).toContain("codexhost-artifacts");

    const ephemeralStart = await prepareClientNativeThreadStart({ ephemeral: true }, env);
    expect(String(ephemeralStart.params?.developerInstructions ?? "")).not.toContain(
      "codexhost-artifacts",
    );

    // External Turn 1 injection gate
    const baseStored = {
      pendingInjectedText: [],
      releasedInjectedTexts: 0,
      turnMappings: [],
      injectedTurnPrefixes: [],
    } as Parameters<typeof prepareExternalTurnInjection>[0]["stored"];
    const threadId = hostThreadIdSchema.parse("thread-ext-1");

    const clientTurn = await prepareExternalTurnInjection({
      stored: baseStored,
      text: "Hello",
      hideInput: false,
      allowUiCards: true,
      origin: "client",
      threadId,
      threadTurnsLength: 0,
      hasDelegationParent: async () => false,
      environment: env,
    });
    expect(clientTurn.text).toContain("codexhost-artifacts");

    // Desktop origin -> zero injection of artifacts
    const desktopTurn = await prepareExternalTurnInjection({
      stored: baseStored,
      text: "Hello",
      hideInput: false,
      allowUiCards: false,
      origin: "desktop",
      threadId,
      threadTurnsLength: 0,
      hasDelegationParent: async () => false,
      environment: env,
    });
    expect(desktopTurn.text).not.toContain("codexhost-artifacts");

    // Delegated child -> zero injection of artifacts
    const delegatedTurn = await prepareExternalTurnInjection({
      stored: baseStored,
      text: "Hello",
      hideInput: false,
      allowUiCards: false,
      origin: "client",
      threadId,
      threadTurnsLength: 0,
      hasDelegationParent: async () => true,
      environment: env,
    });
    expect(delegatedTurn.text).not.toContain("codexhost-artifacts");

    // Group room gate: desktop-origin group gets ZERO artifacts rule; client-origin group gets it
    const owner = {};
    const room = {
      roomId: "grp_test1",
      title: "Room",
      members: [],
      lastSeq: 1,
      rosterVersion: 1,
      memoryVersion: 0,
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z",
    };
    const member = {
      memberId: "mem_1",
      threadId,
      handle: "alice",
      displayName: "Alice",
      harnessId: "codex",
      status: "active" as const,
      lastSeenSeq: 0,
      lastRosterVersion: 0,
      lastMemoryVersion: 0,
      joinedAt: "2026-06-01T00:00:00.000Z",
    };
    const desktopGroupPacked = await packGroupContextWithSidebarBrowserPrompt(
      owner,
      room as never,
      member as never,
      [],
      {
        memoryContent: undefined,
        compacted: false,
        activities: undefined,
        hostOptions: { store: {}, dataDir, environment: env },
      },
    );
    expect(desktopGroupPacked.context).not.toContain("codexhost-artifacts");

    markGroupClientChannelRoom(owner, "grp_test1");
    const clientGroupPacked = await packGroupContextWithSidebarBrowserPrompt(
      owner,
      room as never,
      member as never,
      [],
      {
        memoryContent: undefined,
        compacted: false,
        activities: undefined,
        hostOptions: { store: {}, dataDir, environment: env },
      },
    );
    expect(clientGroupPacked.context).toContain("codexhost-artifacts");
  });

  it("emits artifacts-changed to negotiated clients and hello compat frames to legacy clients", async () => {
    const dir = await makeTempDir("codexhost-cc-artifacts-");
    const events = new ClientChannelEvents();
    const server = await startClientChannelServer({
      directory: dir,
      environment: { CODEXHOST_DATA_DIR: dir },
      target: {
        clientEvents: events,
        handleClientRequest: async () => ({ result: {} }),
        clientSnapshot: async () => {
          throw new Error("unused");
        },
        respondClient: async () => ({ resolved: true }),
      },
    });

    const readNextEvents = async (
      url: string,
      token: string,
      expectedCount: number,
      trigger: () => void,
    ) => {
      const controller = new AbortController();
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const frames: Array<Record<string, unknown>> = [];
      let triggered = false;
      try {
        while (frames.length < expectedCount) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (!line) continue;
            frames.push(JSON.parse(line) as Record<string, unknown>);
            if (!triggered) {
              triggered = true;
              trigger();
            }
          }
        }
      } finally {
        controller.abort();
        await reader.cancel().catch(() => undefined);
      }
      return frames;
    };

    try {
      const base = `http://127.0.0.1:${server.descriptor.port}/v1/events`;
      const modernFrames = await readNextEvents(
        `${base}?${ARTIFACTS_CAPABILITY}=1`,
        server.descriptor.token,
        2,
        () =>
          events.artifactsChanged({
            artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV",
            threadId: "thread-1",
          }),
      );
      expect(modernFrames[1]).toMatchObject({
        type: "artifacts-changed",
        artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        threadId: "thread-1",
      });

      const legacyFrames = await readNextEvents(base, server.descriptor.token, 2, () =>
        events.artifactsChanged({
          artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          threadId: "thread-1",
        }),
      );
      expect(legacyFrames[1]).toMatchObject({
        type: "hello",
        version: 1,
        reset: true,
      });
      expect((legacyFrames[1]!.cursor as { sequence: number }).sequence).toBe(
        (legacyFrames[0]!.cursor as { sequence: number }).sequence + 1,
      );
    } finally {
      await server.close();
    }
  });
});

describe("ArtifactsService.openLocal & codexhost/artifacts/openLocal RPC", () => {
  it("opens workspace-bound latest entry directly, blocks symlink escapes, materializes unbound/historical binary files losslessly, and formats darwin/win32 reveal args", async () => {
    const root = await makeTempDir("codexhost-artifacts-open-local-");
    const workspaceDir = await makeTempDir("codexhost-artifacts-open-ws-");
    const outsideDir = await makeTempDir("codexhost-artifacts-open-out-");
    const artifactsDir = path.join(root, "artifacts");

    const calls: Array<{
      command: string;
      args: readonly string[];
      detached?: boolean;
      platform: NodeJS.Platform;
    }> = [];
    const service = new ArtifactsService({
      directory: artifactsDir,
      resolveThreadCwd: () => workspaceDir,
      localFileOpener: async (spec) => {
        calls.push(spec);
      },
      platform: "darwin",
      sweepIntervalMs: 0,
    });

    try {
      // 1. Bound workspace file: latest headVersion + entryPath opens the real workspace file
      await mkdir(path.join(workspaceDir, "docs"), { recursive: true });
      const boundFile = path.join(workspaceDir, "docs", "review.docx");
      const docxV1 = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0xff, 0x01, 0x02]);
      const docxV2 = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0xfe, 0x99, 0xaa]);
      await writeFile(boundFile, docxV1);

      const boundCreated = await service.createFromCli({
        threadId: "thread-open-1",
        kind: "document",
        title: "Review Doc",
        entryPath: "review.docx",
        diskFiles: [{ path: "review.docx", diskPath: boundFile }],
        workspaceSyncPath: "docs/review.docx",
      });
      await writeFile(boundFile, docxV2);
      await service.updateFromCli({
        threadId: "thread-open-1",
        artifactId: boundCreated.artifact.id,
        baseVersion: 1,
        diskFiles: [{ path: "review.docx", diskPath: boundFile }],
      });

      const realBoundFile = await realpath(boundFile);
      const openBoundResp = await handleArtifactsRequest(
        {
          id: 100,
          method: ARTIFACTS_OPEN_LOCAL_METHOD,
          params: { artifactId: boundCreated.artifact.id },
        },
        service,
      );
      expect("result" in openBoundResp).toBe(true);
      expect((openBoundResp as { result: unknown }).result).toEqual({
        opened: true,
        mode: "open",
        source: "workspace",
        path: realBoundFile,
      });
      expect(calls.at(-1)).toEqual({
        command: "/usr/bin/open",
        args: [realBoundFile],
        platform: "darwin",
      });

      // 2. Historical version of a bound artifact materializes v1 losslessly under opened/
      const historicalResult = await service.openLocal({
        artifactId: boundCreated.artifact.id,
        version: 1,
        mode: "reveal",
      });
      expect(historicalResult.opened).toBe(true);
      expect(historicalResult.mode).toBe("reveal");
      expect(historicalResult.source).toBe("materialized");
      expect(path.basename(historicalResult.path)).toBe("review.docx");
      expect(historicalResult.path).toContain(
        path.join("opened", boundCreated.artifact.id, "v1", "review.docx"),
      );
      expect((await readFile(historicalResult.path)).equals(docxV1)).toBe(true);
      if (process.platform !== "win32") {
        expect((await stat(historicalResult.path)).mode & 0o777).toBe(0o600);
        expect((await stat(path.dirname(historicalResult.path))).mode & 0o777).toBe(0o700);
      }
      expect(calls.at(-1)).toEqual({
        command: "/usr/bin/open",
        args: ["-R", historicalResult.path],
        platform: "darwin",
      });

      // 3. Symlink escape on bound workspaceSyncPath is rejected and NEVER opens outside file
      const outsideSecret = path.join(outsideDir, "secret.docx");
      await writeFile(outsideSecret, Buffer.from("secret", "utf8"));
      await rm(boundFile);
      await symlink(outsideSecret, boundFile);
      const callCountBeforeEscape = calls.length;
      const escapeResp = await handleArtifactsRequest(
        {
          id: 101,
          method: ARTIFACTS_OPEN_LOCAL_METHOD,
          params: { artifactId: boundCreated.artifact.id },
        },
        service,
      );
      expect("error" in escapeResp && escapeResp.error?.data).toMatchObject({
        code: ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
      });
      expect(calls.length).toBe(callCountBeforeEscape);

      // 4. Unbound multi-file artifact with binary subfile materializes losslessly with extension
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
      const unbound = await service.createFromCli({
        threadId: "thread-open-1",
        kind: "web",
        title: "Bundle",
        entryPath: "index.html",
        inlineFiles: [
          { path: "index.html", content: "<h1>Hi</h1>" },
          { path: "assets/hero.png", content: pngBytes.toString("base64"), encoding: "base64" },
        ],
      });
      const subfileRes = await service.openLocal({
        artifactId: unbound.artifact.id,
        path: "assets/hero.png",
      });
      expect(subfileRes.source).toBe("materialized");
      expect(path.basename(subfileRes.path)).toBe("hero.png");
      expect((await readFile(subfileRes.path)).equals(pngBytes)).toBe(true);

      // 5. Deleted artifact rejects with ARTIFACT_NOT_FOUND
      await service.delete(unbound.artifact.id);
      const deletedResp = await handleArtifactsRequest(
        {
          id: 102,
          method: ARTIFACTS_OPEN_LOCAL_METHOD,
          params: { artifactId: unbound.artifact.id },
        },
        service,
      );
      expect("error" in deletedResp && deletedResp.error?.data).toMatchObject({
        code: ARTIFACT_ERROR_CODES.NOT_FOUND,
      });

      // 6. win32 reveal mode generates explorer.exe ["/select,", path]
      const winCalls: Array<{
        command: string;
        args: readonly string[];
        detached?: boolean;
        platform: NodeJS.Platform;
      }> = [];
      const winService = new ArtifactsService({
        store: service.store,
        localFileOpener: async (spec) => {
          winCalls.push(spec);
        },
        platform: "win32",
        sweepIntervalMs: 0,
      });
      try {
        const winRes = await winService.openLocal({
          artifactId: boundCreated.artifact.id,
          version: 1,
          mode: "reveal",
        });
        expect(winRes.source).toBe("materialized");
        expect(winCalls).toEqual([
          {
            command: "explorer.exe",
            args: ["/select,", winRes.path],
            detached: true,
            platform: "win32",
          },
        ]);
      } finally {
        winService.close();
      }
    } finally {
      service.close();
    }
  });
});

describe("ArtifactsService.createUser & codexhost/artifacts/createUser RPC", () => {
  it("creates user-authored Markdown documents and Excalidraw whiteboards, emits artifacts-changed, and rejects invalid extensions or oversized content", async () => {
    const root = await makeTempDir("codexhost-artifacts-create-user-");
    const artifactsDir = path.join(root, "artifacts");
    const changedEvents: Array<{ artifactId?: string; threadId?: string; roomId?: string }> = [];

    const service = new ArtifactsService({
      directory: artifactsDir,
      changed: (event) => changedEvents.push(event),
      sweepIntervalMs: 0,
    });

    try {
      // 1. Blank user Markdown document (default entryPath: document.md)
      const docContent = "# Weekly Notes\n\n- Draft ideas\n";
      const docResp = await handleArtifactsRequest(
        {
          id: 201,
          method: ARTIFACTS_CREATE_USER_METHOD,
          params: {
            kind: "document",
            title: "  Weekly Notes  ",
            content: docContent,
            projectPath: "/tmp/demo-project",
            note: "Initial user draft",
          },
        },
        service,
      );
      expect("result" in docResp).toBe(true);
      const docDetail = (
        docResp as {
          result: {
            artifact: {
              id: string;
              kind: string;
              title: string;
              entryPath: string;
              projectPath: string | null;
              headVersion: number;
              originThreadId: string | null;
              originRoomId: string | null;
            };
            version: { version: number; authorKind: string; note: string | null };
            files: Array<{ path: string; mediaType: string }>;
          };
        }
      ).result;
      expect(docDetail.artifact).toMatchObject({
        kind: "document",
        title: "Weekly Notes",
        entryPath: "document.md",
        projectPath: "/tmp/demo-project",
        headVersion: 1,
        originThreadId: null,
        originRoomId: null,
      });
      expect(docDetail.version).toMatchObject({
        version: 1,
        authorKind: "user",
        note: "Initial user draft",
      });
      expect(docDetail.files).toEqual([
        expect.objectContaining({ path: "document.md", mediaType: "text/markdown" }),
      ]);
      expect(changedEvents).toContainEqual({ artifactId: docDetail.artifact.id });

      const docRead = await service.readFile({ artifactId: docDetail.artifact.id });
      expect(docRead.content).toBe(docContent);
      expect(docRead.mediaType).toBe("text/markdown");

      // 2. Blank user Excalidraw whiteboard (default entryPath: whiteboard.excalidraw)
      const boardContent = JSON.stringify({
        type: "excalidraw",
        version: 2,
        elements: [],
        appState: {},
        files: {},
      });
      const boardResp = await handleArtifactsRequest(
        {
          id: 202,
          method: ARTIFACTS_CREATE_USER_METHOD,
          params: {
            kind: "diagram",
            title: "System Whiteboard",
            content: boardContent,
          },
        },
        service,
      );
      expect("result" in boardResp).toBe(true);
      const boardDetail = (
        boardResp as {
          result: {
            artifact: {
              id: string;
              kind: string;
              entryPath: string;
              projectPath: string | null;
              headVersion: number;
            };
            version: { authorKind: string };
            files: Array<{ path: string; mediaType: string }>;
          };
        }
      ).result;
      expect(boardDetail.artifact).toMatchObject({
        kind: "diagram",
        entryPath: "whiteboard.excalidraw",
        projectPath: null,
        headVersion: 1,
      });
      expect(boardDetail.version.authorKind).toBe("user");
      expect(boardDetail.files).toEqual([
        expect.objectContaining({
          path: "whiteboard.excalidraw",
          mediaType: "application/vnd.excalidraw+json",
        }),
      ]);
      expect(changedEvents).toContainEqual({ artifactId: boardDetail.artifact.id });

      const boardRead = await service.readFile({ artifactId: boardDetail.artifact.id });
      expect(boardRead.content).toBe(boardContent);
      expect(boardRead.mediaType).toBe("application/vnd.excalidraw+json");

      // 3. Explicit allowed extension for diagram (.mmd) succeeds
      const mmdResp = await handleArtifactsRequest(
        {
          id: 203,
          method: ARTIFACTS_CREATE_USER_METHOD,
          params: {
            kind: "diagram",
            title: "Flowchart",
            entryPath: "flow.mmd",
            content: "flowchart LR\n  A --> B\n",
          },
        },
        service,
      );
      expect("result" in mmdResp).toBe(true);

      // 3b. User-created interactive web artifact defaults to index.html
      const webResp = await handleArtifactsRequest(
        {
          id: 2031,
          method: ARTIFACTS_CREATE_USER_METHOD,
          params: {
            kind: "web",
            title: "2026 CodexHost 年度手账",
            content: "<!doctype html><html><body>Annual Journal</body></html>",
          },
        },
        service,
      );
      expect("result" in webResp).toBe(true);
      const webDetail = (webResp as { result: { artifact: { kind: string; entryPath: string } } })
        .result;
      expect(webDetail.artifact.kind).toBe("web");
      expect(webDetail.artifact.entryPath).toBe("index.html");

      // 4. Rejects disallowed or mismatched entryPath extensions
      const eventCountBeforeErrors = changedEvents.length;
      const badDocExt = await handleArtifactsRequest(
        {
          id: 204,
          method: ARTIFACTS_CREATE_USER_METHOD,
          params: {
            kind: "document",
            title: "Wrong Ext",
            entryPath: "notes.txt",
            content: "plain text",
          },
        },
        service,
      );
      expect("error" in badDocExt && badDocExt.error?.data).toMatchObject({
        code: ARTIFACT_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
      });

      const mismatchedDiagramExt = await handleArtifactsRequest(
        {
          id: 205,
          method: ARTIFACTS_CREATE_USER_METHOD,
          params: {
            kind: "diagram",
            title: "Markdown as Diagram",
            entryPath: "notes.md",
            content: "# not a diagram",
          },
        },
        service,
      );
      expect("error" in mismatchedDiagramExt && mismatchedDiagramExt.error?.data).toMatchObject({
        code: ARTIFACT_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
      });

      const badDocAsExcalidraw = await handleArtifactsRequest(
        {
          id: 206,
          method: ARTIFACTS_CREATE_USER_METHOD,
          params: {
            kind: "document",
            title: "Board as Doc",
            entryPath: "whiteboard.excalidraw",
            content: "{}",
          },
        },
        service,
      );
      expect("error" in badDocAsExcalidraw && badDocAsExcalidraw.error?.data).toMatchObject({
        code: ARTIFACT_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
      });

      // 5. Rejects content exceeding ARTIFACT_INLINE_FILE_MAX_BYTES (UTF-8 byte length)
      const oversizedContent = "a".repeat(ARTIFACT_INLINE_FILE_MAX_BYTES + 1);
      const tooLargeResp = await handleArtifactsRequest(
        {
          id: 207,
          method: ARTIFACTS_CREATE_USER_METHOD,
          params: {
            kind: "document",
            title: "Too Large",
            content: oversizedContent,
          },
        },
        service,
      );
      expect("error" in tooLargeResp && tooLargeResp.error?.data).toMatchObject({
        code: ARTIFACT_ERROR_CODES.INLINE_TOO_LARGE,
      });

      expect(changedEvents.length).toBe(eventCountBeforeErrors);
    } finally {
      service.close();
    }
  });

  it("isolates draft-* comments from unrelated threads until rebound, preserves binary stdin via base64, and resolves bare update --file to existing entryPath", async () => {
    const dir = await makeTempDir("codexhost-art-wave20-");
    const workspaceDir = await makeTempDir("codexhost-art-ws-wave20-");
    const service = new ArtifactsService({
      directory: path.join(dir, "artifacts"),
      resolveThreadCwd: () => workspaceDir,
      sweepIntervalMs: 0,
    });
    const registry = new DelegationControlRegistry();
    const unregister = registry.register(
      {
        artifacts: service,
        listHarnesses: async () => ({ harnesses: [] }),
        inspect: async () => {
          throw new Error("unused");
        },
        start: async () => {
          throw new Error("unused");
        },
        send: async () => {
          throw new Error("unused");
        },
        cancel: async () => {
          throw new Error("unused");
        },
        read: async () => {
          throw new Error("unused");
        },
        wait: async () => {
          throw new Error("unused");
        },
        answer: async () => {
          throw new Error("unused");
        },
        list: async () => ({ threads: [], nextCursor: null }),
      },
      { harnessCatalog: true },
    );
    const control = await startDelegationControlServer({
      token: "test-w20-token",
      api: registry,
      environment: { CODEXHOST_DATA_DIR: dir },
    });

    try {
      const created = await service.createFromCli({
        threadId: "thr_owner",
        kind: "document",
        title: "Isolated Doc",
        inlineFiles: [{ path: "document.md", content: "# Hello\n", encoding: "utf8" }],
      });
      const draftComment = await service.createCommentDraft({
        artifactId: created.artifact.id,
        anchorVersion: 1,
        anchor: { kind: "general" },
        body: "Private draft note",
        targetScope: { hostId: "local", scopeKind: "thread", threadId: "draft-temp-1" },
      });
      await service.markCommentsSent({
        commentIds: [draftComment.id],
        targetScope: { hostId: "local", scopeKind: "thread", threadId: "draft-temp-1" },
      });

      // Unrelated thread must NOT see, reply to, or resolve an un-rebound draft-* comment
      const otherList = await service.listCommentsFromCli({ threadId: "thr_other" });
      expect(otherList.comments).toHaveLength(0);
      await expect(
        service.replyCommentFromCli({
          threadId: "thr_other",
          commentId: draftComment.id,
          body: "hijack",
        }),
      ).rejects.toThrow();

      // Rebinding draft-* -> canonical threadId exposes it strictly to that thread
      await service.markCommentsSent({
        commentIds: [draftComment.id],
        targetScope: { hostId: "local", scopeKind: "thread", threadId: "thr_bound" },
      });
      expect((await service.listCommentsFromCli({ threadId: "thr_other" })).comments).toHaveLength(
        0,
      );
      expect((await service.listCommentsFromCli({ threadId: "thr_bound" })).comments).toHaveLength(
        1,
      );

      // Binary stdin via `--file -` preserves non-UTF8 bytes losslessly
      const rawPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe]);
      const cliEnv: NodeJS.ProcessEnv = {
        CODEXHOST_RUNTIME_ENDPOINT: control.endpoint,
        CODEXHOST_RUNTIME_TOKEN: "test-w20-token",
        CODEXHOST_THREAD_ID: "thr_owner",
      };
      const createdImg = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: ["--title", "Binary PNG", "--kind", "image", "--file", "-", "--json"],
          environment: cliEnv,
          cwd: workspaceDir,
          stdin: Readable.from([rawPng]),
        }),
      ) as { artifact: { id: string; entryPath: string } };
      const readImg = await service.readFile({
        artifactId: createdImg.artifact.id,
        encoding: "base64",
      });
      expect(Buffer.from(readImg.content, "base64").equals(rawPng)).toBe(true);

      // Bare `--file index.html` on `update` replaces the web artifact's existing `index.html` entry
      const htmlPath = path.join(workspaceDir, "index.html");
      await writeFile(htmlPath, "<h1>v1</h1>", "utf8");
      const createdWeb = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: ["--title", "Web App", "--kind", "web", "--file", "index.html", "--json"],
          environment: cliEnv,
          cwd: workspaceDir,
        }),
      ) as { artifact: { id: string; entryPath: string } };
      expect(createdWeb.artifact.entryPath).toBe("index.html");

      await writeFile(htmlPath, "<h1>v2</h1>", "utf8");
      await runArtifactCli({
        command: "update",
        arguments: [
          createdWeb.artifact.id,
          "--base-version",
          "1",
          "--file",
          "index.html",
          "--json",
        ],
        environment: cliEnv,
        cwd: workspaceDir,
      });
      const updatedWebFile = await service.readFile({
        artifactId: createdWeb.artifact.id,
        path: "index.html",
      });
      expect(updatedWebFile.content).toBe("<h1>v2</h1>");
    } finally {
      await control.close();
      unregister();
      service.close();
    }
  });

  it("enforces CLI base64 inline budget with diskFiles fallback, pre-validates workspace sync entryPath, breaks diskDir symlink loops, and blocks binary updateUserEdit", async () => {
    const root = await makeTempDir("codexhost-art-w25b-");
    const workspaceDir = await makeTempDir("codexhost-art-w25b-ws-");
    const dataDir = path.join(root, "data");
    const service = new ArtifactsService({
      directory: path.join(dataDir, "artifacts"),
      resolveThreadCwd: () => workspaceDir,
      sweepIntervalMs: 0,
    });
    const registry = new DelegationControlRegistry();
    const unregister = registry.register(
      {
        artifacts: service,
        listHarnesses: async () => ({ harnesses: [] }),
        inspect: async () => {
          throw new Error("unused");
        },
        start: async () => {
          throw new Error("unused");
        },
        send: async () => {
          throw new Error("unused");
        },
        cancel: async () => {
          throw new Error("unused");
        },
        read: async () => {
          throw new Error("unused");
        },
        wait: async () => {
          throw new Error("unused");
        },
        answer: async () => {
          throw new Error("unused");
        },
        list: async () => ({ threads: [], nextCursor: null }),
      },
      { harnessCatalog: true },
    );
    const control = await startDelegationControlServer({
      token: "test-w25b-token",
      api: registry,
      environment: { CODEXHOST_DATA_DIR: dataDir },
    });

    try {
      const cliEnv: NodeJS.ProcessEnv = {
        CODEXHOST_RUNTIME_ENDPOINT: control.endpoint,
        CODEXHOST_RUNTIME_TOKEN: "test-w25b-token",
        CODEXHOST_THREAD_ID: "thread-w25b-1",
      };

      // 1a. Single ~1.4 MiB file (< 1.5 MiB raw, but ~1.87 MiB base64) routes to diskFiles
      const singleLargePath = path.join(workspaceDir, "large-doc.md");
      const singleLargeBytes = 1_450_000;
      await writeFile(singleLargePath, "a".repeat(singleLargeBytes), "utf8");
      const singleObservedBodies: Array<{
        bodyBytes: number;
        inlineCount: number;
        diskCount: number;
      }> = [];
      const trackingFetch: typeof fetch = async (input, init) => {
        const rawBody = typeof init?.body === "string" ? init.body : "";
        const parsed = JSON.parse(rawBody) as {
          inlineFiles?: unknown[];
          diskFiles?: unknown[];
        };
        singleObservedBodies.push({
          bodyBytes: Buffer.byteLength(rawBody, "utf8"),
          inlineCount: parsed.inlineFiles?.length ?? 0,
          diskCount: parsed.diskFiles?.length ?? 0,
        });
        return fetch(input, init);
      };

      const singleCreated = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: ["--title", "Single 1.4 MiB Doc", "--file", "large-doc.md", "--json"],
          environment: cliEnv,
          cwd: workspaceDir,
          fetchImpl: trackingFetch,
        }),
      ) as { artifact: { id: string; totalBytes: number } };
      expect(singleCreated.artifact.totalBytes).toBe(singleLargeBytes);
      expect(singleObservedBodies.at(-1)).toMatchObject({ inlineCount: 0, diskCount: 1 });
      expect(singleObservedBodies.at(-1)!.bodyBytes).toBeLessThan(2 * 1024 * 1024);

      // 1b. Two 900 KiB files (~1.17 MiB base64 each) fit within 2 MiB control body by spilling 2nd to diskFiles
      const fileAPath = path.join(workspaceDir, "index.html");
      const fileBPath = path.join(workspaceDir, "bundle.js");
      const nineHundredKiB = 900 * 1024;
      await writeFile(fileAPath, "A".repeat(nineHundredKiB), "utf8");
      await writeFile(fileBPath, "B".repeat(nineHundredKiB), "utf8");
      const multiCreated = JSON.parse(
        await runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "Two 900 KiB Files",
            "--kind",
            "web",
            "--file",
            "index.html=index.html",
            "--file",
            "bundle.js=bundle.js",
            "--json",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
          fetchImpl: trackingFetch,
        }),
      ) as { artifact: { id: string; totalBytes: number; fileCount: number } };
      expect(multiCreated.artifact.fileCount).toBe(2);
      expect(multiCreated.artifact.totalBytes).toBe(nineHundredKiB * 2);
      expect(singleObservedBodies.at(-1)).toMatchObject({ inlineCount: 1, diskCount: 1 });
      expect(singleObservedBodies.at(-1)!.bodyBytes).toBeLessThan(2 * 1024 * 1024);

      // 1c. Stdin (`--file -`) exceeding base64-adjusted inline budget (standalone or combined) rejects cleanly
      await expect(
        runArtifactCli({
          command: "create",
          arguments: ["--title", "Oversized Stdin", "--file", "-"],
          environment: cliEnv,
          cwd: workspaceDir,
          stdin: Readable.from([Buffer.alloc(1_250_000, 0x61)]),
        }),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        details: { code: ARTIFACT_ERROR_CODES.INLINE_TOO_LARGE },
      });

      await expect(
        runArtifactCli({
          command: "create",
          arguments: [
            "--title",
            "Combined Stdin Overflow",
            "--kind",
            "web",
            "--file",
            "index.html=index.html",
            "--file",
            "extra.txt=-",
          ],
          environment: cliEnv,
          cwd: workspaceDir,
          stdin: Readable.from([Buffer.alloc(400 * 1024, 0x62)]),
        }),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        details: { code: ARTIFACT_ERROR_CODES.INLINE_TOO_LARGE },
      });

      // 2. createFromCli pre-validates workspaceSyncPath against entryPath without leaving orphan rows
      const countBeforeMismatch = (await service.list()).items.length;
      const pdfBytes = Buffer.from("%PDF-1.7\n%binary\n", "utf8");
      await expect(
        service.createFromCli({
          threadId: "thread-w25b-1",
          kind: "document",
          title: "Mismatched Explicit Entry",
          entryPath: "report.pdf",
          inlineFiles: [
            { path: "report.pdf", content: pdfBytes.toString("base64"), encoding: "base64" },
          ],
          workspaceSyncPath: "docs/notes.md",
        }),
      ).rejects.toMatchObject({
        code: ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
      });

      await expect(
        service.createFromCli({
          threadId: "thread-w25b-1",
          kind: "document",
          title: "Mismatched Inferred Entry",
          inlineFiles: [
            { path: "report.pdf", content: pdfBytes.toString("base64"), encoding: "base64" },
          ],
          workspaceSyncPath: "docs/notes.md",
        }),
      ).rejects.toMatchObject({
        code: ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
      });
      expect((await service.list()).items.length).toBe(countBeforeMismatch);

      // 3. #collectDiskDirFiles skips cyclic directory symlinks without infinite recursion
      const bundleDir = path.join(workspaceDir, "cyclic-bundle");
      const subDir = path.join(bundleDir, "sub");
      const dirA = path.join(bundleDir, "a");
      const dirB = path.join(bundleDir, "b");
      await mkdir(subDir, { recursive: true });
      await mkdir(dirA, { recursive: true });
      await mkdir(dirB, { recursive: true });
      await writeFile(path.join(bundleDir, "index.html"), "<h1>Safe</h1>", "utf8");
      await writeFile(path.join(subDir, "style.css"), "body{}", "utf8");
      await writeFile(path.join(dirA, "a.js"), "export const a = 1;", "utf8");
      await writeFile(path.join(dirB, "b.js"), "export const b = 2;", "utf8");
      await symlink(bundleDir, path.join(subDir, "loop-root"));
      await symlink(subDir, path.join(subDir, "loop-self"));
      await symlink(dirB, path.join(dirA, "to-b"));
      await symlink(dirA, path.join(dirB, "to-a"));

      const cyclicCreated = await service.createFromCli({
        threadId: "thread-w25b-1",
        kind: "web",
        title: "Cyclic Symlink Bundle",
        entryPath: "index.html",
        diskDir: bundleDir,
      });
      const collectedPaths = cyclicCreated.files.map((f) => f.path).sort();
      expect(collectedPaths).toContain("index.html");
      expect(collectedPaths).toContain("sub/style.css");
      expect(collectedPaths).toContain("a/a.js");
      expect(collectedPaths).toHaveLength(4);

      // 4. updateUserEdit rejects binary entryPath (e.g. .pdf / .png) without overwriting bytes
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xfe]);
      const boundPdfPath = path.join(workspaceDir, "docs", "locked.pdf");
      await mkdir(path.dirname(boundPdfPath), { recursive: true });
      await writeFile(boundPdfPath, pdfBytes);

      const pdfArtifact = await service.createFromCli({
        threadId: "thread-w25b-1",
        kind: "document",
        title: "Binary PDF",
        entryPath: "locked.pdf",
        diskFiles: [{ path: "locked.pdf", diskPath: boundPdfPath }],
        workspaceSyncPath: "docs/locked.pdf",
      });
      const pngArtifact = await service.createFromCli({
        threadId: "thread-w25b-1",
        kind: "image",
        title: "Binary PNG",
        entryPath: "hero.png",
        inlineFiles: [
          { path: "hero.png", content: pngBytes.toString("base64"), encoding: "base64" },
        ],
      });

      await expect(
        service.updateUserEdit({
          artifactId: pdfArtifact.artifact.id,
          baseVersion: 1,
          content: "corrupted plain text",
        }),
      ).rejects.toMatchObject({
        code: ARTIFACT_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
      });
      expect((await readFile(boundPdfPath)).equals(pdfBytes)).toBe(true);
      expect(
        (await service.get({ artifactId: pdfArtifact.artifact.id })).artifact.headVersion,
      ).toBe(1);

      const pngEditResp = await handleArtifactsRequest(
        {
          id: 301,
          method: ARTIFACTS_UPDATE_USER_EDIT_METHOD,
          params: {
            artifactId: pngArtifact.artifact.id,
            baseVersion: 1,
            content: "not a png",
          },
        },
        service,
      );
      expect("error" in pngEditResp && pngEditResp.error?.data).toMatchObject({
        code: ARTIFACT_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
      });
      const pngReadAfter = await service.readFile({
        artifactId: pngArtifact.artifact.id,
        encoding: "base64",
      });
      expect(Buffer.from(pngReadAfter.content, "base64").equals(pngBytes)).toBe(true);
    } finally {
      await control.close();
      unregister();
      registry.close();
      service.close();
    }
  });

  it("reports missing_runtime_environment diagnostics without leaking values or conflating server FORBIDDEN", async () => {
    const fetchCalls: string[] = [];
    const trackingFetch: typeof fetch = async (input) => {
      fetchCalls.push(String(input));
      return new Response(
        JSON.stringify({
          error: {
            code: "FORBIDDEN",
            message: "threadId does not match the authenticated CodexHost session",
          },
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      );
    };

    // 1. Native CODEX_THREAD_ID present, endpoint and token filtered out by shell_environment_policy
    const nativeOnlyDiagnostic = new PassThrough();
    const nativeThreadSentinel = "native-codex-thread-secret-id";
    await expect(
      runDelegationCli({
        arguments: ["artifact", "read", "art_01ARZ3NDEKTSV4RRFFQ69G5FAV", "--json"],
        environment: { CODEX_THREAD_ID: nativeThreadSentinel },
        diagnosticOutput: nativeOnlyDiagnostic,
        fetchImpl: trackingFetch,
      }),
    ).resolves.toBe(1);
    const nativeOnlyRaw = nativeOnlyDiagnostic.read()?.toString("utf8") ?? "";
    expect(nativeOnlyRaw).not.toContain(nativeThreadSentinel);
    expect(JSON.parse(nativeOnlyRaw)).toEqual({
      error: {
        code: "RUNTIME_UNREACHABLE",
        message: expect.stringMatching(/CODEXHOST_RUNTIME_ENDPOINT.*CODEXHOST_RUNTIME_TOKEN/s),
        details: {
          reason: "missing_runtime_environment",
          missingEnvironmentVariables: ["CODEXHOST_RUNTIME_ENDPOINT", "CODEXHOST_RUNTIME_TOKEN"],
          nativeCodexRecovery: {
            recommendedPolicy: {
              inherit: "all",
              ignoreDefaultExcludes: true,
              includeOnlyMustContain: ["CODEXHOST_RUNTIME_ENDPOINT", "CODEXHOST_RUNTIME_TOKEN"],
            },
          },
        },
      },
    });
    const nativeOnlyParsed = JSON.parse(nativeOnlyRaw) as { error: { message: string } };
    expect(nativeOnlyParsed.error.message).not.toContain("CODEXHOST_THREAD_ID");
    expect(nativeOnlyParsed.error.message).toContain("shell_environment_policy");
    expect(fetchCalls).toHaveLength(0);

    // 2. Partial env: only CODEXHOST_RUNTIME_ENDPOINT missing, never leak token or thread id
    const tokenSentinel = "synthetic-runtime-token-value";
    await expect(
      runArtifactCli({
        command: "read",
        arguments: ["art_01ARZ3NDEKTSV4RRFFQ69G5FAV", "--json"],
        environment: {
          CODEX_THREAD_ID: nativeThreadSentinel,
          CODEXHOST_RUNTIME_TOKEN: tokenSentinel,
        },
        fetchImpl: trackingFetch,
      }),
    ).rejects.toSatisfy((error: unknown) => {
      const err = error as { code?: string; message?: string; details?: Record<string, unknown> };
      expect(err.code).toBe("RUNTIME_UNREACHABLE");
      expect(err.message).toContain("CODEXHOST_RUNTIME_ENDPOINT is required.");
      expect(err.message).not.toContain("CODEXHOST_THREAD_ID");
      expect(err.message).not.toContain(tokenSentinel);
      expect(err.message).not.toContain(nativeThreadSentinel);
      expect(err.details).toMatchObject({
        reason: "missing_runtime_environment",
        missingEnvironmentVariables: ["CODEXHOST_RUNTIME_ENDPOINT"],
      });
      return true;
    });
    expect(fetchCalls).toHaveLength(0);

    // 3. All three variables missing (including whitespace-only values)
    await expect(
      runArtifactCli({
        command: "list",
        arguments: ["--json"],
        environment: {
          CODEXHOST_THREAD_ID: "   ",
          CODEX_THREAD_ID: "",
          CODEXHOST_RUNTIME_ENDPOINT: " ",
          CODEXHOST_RUNTIME_TOKEN: "\t",
        },
        fetchImpl: trackingFetch,
      }),
    ).rejects.toMatchObject({
      code: "RUNTIME_UNREACHABLE",
      details: {
        reason: "missing_runtime_environment",
        missingEnvironmentVariables: [
          "CODEXHOST_THREAD_ID",
          "CODEXHOST_RUNTIME_ENDPOINT",
          "CODEXHOST_RUNTIME_TOKEN",
        ],
        nativeCodexRecovery: {
          recommendedPolicy: {
            inherit: "all",
            ignoreDefaultExcludes: true,
            includeOnlyMustContain: ["CODEXHOST_RUNTIME_ENDPOINT", "CODEXHOST_RUNTIME_TOKEN"],
          },
        },
      },
    });
    expect(fetchCalls).toHaveLength(0);

    // 4. Server-side FORBIDDEN stays distinct from missing_runtime_environment
    const endpointSentinel = "http://127.0.0.1:4321";
    await expect(
      runArtifactCli({
        command: "read",
        arguments: ["art_01ARZ3NDEKTSV4RRFFQ69G5FAV", "--json"],
        environment: {
          CODEXHOST_THREAD_ID: "   ",
          CODEX_THREAD_ID: nativeThreadSentinel,
          CODEXHOST_RUNTIME_ENDPOINT: endpointSentinel,
          CODEXHOST_RUNTIME_TOKEN: tokenSentinel,
        },
        fetchImpl: trackingFetch,
      }),
    ).rejects.toSatisfy((error: unknown) => {
      const err = error as { code?: string; message?: string; details?: Record<string, unknown> };
      expect(err.code).toBe("FORBIDDEN");
      expect(err.message).toBe("threadId does not match the authenticated CodexHost session");
      expect(err.details?.reason).not.toBe("missing_runtime_environment");
      return true;
    });
    expect(fetchCalls).toHaveLength(1);
  });
});
