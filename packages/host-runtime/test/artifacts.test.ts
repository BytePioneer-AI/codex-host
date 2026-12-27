import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import {
  ARTIFACTS_CAPABILITY,
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_LIST_METHOD,
  ARTIFACTS_RENAME_METHOD,
  ARTIFACTS_UPDATE_USER_EDIT_METHOD,
  ARTIFACT_ERROR_CODES,
  ARTIFACT_INLINE_FILE_MAX_BYTES,
  hostThreadIdSchema,
} from "@codexhost/shared-contracts";
import {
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
  formatHostSkillsPrompt,
  mergeDeveloperInstructionsWithHostSkills,
} from "../src/host-skills-prompt.js";
import {
  markGroupClientChannelRoom,
  packGroupContextWithSidebarBrowserPrompt,
  prepareExternalTurnInjection,
} from "../src/sidebar-browser-prompt.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";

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
});

describe("Artifacts Skill, Native Desktop Zero-Pollution Gate, and ClientChannel Compat", () => {
  it("installs managed private SKILL.md under dataDir idempotently", async () => {
    const dataDir = await makeTempDir("codexhost-artifacts-skill-");
    const first = await ensureArtifactsSkill({ dataDirectory: dataDir });
    expect(first.status).toBe("installed");
    expect(first.path).toBe(path.join(dataDir, "skills", "codexhost-artifacts", "SKILL.md"));
    const content = await readFile(first.path, "utf8");
    expect(content).toContain("codexhost artifact");
    expect(content).toContain("codexhost://artifact/<artifactId>");

    const second = await ensureArtifactsSkill({ dataDirectory: dataDir });
    expect(second.status).toBe("current");
  });

  it("folds codexhost-artifacts into <codexhost_skills> and injects ZERO prompt for native Desktop/ephemeral/delegated/schedule origins", async () => {
    const dataDir = "/tmp/test-codexhost-data";
    const env = { CODEXHOST_DATA_DIR: dataDir };

    // Single <codexhost_skills> block with deduplication
    const initial = formatHostSkillsPrompt({ uiCards: true, dataDirectory: dataDir });
    const merged = mergeDeveloperInstructionsWithHostSkills(initial, {
      artifacts: true,
      dataDirectory: dataDir,
    });
    expect(merged).toContain("- codexhost-ui (");
    expect(merged).toContain("- codexhost-artifacts (");
    expect(merged!.match(/<codexhost_skills>/gu)?.length).toBe(1);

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
