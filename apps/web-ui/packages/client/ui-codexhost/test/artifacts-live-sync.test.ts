import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ARTIFACT_ANNOTATIONS_CLOSE,
  ARTIFACT_ANNOTATIONS_OPEN,
  ARTIFACTS_COMMENTS_LIST_METHOD,
  ARTIFACTS_COMMENTS_MARK_SENT_METHOD,
  type ArtifactCommentRecord,
  type ArtifactSummary,
} from "@codexhost/shared-contracts/artifacts";
import {
  ARTIFACTS_CHANGED_DEDUPE_WINDOW_MS,
  ArtifactsStore,
  artifactsStore,
} from "../src/client/artifacts/artifacts-store.ts";
import { ArtifactCommentsStore } from "../src/client/artifacts/annotations/artifact-comments-store.ts";
import { resolveChatCardOpenVersion } from "../src/client/artifacts/entry/ArtifactChatNode.tsx";
import {
  resolveVersionFetchTarget,
  shouldFollowLatestAfterFetch,
} from "../src/client/artifacts/viewer/use-artifact-viewer.ts";

const ARTIFACT_A = "art_01JXYZ1234567890ABCDEFGHJA";
const ARTIFACT_B = "art_01JXYZ1234567890ABCDEFGHJB";

const SAMPLE_SUMMARY: ArtifactSummary = {
  id: ARTIFACT_A,
  kind: "document",
  title: "Migration Checklist",
  excerpt: "Phased rollout checklist",
  entryPath: "document.md",
  projectPath: "/repo",
  originThreadId: "thr_1",
  originRoomId: null,
  sourceUiCardId: null,
  workspaceSyncPath: null,
  headVersion: 2,
  fileCount: 1,
  totalBytes: 512,
  createdAt: "2026-12-28T00:00:00.000Z",
  updatedAt: "2026-12-28T01:00:00.000Z",
  deletedAt: null,
};

function okRpcResponse(value: unknown): Response {
  return new Response(JSON.stringify({ result: { ok: true, value } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function makeComment(overrides: Partial<ArtifactCommentRecord> = {}): ArtifactCommentRecord {
  return {
    id: "cmt_01JXYZ1234567890ABCDEFGHJ1",
    artifactId: ARTIFACT_A,
    anchorVersion: 2,
    anchor: {
      kind: "document_text",
      filePath: "document.md",
      quote: "Add rollback criteria",
      headingSlug: "rollout",
    },
    anchorStatus: "active",
    body: "Please add explicit rollback metrics.",
    status: "draft",
    targetScope: { hostId: "local", scopeKind: "thread", threadId: "thr_1" },
    sentAt: null,
    resolvedAt: null,
    resolvedBy: null,
    replies: [],
    createdAt: "2026-12-28T01:00:00.000Z",
    updatedAt: "2026-12-28T01:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  artifactsStore.reset();
});

describe("ArtifactCommentsStore live sync & artifact draft submission", () => {
  it("packages only draft comments for the target artifact and transitions state on onSent", async () => {
    const store = new ArtifactCommentsStore();
    artifactsStore.recordSummary(SAMPLE_SUMMARY);

    const draftOne = makeComment({
      id: "cmt_draft_1",
      body: "Clarify retry backoff",
    });
    const draftTwo = makeComment({
      id: "cmt_draft_2",
      anchor: { kind: "general" },
      body: "Add owner column to table",
    });
    const alreadySent = makeComment({
      id: "cmt_sent_1",
      status: "sent",
      sentAt: "2026-12-28T01:05:00.000Z",
      body: "Already delivered",
    });
    const resolvedComment = makeComment({
      id: "cmt_resolved_1",
      status: "resolved",
      sentAt: "2026-12-28T01:05:00.000Z",
      resolvedAt: "2026-12-28T01:10:00.000Z",
      resolvedBy: "agent",
      body: "Resolved item",
    });

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        okRpcResponse({
          comments: [draftOne, draftTwo, alreadySent, resolvedComment],
        }),
      )
      .mockResolvedValueOnce(
        okRpcResponse({
          comments: [
            { ...draftOne, status: "sent", sentAt: "2026-12-28T01:15:00.000Z" },
            { ...draftTwo, status: "sent", sentAt: "2026-12-28T01:15:00.000Z" },
          ],
        }),
      );

    await store.loadArtifactComments(ARTIFACT_A);

    const prepared = store.prepareArtifactDraftSubmission(ARTIFACT_A);
    expect(prepared).not.toBeNull();
    expect(prepared!.commentIds).toEqual(["cmt_draft_1", "cmt_draft_2"]);
    expect(prepared!.blockText.startsWith(ARTIFACT_ANNOTATIONS_OPEN)).toBe(true);
    expect(prepared!.blockText.endsWith(ARTIFACT_ANNOTATIONS_CLOSE)).toBe(true);
    expect(prepared!.blockText).toContain("Migration Checklist");
    expect(prepared!.blockText).toContain("Clarify retry backoff");
    expect(prepared!.blockText).toContain("Add owner column to table");
    expect(prepared!.blockText).not.toContain("Already delivered");
    expect(prepared!.blockText).not.toContain("Resolved item");

    // Drafts remain untouched until onSent() is invoked.
    expect(store.getArtifactComments(ARTIFACT_A).filter((c) => c.status === "draft")).toHaveLength(
      2,
    );
    expect(
      store.getDraftsForScope({ hostId: "local", scopeKind: "thread", threadId: "thr_1" }),
    ).toHaveLength(2);

    // Invoking onSent() marks drafts sent optimistically, clears scope capsule, and commits RPC once.
    prepared!.onSent();
    prepared!.onSent();

    expect(store.getArtifactComments(ARTIFACT_A).filter((c) => c.status === "draft")).toHaveLength(
      0,
    );
    expect(
      store.getDraftsForScope({ hostId: "local", scopeKind: "thread", threadId: "thr_1" }),
    ).toHaveLength(0);

    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        `api/${ARTIFACTS_COMMENTS_MARK_SENT_METHOD}`,
        expect.objectContaining({ method: "POST" }),
      );
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(store.prepareArtifactDraftSubmission(ARTIFACT_A)).toBeNull();
  });

  it("reserves in-flight scope drafts on prepareScopeSubmission({ reserve: true }) and restores them on onCancel", async () => {
    const store = new ArtifactCommentsStore();
    artifactsStore.recordSummary(SAMPLE_SUMMARY);
    const scope = { hostId: "local", scopeKind: "thread" as const, threadId: "thr_1" };
    const draft = makeComment({ id: "cmt_reserve_1", body: "Tighten metrics" });

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(okRpcResponse({ comments: [draft] }))
      .mockResolvedValueOnce(
        okRpcResponse({
          comments: [{ ...draft, status: "sent", sentAt: "2026-12-28T01:20:00.000Z" }],
        }),
      );

    await store.loadArtifactComments(ARTIFACT_A);

    const first = store.prepareScopeSubmission(scope, { reserve: true });
    expect(first).not.toBeNull();
    expect(first!.commentIds).toEqual(["cmt_reserve_1"]);

    // While first send is in flight, concurrent sends skip the reserved draft.
    expect(store.getDraftsForScope(scope, { excludeReserved: true })).toHaveLength(0);
    expect(store.prepareScopeSubmission(scope, { reserve: true })).toBeNull();
    expect(store.prepareArtifactDraftSubmission(ARTIFACT_A)).toBeNull();

    // Failing the first send invokes onCancel(), releasing reservation for retry.
    first!.onCancel();
    expect(store.getDraftsForScope(scope, { excludeReserved: true })).toHaveLength(1);

    const retry = store.prepareScopeSubmission(scope, { reserve: true });
    expect(retry).not.toBeNull();
    expect(retry!.commentIds).toEqual(["cmt_reserve_1"]);
    retry!.onSent();
    // Late onCancel after onSent is a no-op.
    retry!.onCancel();

    expect(store.getDraftsForScope(scope)).toHaveLength(0);
    expect(store.prepareScopeSubmission(scope, { reserve: true })).toBeNull();
  });

  it("ignores stale out-of-order loadArtifactComments responses and keeps existing cache intact", async () => {
    const store = new ArtifactCommentsStore();
    const initialComment = makeComment({ id: "cmt_1", status: "sent" });
    const resolvedComment = makeComment({
      id: "cmt_1",
      status: "resolved",
      resolvedAt: "2026-12-28T02:00:00.000Z",
      resolvedBy: "agent",
      replies: [
        {
          id: "rep_1",
          authorKind: "agent",
          authorId: null,
          body: "Updated the table with an owner column.",
          createdAt: "2026-12-28T02:00:00.000Z",
        },
      ],
    });

    let resolveFirst!: (res: Response) => void;
    let resolveSecond!: (res: Response) => void;

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(okRpcResponse({ comments: [initialComment] }))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    await store.loadArtifactComments(ARTIFACT_A);
    expect(store.getArtifactComments(ARTIFACT_A)).toEqual([initialComment]);

    const req1 = store.loadArtifactComments(ARTIFACT_A);
    const req2 = store.loadArtifactComments(ARTIFACT_A);

    // Existing cache remains visible while refreshing (no flash to empty).
    expect(store.getArtifactComments(ARTIFACT_A)).toEqual([initialComment]);

    // Newer request resolves first with agent reply & resolved state.
    resolveSecond(okRpcResponse({ comments: [resolvedComment] }));
    await req2;
    expect(store.getArtifactComments(ARTIFACT_A)).toEqual([resolvedComment]);

    // Stale earlier request resolves later and must NOT overwrite newer resolved state.
    resolveFirst(okRpcResponse({ comments: [initialComment] }));
    await req1;
    expect(store.getArtifactComments(ARTIFACT_A)).toEqual([resolvedComment]);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      `api/${ARTIFACTS_COMMENTS_LIST_METHOD}`,
      expect.objectContaining({ method: "POST" }),
    );
  });
});

describe("ArtifactsStore.handleChangedEvent dedupe window", () => {
  it("coalesces duplicate broadcasts for the same artifact within 120ms without dropping other artifacts", () => {
    vi.useFakeTimers();
    let clock = 1000;
    const store = new ArtifactsStore({
      now: () => clock,
      changedEventDedupeWindowMs: ARTIFACTS_CHANGED_DEDUPE_WINDOW_MS,
    });

    // Three channels broadcast the same mutation within a few milliseconds.
    store.handleChangedEvent({ artifactId: ARTIFACT_A, reason: "updated" });
    clock += 8;
    store.handleChangedEvent({ artifactId: ARTIFACT_A, reason: "updated" });
    clock += 12;
    store.handleChangedEvent({ artifactId: ARTIFACT_A });

    expect(store.getSnapshot().artifactRevisions[ARTIFACT_A]).toBe(1);
    expect(store.getSnapshot().revision).toBe(1);

    // Different artifact within the same window is NOT suppressed.
    clock += 5;
    store.handleChangedEvent({ artifactId: ARTIFACT_B, reason: "created" });
    expect(store.getSnapshot().artifactRevisions[ARTIFACT_B]).toBe(1);
    expect(store.getSnapshot().revision).toBe(2);

    // After the dedupe window expires, subsequent mutations increment normally.
    clock += ARTIFACTS_CHANGED_DEDUPE_WINDOW_MS;
    store.handleChangedEvent({ artifactId: ARTIFACT_A, reason: "updated" });
    expect(store.getSnapshot().artifactRevisions[ARTIFACT_A]).toBe(2);
    expect(store.getSnapshot().revision).toBe(3);

    // Distinct reason within the window coalesces into a single trailing flush with latest payload.
    clock += 20;
    store.handleChangedEvent({ artifactId: ARTIFACT_A, reason: "comment_resolved" });
    expect(store.getSnapshot().artifactRevisions[ARTIFACT_A]).toBe(2);

    clock += ARTIFACTS_CHANGED_DEDUPE_WINDOW_MS;
    vi.advanceTimersByTime(ARTIFACTS_CHANGED_DEDUPE_WINDOW_MS);
    expect(store.getSnapshot().artifactRevisions[ARTIFACT_A]).toBe(3);

    // Direct notifyMutation stays immediate and bypasses event dedupe.
    store.notifyMutation(ARTIFACT_A);
    store.notifyMutation(ARTIFACT_A);
    expect(store.getSnapshot().artifactRevisions[ARTIFACT_A]).toBe(5);

    // Per-artifact mutations do not bump reconnectRevision; reconnects and wildcard changes do.
    expect(store.getSnapshot().reconnectRevision).toBe(0);
    store.handleReconnect();
    expect(store.getSnapshot().reconnectRevision).toBe(1);
    store.notifyMutation();
    expect(store.getSnapshot().reconnectRevision).toBe(2);
  });

  it("refreshes open and retained mounted summaries on handleReconnect while skipping cold cached summaries", async () => {
    const store = new ArtifactsStore();
    const ARTIFACT_C = "art_01JXYZ1234567890ABCDEFGHJC";
    const ARTIFACT_D = "art_01JXYZ1234567890ABCDEFGHJD";
    const summaryB: ArtifactSummary = {
      ...SAMPLE_SUMMARY,
      id: ARTIFACT_B,
      title: "Open Sidebar Summary B",
    };
    const summaryC: ArtifactSummary = {
      ...SAMPLE_SUMMARY,
      id: ARTIFACT_C,
      title: "Mounted Chat Card Summary C",
    };
    const summaryD: ArtifactSummary = {
      ...SAMPLE_SUMMARY,
      id: ARTIFACT_D,
      title: "Cold Summary D",
    };
    store.recordSummaries([SAMPLE_SUMMARY, summaryB, summaryC, summaryD]);

    const requestedIds: string[] = [];
    let servedVersion = 3;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { payload: { args: { artifactId: string } } };
      requestedIds.push(body.payload.args.artifactId);
      const nextVersion = servedVersion;
      return okRpcResponse({
        artifact: { ...SAMPLE_SUMMARY, id: body.payload.args.artifactId, headVersion: nextVersion },
        version: {
          version: nextVersion,
          authorKind: "agent",
          authorId: null,
          note: null,
          restoredFromVersion: null,
          fileCount: 1,
          totalBytes: 512,
          createdAt: "2026-12-28T02:00:00.000Z",
        },
        files: [],
      });
    });

    // With no active/open/retained artifact, handleReconnect bumps revisions without issuing any getArtifact RPCs.
    store.handleReconnect();
    expect(store.getSnapshot().revision).toBe(1);
    expect(store.getSnapshot().reconnectRevision).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Open library artifact A, open sidebar artifact B, and retain mounted chat card C; cold D must stay skipped.
    store.selectLibraryArtifact(ARTIFACT_A);
    store.openArtifact({ artifactId: ARTIFACT_B });
    const releaseC1 = store.retainSummary(ARTIFACT_C);
    const releaseC2 = store.retainSummary(ARTIFACT_C);
    store.handleReconnect();

    expect(store.getSnapshot().revision).toBe(2);
    expect(store.getSnapshot().reconnectRevision).toBe(2);
    await vi.waitFor(() => {
      expect(store.getCachedSummary(ARTIFACT_A)?.summary?.headVersion).toBe(3);
      expect(store.getCachedSummary(ARTIFACT_B)?.summary?.headVersion).toBe(3);
      expect(store.getCachedSummary(ARTIFACT_C)?.summary?.headVersion).toBe(3);
    });
    expect(new Set(requestedIds)).toEqual(new Set([ARTIFACT_A, ARTIFACT_B, ARTIFACT_C]));
    expect(store.getCachedSummary(ARTIFACT_D)?.summary?.headVersion).toBe(2);

    // Releasing only one of two mounted cards keeps C retained; releasing both stops refreshing C.
    requestedIds.length = 0;
    servedVersion = 4;
    releaseC1();
    store.handleReconnect();
    await vi.waitFor(() => {
      expect(store.getCachedSummary(ARTIFACT_A)?.summary?.headVersion).toBe(4);
      expect(store.getCachedSummary(ARTIFACT_B)?.summary?.headVersion).toBe(4);
      expect(store.getCachedSummary(ARTIFACT_C)?.summary?.headVersion).toBe(4);
    });
    expect(new Set(requestedIds)).toEqual(new Set([ARTIFACT_A, ARTIFACT_B, ARTIFACT_C]));

    requestedIds.length = 0;
    servedVersion = 5;
    releaseC2();
    store.handleReconnect();
    await vi.waitFor(() => {
      expect(store.getCachedSummary(ARTIFACT_A)?.summary?.headVersion).toBe(5);
      expect(store.getCachedSummary(ARTIFACT_B)?.summary?.headVersion).toBe(5);
    });
    expect(new Set(requestedIds)).toEqual(new Set([ARTIFACT_A, ARTIFACT_B]));
    expect(store.getCachedSummary(ARTIFACT_C)?.summary?.headVersion).toBe(4);
    expect(store.getCachedSummary(ARTIFACT_D)?.summary?.headVersion).toBe(2);

    // Remounting an unmounted card (C or D) calls non-forced ensureSummary, which revalidates stale cold cache on demand.
    requestedIds.length = 0;
    store.ensureSummary(ARTIFACT_D);
    await vi.waitFor(() => {
      expect(store.getCachedSummary(ARTIFACT_D)?.summary?.headVersion).toBe(5);
    });
    expect(requestedIds).toEqual([ARTIFACT_D]);

    // Once revalidated, a subsequent non-forced ensureSummary hits cache without another RPC.
    requestedIds.length = 0;
    store.ensureSummary(ARTIFACT_D);
    expect(requestedIds).toEqual([]);

    // Fresh server list via recordSummaries also clears stale status for unchanged items.
    store.recordSummaries([{ ...summaryC, headVersion: 4 }]);
    requestedIds.length = 0;
    store.ensureSummary(ARTIFACT_C);
    expect(requestedIds).toEqual([]);
  });
});

describe("Latest version following vs explicit historical selection", () => {
  it("opens chat cards in follow-latest mode unless explicitly clicking an older historical card", () => {
    expect(resolveChatCardOpenVersion(1, undefined)).toBeUndefined();
    expect(resolveChatCardOpenVersion(1, 1)).toBeUndefined();
    expect(resolveChatCardOpenVersion(2, 2)).toBeUndefined();
    expect(resolveChatCardOpenVersion(3, 2)).toBeUndefined();
    expect(resolveChatCardOpenVersion(1, 2)).toBe(1);
    expect(resolveChatCardOpenVersion(2, 4)).toBe(2);
  });

  it("promotes initial headVersion fetches to follow-latest while preserving explicit historical pinning", () => {
    // Auto-opened with no version: always follows latest.
    expect(resolveVersionFetchTarget(undefined, true)).toBeUndefined();
    expect(
      shouldFollowLatestAfterFetch({
        selectedVersion: undefined,
        followingLatest: true,
        pinnedExplicitly: false,
        fetchedVersion: 1,
        headVersion: 1,
      }),
    ).toBe(true);

    // Opened with initialVersion=1 while v1 was headVersion -> upgrades to follow latest.
    expect(
      shouldFollowLatestAfterFetch({
        selectedVersion: 1,
        followingLatest: false,
        pinnedExplicitly: false,
        fetchedVersion: 1,
        headVersion: 1,
      }),
    ).toBe(true);
    // Subsequent revision refresh uses undefined version so viewer jumps to v2+.
    expect(resolveVersionFetchTarget(1, true)).toBeUndefined();

    // Opened an older historical card (v1 when head is v2) -> stays pinned to v1.
    expect(
      shouldFollowLatestAfterFetch({
        selectedVersion: 1,
        followingLatest: false,
        pinnedExplicitly: false,
        fetchedVersion: 1,
        headVersion: 2,
      }),
    ).toBe(false);
    expect(resolveVersionFetchTarget(1, false)).toBe(1);

    // Explicitly switched to a version in the history drawer -> stays pinned even if equal.
    expect(
      shouldFollowLatestAfterFetch({
        selectedVersion: 1,
        followingLatest: false,
        pinnedExplicitly: true,
        fetchedVersion: 1,
        headVersion: 1,
      }),
    ).toBe(false);
  });
});
