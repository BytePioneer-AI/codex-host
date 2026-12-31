import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, symlink, utimes, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  ARTIFACT_COMMENT_ID_PATTERN,
  ARTIFACT_ERROR_CODES,
  ARTIFACT_EVENT_ID_PATTERN,
  ARTIFACT_ID_PATTERN,
  ARTIFACT_REPLY_ID_PATTERN,
} from "@codexhost/shared-contracts";
import { computeLineDiffStats } from "../src/artifacts/diff.js";
import { ArtifactsStore, ArtifactsStoreError } from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "codexhost-artifacts-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("ArtifactsStore", () => {
  it("counts terminated lines without adding a phantom line", () => {
    expect(computeLineDiffStats("", "one\n")).toEqual({ additions: 1, deletions: 0 });
    expect(computeLineDiffStats("one\r\n\r\n", "")).toEqual({ additions: 0, deletions: 2 });
  });

  it("creates, reads, lists, patches atomically, diffs, renames, and restores versions with CAS reuse", async () => {
    const root = await makeTempDir();
    let nowMs = Date.parse("2026-06-01T10:00:00.000Z");
    const store = new ArtifactsStore(path.join(root, "artifacts"), {
      now: () => new Date(nowMs),
    });

    try {
      const created = await store.create({
        kind: "document",
        title: "Design Proposal",
        files: [
          {
            path: "document.md",
            data: "# Architecture\n\nAlpha section.\n\nBeta section.\n",
          },
          {
            path: "assets/diagram.png",
            data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]),
            mediaType: "image/png",
          },
        ],
        projectPath: "/workspace/demo",
        originThreadId: "thread-1",
        authorKind: "agent",
        authorId: "thread-1",
        note: "Initial draft",
        streamEvent: {
          scopeKind: "thread",
          threadId: "thread-1",
          turnId: "turn-1",
        },
      });

      expect(created.artifact.id).toMatch(ARTIFACT_ID_PATTERN);
      expect(created.artifact.headVersion).toBe(1);
      expect(created.artifact.entryPath).toBe("document.md");
      expect(created.artifact.excerpt).toBe("Architecture Alpha section. Beta section.");
      expect(created.files).toHaveLength(2);

      // Invalid relative path rejected
      await expect(
        store.create({
          kind: "document",
          title: "Bad path",
          files: [{ path: "../escape.md", data: "nope" }],
        }),
      ).rejects.toMatchObject({ code: ARTIFACT_ERROR_CODES.INVALID_PATH });

      // Patch failures: not found & ambiguous must leave headVersion untouched
      await expect(
        store.update({
          artifactId: created.artifact.id,
          baseVersion: 1,
          patches: [{ old: "Nonexistent text", new: "Replacement" }],
        }),
      ).rejects.toMatchObject({ code: ARTIFACT_ERROR_CODES.PATCH_NOT_FOUND });

      await expect(
        store.update({
          artifactId: created.artifact.id,
          baseVersion: 1,
          patches: [{ old: "section.", new: "part." }],
        }),
      ).rejects.toMatchObject({ code: ARTIFACT_ERROR_CODES.PATCH_AMBIGUOUS });

      // Atomic multi-patch failure rolls back everything
      await expect(
        store.update({
          artifactId: created.artifact.id,
          baseVersion: 1,
          patches: [
            { old: "Alpha section.", new: "Alpha updated." },
            { old: "Missing second patch", new: "Oops" },
          ],
        }),
      ).rejects.toMatchObject({ code: ARTIFACT_ERROR_CODES.PATCH_NOT_FOUND });
      expect(store.get({ artifactId: created.artifact.id }).artifact.headVersion).toBe(1);

      // Successful patch update -> v2
      nowMs += 60_000;
      const v2 = await store.update({
        artifactId: created.artifact.id,
        baseVersion: 1,
        patches: [{ old: "Alpha section.", new: "Alpha revised.\nExtra line." }],
        note: "Revise alpha",
        streamEvent: {
          scopeKind: "thread",
          threadId: "thread-1",
          turnId: "turn-2",
        },
      });
      expect(v2.artifact.headVersion).toBe(2);
      expect(v2.version.version).toBe(2);

      // Optimistic lock conflict returns currentVersion + deleted=false
      try {
        await store.update({
          artifactId: created.artifact.id,
          baseVersion: 1,
          patches: [{ old: "Beta section.", new: "Beta v2" }],
        });
        expect.unreachable("expected conflict");
      } catch (error) {
        expect(error).toBeInstanceOf(ArtifactsStoreError);
        const err = error as ArtifactsStoreError;
        expect(err.code).toBe(ARTIFACT_ERROR_CODES.VERSION_CONFLICT);
        expect(err.details).toEqual({ currentVersion: 2, deleted: false });
      }

      // Bounded readFile (utf8 slice and binary base64)
      const slice = await store.readFile({
        artifactId: created.artifact.id,
        version: 2,
        offset: 0,
        limit: 14,
      });
      expect(slice.encoding).toBe("utf8");
      expect(slice.content).toBe("# Architecture");
      expect(slice.truncated).toBe(true);

      const pngRead = await store.readFile({
        artifactId: created.artifact.id,
        path: "assets/diagram.png",
      });
      expect(pngRead.encoding).toBe("base64");
      expect(pngRead.mediaType).toBe("image/png");

      // Diff v1 -> v2
      const diff = await store.diffVersions({
        artifactId: created.artifact.id,
        fromVersion: 1,
        toVersion: 2,
      });
      expect(diff.files).toHaveLength(1);
      expect(diff.files[0]).toMatchObject({
        path: "document.md",
        status: "modified",
        binary: false,
        additions: 2,
        deletions: 1,
      });

      // Rename does NOT bump version
      nowMs += 10_000;
      const renamed = store.rename({
        artifactId: created.artifact.id,
        title: "Design Proposal Final",
      });
      expect(renamed.title).toBe("Design Proposal Final");
      expect(renamed.headVersion).toBe(2);

      // Append-only restoreVersion -> v3 with zero-copy CAS sha256 identical to v1
      nowMs += 10_000;
      const v3 = await store.restoreVersion({
        artifactId: created.artifact.id,
        targetVersion: 1,
        baseVersion: 2,
        note: "Rollback to v1",
      });
      expect(v3.artifact.headVersion).toBe(3);
      expect(v3.version.restoredFromVersion).toBe(1);
      const v1DocSha = created.files.find((f) => f.path === "document.md")!.sha256;
      const v3DocSha = v3.files.find((f) => f.path === "document.md")!.sha256;
      expect(v3DocSha).toBe(v1DocSha);

      // Versions list newest-first
      const versions = store.listVersions({ artifactId: created.artifact.id });
      expect(versions.versions.map((v) => v.version)).toEqual([3, 2, 1]);

      // Stream events join live title & deletedAt
      const scopeEvents = store.listEventsForScope({
        scopeKind: "thread",
        threadId: "thread-1",
      });
      expect(scopeEvents.events).toHaveLength(2);
      expect(scopeEvents.events[0]!.id).toMatch(ARTIFACT_EVENT_ID_PATTERN);
      expect(scopeEvents.events[0]!.title).toBe("Design Proposal Final");
      expect(scopeEvents.events[0]!.action).toBe("created");
      expect(scopeEvents.events[1]!.action).toBe("updated");
    } finally {
      store.close();
    }
  });

  it("supports cursor pagination, soft delete, restore, purge, and 30-day trash + orphan blob sweep", async () => {
    const root = await makeTempDir();
    let nowMs = Date.parse("2026-06-01T00:00:00.000Z");
    const store = new ArtifactsStore(path.join(root, "artifacts"), {
      now: () => new Date(nowMs),
    });

    try {
      const a1 = await store.create({
        kind: "document",
        title: "Alpha Spec",
        files: [{ path: "document.md", data: "alpha content unique 1" }],
        projectPath: "/repo/a",
      });
      nowMs += 1_000;
      const a2 = await store.create({
        kind: "diagram",
        title: "Beta Diagram",
        files: [{ path: "diagram.mmd", data: "graph TD; A-->B;" }],
        projectPath: "/repo/a",
      });
      nowMs += 1_000;
      const a3 = await store.create({
        kind: "web",
        title: "Gamma Page",
        files: [{ path: "index.html", data: "<h1>Gamma</h1>" }],
        projectPath: "/repo/b",
      });

      // Cursor pagination (limit 2 -> nextCursor -> remaining 1)
      const page1 = store.list({ limit: 2, sortBy: "updatedAt" });
      expect(page1.items.map((x) => x.id)).toEqual([a3.artifact.id, a2.artifact.id]);
      expect(page1.nextCursor).not.toBeNull();
      const page2 = store.list({ limit: 2, sortBy: "updatedAt", cursor: page1.nextCursor! });
      expect(page2.items.map((x) => x.id)).toEqual([a1.artifact.id]);
      expect(page2.nextCursor).toBeNull();

      // Soft delete a1 -> excluded from default list, update returns deleted=true conflict
      const deleted = store.delete(a1.artifact.id);
      expect(deleted.deletedAt).not.toBeNull();
      expect(store.list().items.map((x) => x.id)).not.toContain(a1.artifact.id);
      expect(store.list({ deletedOnly: true }).items.map((x) => x.id)).toEqual([a1.artifact.id]);

      await expect(
        store.update({
          artifactId: a1.artifact.id,
          baseVersion: 1,
          patches: [{ old: "alpha", new: "ALPHA" }],
        }),
      ).rejects.toMatchObject({
        code: ARTIFACT_ERROR_CODES.VERSION_CONFLICT,
        details: { currentVersion: 1, deleted: true },
      });

      // Restore deleted and soft-delete again
      const restored = store.restoreDeleted(a1.artifact.id);
      expect(restored.deletedAt).toBeNull();
      store.delete(a1.artifact.id);

      // Soft-delete a2 and manually purge it
      store.delete(a2.artifact.id);
      expect(store.purgeDeleted(a2.artifact.id)).toEqual({
        purged: true,
        artifactId: a2.artifact.id,
      });
      expect(store.list({ includeDeleted: true }).items.map((x) => x.id)).not.toContain(
        a2.artifact.id,
      );

      // Plant an old orphan blob and backdate a1's blob so sweep removes them after 31 days
      const a1Sha = a1.files[0]!.sha256;
      const a1BlobPath = path.join(store.blobsDirectory, a1Sha.slice(0, 2), a1Sha);
      const orphanSha = "a".repeat(64);
      const orphanDir = path.join(store.blobsDirectory, "aa");
      const orphanPath = path.join(orphanDir, orphanSha);
      await mkdir(orphanDir, { recursive: true });
      await writeFile(orphanPath, "orphan");

      const sweepTimeMs = nowMs + 31 * 24 * 60 * 60 * 1_000;
      const oldTime = new Date(sweepTimeMs - 20 * 60 * 1_000);
      await utimes(a1BlobPath, oldTime, oldTime);
      await utimes(orphanPath, oldTime, oldTime);

      const swept = await store.sweepTrash(sweepTimeMs);
      expect(swept.purgedArtifacts).toBe(1);
      expect(swept.deletedBlobs).toBeGreaterThanOrEqual(2);
      await expect(stat(a1BlobPath)).rejects.toThrow();
      await expect(stat(orphanPath)).rejects.toThrow();

      // Active artifact a3 blob remains intact
      const a3Sha = a3.files[0]!.sha256;
      const a3BlobPath = path.join(store.blobsDirectory, a3Sha.slice(0, 2), a3Sha);
      expect((await stat(a3BlobPath)).isFile()).toBe(true);
    } finally {
      store.close();
    }
  });

  it("supports Promote idempotency, Comments draft hiding + anchor staleness, Workspace .md sync, and non-cascading Share ledger", async () => {
    const root = await makeTempDir();
    const projectDir = await makeTempDir();
    const outsideDir = await makeTempDir();
    let nowMs = Date.parse("2026-06-05T10:00:00.000Z");
    const store = new ArtifactsStore(path.join(root, "artifacts"), {
      now: () => new Date(nowMs),
    });

    try {
      // 1. Promote idempotency & batch lookup by sourceUiCardId
      const promoted1 = await store.create({
        kind: "web",
        title: "Promoted Chart",
        files: [{ path: "index.html", data: "<h1>Chart</h1>" }],
        sourceUiCardId: "card-11111111-1111-4111-8111-111111111111",
        originThreadId: "thread-p1",
        authorKind: "promote",
      });
      const promotedDup = await store.create({
        kind: "web",
        title: "Duplicate Attempt",
        files: [{ path: "index.html", data: "<h1>Other</h1>" }],
        sourceUiCardId: "card-11111111-1111-4111-8111-111111111111",
        originThreadId: "thread-p1",
        authorKind: "promote",
      });
      expect(promotedDup.artifact.id).toBe(promoted1.artifact.id);
      expect(store.findBySourceUiCardId("card-11111111-1111-4111-8111-111111111111")?.id).toBe(
        promoted1.artifact.id,
      );
      expect(
        Object.keys(
          store.listBySourceUiCards([
            "card-11111111-1111-4111-8111-111111111111",
            "card-22222222-2222-4222-8222-222222222222",
          ]),
        ),
      ).toEqual(["card-11111111-1111-4111-8111-111111111111"]);
      const events = store.listEventsForScope({ scopeKind: "thread", threadId: "thread-p1" });
      expect(events.events[0]!.action).toBe("promoted");

      // 2. Comments lifecycle: draft -> update -> delete / markSent -> reply -> resolve + stale anchor
      const doc = await store.create({
        kind: "document",
        title: "Syncable Spec",
        files: [
          { path: "document.md", data: "# Spec\n\nKeep this quote intact.\n" },
          {
            path: "assets/logo.png",
            data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]),
            mediaType: "image/png",
          },
        ],
        projectPath: projectDir,
        originThreadId: "thread-doc-1",
      });

      const draft1 = await store.createCommentDraft({
        artifactId: doc.artifact.id,
        anchorVersion: 1,
        anchor: {
          kind: "document_text",
          filePath: "document.md",
          quote: "Keep this quote intact.",
        },
        body: "Initial draft note",
        targetScope: { hostId: "local", scopeKind: "thread", threadId: "thread-doc-1" },
      });
      expect(draft1.id).toMatch(ARTIFACT_COMMENT_ID_PATTERN);
      expect(draft1.status).toBe("draft");
      expect(draft1.anchorStatus).toBe("active");

      const draft2 = await store.createCommentDraft({
        artifactId: doc.artifact.id,
        anchorVersion: 1,
        anchor: { kind: "general" },
        body: "Will be deleted",
      });
      const editedDraft1 = await store.updateCommentDraft({
        commentId: draft1.id,
        body: "Refined draft note",
      });
      expect(editedDraft1.body).toBe("Refined draft note");
      expect(store.deleteCommentDraft({ commentId: draft2.id }).deleted).toBe(true);

      // hideDrafts: true strictly excludes draft comments (even if status: "draft" requested)
      expect(
        (await store.listComments({ artifactId: doc.artifact.id, hideDrafts: true })).comments,
      ).toHaveLength(0);
      expect(
        (
          await store.listComments({
            artifactId: doc.artifact.id,
            status: "draft",
            hideDrafts: true,
          })
        ).comments,
      ).toHaveLength(0);
      expect((await store.listComments({ artifactId: doc.artifact.id })).comments).toHaveLength(1);

      // markSent transitions draft -> sent and updates sentCommentCount in list/get
      nowMs += 1_000;
      const marked = await store.markCommentsSent({ commentIds: [draft1.id] });
      expect(marked.comments[0]!.status).toBe("sent");
      expect(marked.comments[0]!.sentAt).not.toBeNull();
      expect(store.get({ artifactId: doc.artifact.id }).artifact.sentCommentCount).toBe(1);
      expect(store.list().items.find((item) => item.id === doc.artifact.id)?.sentCommentCount).toBe(
        1,
      );

      // Cannot edit or delete sent comment
      await expect(
        store.updateCommentDraft({ commentId: draft1.id, body: "nope" }),
      ).rejects.toMatchObject({ code: ARTIFACT_ERROR_CODES.VERSION_CONFLICT });

      // Reply & resolve
      const replied = await store.replyComment({
        commentId: draft1.id,
        body: "Addressed in v2",
        authorKind: "agent",
        authorId: "thread-doc-1",
      });
      expect(replied.replies).toHaveLength(1);
      expect(replied.replies[0]!.id).toMatch(ARTIFACT_REPLY_ID_PATTERN);

      const resolved = await store.resolveComment({
        commentId: draft1.id,
        resolved: true,
        resolvedBy: "thread-doc-1",
      });
      expect(resolved.status).toBe("resolved");
      expect(store.get({ artifactId: doc.artifact.id }).artifact.sentCommentCount).toBe(0);

      // Default list excludes resolved; includeResolved: true includes it
      expect((await store.listComments({ artifactId: doc.artifact.id })).comments).toHaveLength(0);
      expect(
        (await store.listComments({ artifactId: doc.artifact.id, includeResolved: true })).comments,
      ).toHaveLength(1);

      // 3. Workspace .md sync: security rejections + dual-hash state transitions
      for (const badPath of [
        "../outside.md",
        "/abs/path.md",
        ".hidden/spec.md",
        "docs/.secret.md",
        "notes.txt",
      ]) {
        await expect(
          store.workspaceSync({ artifactId: doc.artifact.id, action: "bind", relPath: badPath }),
        ).rejects.toMatchObject({ code: ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH });
      }

      const outsideFile = path.join(outsideDir, "escaped.md");
      await writeFile(outsideFile, "# Outside\n", "utf8");
      await symlink(outsideFile, path.join(projectDir, "escape-link.md"));
      await expect(
        store.workspaceSync({
          artifactId: doc.artifact.id,
          action: "bind",
          relPath: "escape-link.md",
        }),
      ).rejects.toMatchObject({ code: ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH });

      // Bind to non-existent nested .md -> missing -> push creates file -> synced
      const unbound = await store.workspaceSync({ artifactId: doc.artifact.id, action: "status" });
      expect(unbound.state).toBe("unbound");

      const bound = await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "bind",
        relPath: "docs/spec.md",
      });
      expect(bound.state).toBe("missing");
      expect(bound.boundPath).toBe("docs/spec.md");

      const pushed = await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "push",
        baseVersion: 1,
        expectedDiskSha256: null,
      });
      expect(pushed.state).toBe("synced");
      expect(await readFile(path.join(projectDir, "docs/spec.md"), "utf8")).toBe(
        "# Spec\n\nKeep this quote intact.\n",
      );

      // Modify disk -> disk_ahead -> diff -> pull creates v2 (authorKind="sync") and preserves assets/*
      const diskV2 = "# Spec\n\nQuote was removed on disk.\n";
      await writeFile(path.join(projectDir, "docs/spec.md"), diskV2, "utf8");
      const diskSha = createHash("sha256").update(diskV2, "utf8").digest("hex");

      const statusAhead = await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "status",
      });
      expect(statusAhead.state).toBe("disk_ahead");
      expect(statusAhead.diskSha256).toBe(diskSha);

      const diffPreview = await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "diff",
      });
      expect(diffPreview.oldText).toContain("Keep this quote intact.");
      expect(diffPreview.newText).toContain("Quote was removed on disk.");

      // Push without force or matching expectedDiskSha256 is rejected with WORKSPACE_SYNC_CONFLICT
      await expect(
        store.workspaceSync({
          artifactId: doc.artifact.id,
          action: "push",
          baseVersion: 1,
          expectedDiskSha256: pushed.diskSha256,
        }),
      ).rejects.toMatchObject({ code: ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_CONFLICT });

      // Pull from disk -> v2, authorKind = "sync", assets/logo.png preserved, old comment anchor now "stale"
      const pulled = await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "pull",
        baseVersion: 1,
        expectedDiskSha256: diskSha,
      });
      expect(pulled.state).toBe("synced");
      expect(pulled.headVersion).toBe(2);
      expect(pulled.detail!.version.authorKind).toBe("sync");
      expect(pulled.detail!.files.map((f) => f.path)).toEqual(["assets/logo.png", "document.md"]);

      const afterPullComments = await store.listComments({
        artifactId: doc.artifact.id,
        includeResolved: true,
      });
      expect(afterPullComments.comments[0]!.anchorStatus).toBe("stale");

      // Edit artifact -> artifact_ahead -> modify disk -> diverged -> push with force: true resolves
      await store.update({
        artifactId: doc.artifact.id,
        baseVersion: 2,
        files: [{ path: "document.md", data: "# Spec v3 from artifact\n" }],
        authorKind: "user",
      });
      expect(
        (await store.workspaceSync({ artifactId: doc.artifact.id, action: "status" })).state,
      ).toBe("artifact_ahead");

      await writeFile(path.join(projectDir, "docs/spec.md"), "# Diverged disk edit\n", "utf8");
      expect(
        (await store.workspaceSync({ artifactId: doc.artifact.id, action: "status" })).state,
      ).toBe("diverged");

      const forcedPush = await store.workspaceSync({
        artifactId: doc.artifact.id,
        action: "push",
        baseVersion: 3,
        force: true,
      });
      expect(forcedPush.state).toBe("synced");
      expect(await readFile(path.join(projectDir, "docs/spec.md"), "utf8")).toBe(
        "# Spec v3 from artifact\n",
      );

      // 4. Share ledger survives local delete + purge (NO CASCADE delete!)
      const share = store.upsertShare({
        share: {
          artifactId: doc.artifact.id,
          provider: "official",
          remoteRef: "shr_123",
          shareUrl: "https://share.example.com/s/shr_123",
          accountId: "acct_1",
          titleSnapshot: "Syncable Spec",
          publishedVersion: 3,
          revision: 1,
          accessMode: "public",
          expiresAt: "2026-07-05T10:00:00.000Z",
          publishedAt: "2026-06-05T10:05:00.000Z",
          updatedAt: "2026-06-05T10:05:00.000Z",
        },
      });
      expect(share.localArtifactDeleted).toBe(false);
      expect(store.get({ artifactId: doc.artifact.id }).artifact.shares).toHaveLength(1);

      // Soft delete -> localArtifactDeleted: true
      store.delete(doc.artifact.id);
      expect(
        store.listShares({ artifactId: doc.artifact.id }).shares[0]!.localArtifactDeleted,
      ).toBe(true);

      // Permanent purge -> share record MUST remain in artifact_shares with localArtifactDeleted: true!
      store.purgeDeleted(doc.artifact.id);
      const survivingShares = store.listShares({ artifactId: doc.artifact.id }).shares;
      expect(survivingShares).toHaveLength(1);
      expect(survivingShares[0]!.remoteRef).toBe("shr_123");
      expect(survivingShares[0]!.localArtifactDeleted).toBe(true);

      // Explicit removeShare removes it
      expect(store.removeShare({ artifactId: doc.artifact.id, provider: "official" }).removed).toBe(
        true,
      );
      expect(store.listShares({ artifactId: doc.artifact.id }).shares).toHaveLength(0);
    } finally {
      store.close();
    }
  });
});
