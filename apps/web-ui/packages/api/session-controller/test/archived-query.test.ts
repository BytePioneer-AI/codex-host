import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import type { WebToolOutputReference } from "@codexhost/shared-contracts";
import { SessionId, SessionLogOffset } from "@deepseek-ai/dsh-session/types";
import type { WorkspaceId } from "@deepseek-ai/dsh-workspace/types";
import type { RemoteResult } from "@deepseek-ai/dsh-typert-protocol";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import { carrierFailure } from "@deepseek-ai/dsh-api-gateway/client";
import type { SessionListRequest, SessionListValue, SessionSummary } from "../src/types.ts";
import { SessionManager } from "../src/client/sessions/manager.ts";
import { ProjectionValueStore } from "../src/client/sessions/projection-store.ts";
import {
  MAX_RECENT_SESSION_VIEW_BYTES,
  MAX_RECENT_SESSION_VIEWS,
  RecentSessionViews,
  type SessionViewData,
} from "../src/client/sessions/recent-views.ts";
import { ClientSessions } from "../src/client/sessions/service.ts";
import type { SessionRemotes } from "../src/client/sessions/remotes.ts";
import { Session } from "../src/client/sessions/session.ts";
import { estimateUnknownBytes } from "../src/client/memory-budget.ts";
import { MAX_TOOL_OUTPUT_CACHE_BYTES, ToolOutputCache } from "../src/client/tool-output.ts";
import { TYPERT_REMOTE } from "../generated/remote.js";

// The browser export is a loader bundle. Load the same Gateway source in Node.
vi.mock("@deepseek-ai/dsh-api-gateway/client", () => import("../../gateway/src/client/index.ts"));

const ordinary = SessionId("ordinary");
const archived = SessionId("archived");
const deleted = SessionId("deleted");
const alpha = "alpha" as WorkspaceId;
const beta = "beta" as WorkspaceId;
const row = (sessionId: SessionId, running = false): SessionSummary => ({
  sessionId,
  agentAvailable: true,
  updatedAt: 1,
  running,
  blank: false,
});
const ok = (
  items: readonly SessionSummary[],
  archivedSessionIds?: readonly SessionId[],
): RemoteResult<SessionListValue> => ({
  ok: true,
  value: { items, ...(archivedSessionIds === undefined ? {} : { archivedSessionIds }) },
});
const ids = (manager: SessionManager) =>
  manager.getListSnapshot().items.map((summary) => summary.sessionId);

function fixture() {
  const list = vi.fn<(request: SessionListRequest) => Promise<RemoteResult<SessionListValue>>>(
    async () => ok([row(ordinary)]),
  );
  const manager = new SessionManager({ session: { list } } as unknown as SessionRemotes);
  return { manager, list };
}

it("keeps the optional archive fields through the generated wire codecs", () => {
  const descriptor = TYPERT_REMOTE.descriptors.find(
    (item) => item.namespace === "session" && item.method === "list",
  );
  const request = descriptor?.parameters[0]?.codec;
  const response = descriptor?.result;
  expect(request?.mode).toBe("strict");
  expect(response?.mode).toBe("strict");
  if (request?.mode !== "strict" || response?.mode !== "strict") throw new Error("missing codec");
  expect(request.create().parse({})).toEqual({});
  expect(request.create().parse({ includeArchived: true })).toEqual({ includeArchived: true });
  expect(request.create().parse({ includeArchived: false })).toEqual({ includeArchived: false });
  expect(response.create().parse({ items: [], archivedSessionIds: [archived] })).toEqual({
    items: [],
    archivedSessionIds: [archived],
  });
  expect(response.create().parse({ items: [] })).toEqual({ items: [] });
  const sessionListMetadata = {
    blank: false,
    lastPromptAt: 1000,
    lastStartedAt: 1000,
    lastCompletedAt: 2000,
  };
  const projections = { kind: "cached", asOfSeq: 0, values: { sessionListMetadata } };
  const value = { items: [{ ...row(ordinary), projections }] };
  expect(response.create().parse(value)).toEqual(value);
  expect(response.create().parse({ items: [], nextCursor: "native-next" })).toEqual({
    items: [],
    nextCursor: "native-next",
  });
  expect(request.create().parse({ sessionId: ordinary, cursor: "native-next" })).toEqual({
    sessionId: ordinary,
    cursor: "native-next",
  });
});

it("defaults to active-only and reuses only same-scope in-flight refreshes", async () => {
  const { manager, list } = fixture();
  const gate = Promise.withResolvers<RemoteResult<SessionListValue>>();
  list.mockReturnValueOnce(gate.promise);
  const first = manager.refreshList();
  expect(manager.refreshList()).toBe(first);
  expect(list).toHaveBeenCalledExactlyOnceWith({ includeArchived: false });
  gate.resolve(ok([row(ordinary)]));
  await first;
  await manager.setIncludeArchived(true);
  await manager.setIncludeArchived(true);
  expect(list).toHaveBeenCalledTimes(2);
  await manager.refreshList();
  expect(list).toHaveBeenLastCalledWith({ includeArchived: true });
  await manager.setIncludeArchived(false);
  expect(list).toHaveBeenLastCalledWith({ includeArchived: false });
  await manager.dispose();
});

it("loads the new scope while an old scope is in flight and fences both stale responses", async () => {
  const { manager, list } = fixture();
  const first = Promise.withResolvers<RemoteResult<SessionListValue>>();
  const second = Promise.withResolvers<RemoteResult<SessionListValue>>();
  list.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const activePull = manager.refreshList();
  const archivePull = manager.setIncludeArchived(true);
  expect(list.mock.calls.map(([request]) => request.includeArchived)).toEqual([false, true]);
  await manager.setIncludeArchived(false);
  expect(list).toHaveBeenCalledTimes(3);
  manager.handleSessionAdded(row(SessionId("live")));
  second.resolve(ok([row(archived)], [archived]));
  first.resolve(ok([row(deleted)]));
  await Promise.all([activePull, archivePull]);
  expect(ids(manager)).toEqual([SessionId("live"), ordinary]);
  expect(manager.getListSnapshot().state).toBe("idle");
  await manager.dispose();
});

it("preserves loaded known archives and resident/running state, but drops missing ordinary rows", async () => {
  const { manager, list } = fixture();
  list.mockResolvedValueOnce(ok([row(ordinary), row(archived, true), row(deleted)], [archived]));
  await manager.setIncludeArchived(true);
  const resident = manager.get(archived);
  const before = resident.getSnapshot();
  list.mockResolvedValueOnce(ok([row(ordinary)], [archived]));
  await manager.setIncludeArchived(false);
  expect(ids(manager)).toEqual([ordinary, archived]);
  expect(manager.get(archived)).toBe(resident);
  expect(resident.getSnapshot()).toBe(before);
  expect(resident.getSnapshot().running).toBe(true);
  expect(resident.getSnapshot().removed).toBe(false);
  manager.resolveTarget(archived);
  // An inclusive list is authoritative for deletion, even for a formerly archived row.
  list.mockResolvedValueOnce(ok([row(ordinary)]));
  await manager.setIncludeArchived(true);
  expect(ids(manager)).toEqual([ordinary]);
  await manager.dispose();
});

const paged = (
  items: readonly SessionSummary[],
  nextCursor: string | null,
  archivedSessionIds: readonly SessionId[] = [],
): RemoteResult<SessionListValue> => ({
  ok: true,
  value: { items, nextCursor, archivedSessionIds },
});

it("merges native pages, deduplicates reordering and keeps an independent continuation across head refreshes", async () => {
  const { manager, list } = fixture();
  list.mockResolvedValueOnce(paged([row(ordinary)], "20"));
  await manager.refreshList();
  expect(manager.getListSnapshot().hasMore).toBe(true);
  list.mockResolvedValueOnce(paged([row(ordinary), row(archived)], "40"));
  await manager.loadMore();
  expect(list).toHaveBeenLastCalledWith({ includeArchived: false, cursor: "20" });
  expect(ids(manager)).toEqual([ordinary, archived]);
  list.mockResolvedValueOnce(paged([{ ...row(archived), updatedAt: 100 }], "20"));
  await manager.refreshList();
  expect(ids(manager)).toEqual([ordinary, archived]);
  list.mockResolvedValueOnce(paged([row(deleted)], null));
  await manager.loadMore();
  expect(list).toHaveBeenLastCalledWith({ includeArchived: false, cursor: "40" });
  expect(new Set(ids(manager)).size).toBe(3);
  const count = list.mock.calls.length;
  await manager.loadMore();
  expect(list).toHaveBeenCalledTimes(count);
  expect(manager.getListSnapshot().hasMore).toBe(false);
  await manager.dispose();
});

it("starts project history when a later head gains a cursor and preserves active project progress", async () => {
  const { manager, list } = fixture();
  list.mockResolvedValueOnce(paged([row(ordinary)], null));
  await manager.refreshList();
  expect(manager.getListSnapshot().canSearchWorkspaceHistory).toBe(false);
  list.mockResolvedValueOnce(paged([row(ordinary)], "new-head"));
  await manager.refreshList();
  expect(manager.getListSnapshot().canSearchWorkspaceHistory).toBe(true);
  list.mockResolvedValueOnce(paged([], "alpha-next"));
  await manager.loadMore(alpha);
  list.mockResolvedValueOnce(paged([row(ordinary)], "later-head"));
  await manager.refreshList();
  list.mockResolvedValueOnce(paged([], null));
  await manager.loadMore(alpha);
  expect(list).toHaveBeenLastCalledWith({
    includeArchived: false,
    workspaceId: alpha,
    cursor: "alpha-next",
  });
  list.mockResolvedValueOnce(paged([], null));
  await manager.loadMore(beta);
  expect(list).toHaveBeenLastCalledWith({
    includeArchived: false,
    workspaceId: beta,
    cursor: "new-head",
  });
  await manager.dispose();
});

it("keeps each Workspace's search, loading and end separate from Recents and other Workspaces", async () => {
  const { manager, list } = fixture();
  list.mockResolvedValueOnce(paged([row(ordinary)], "head"));
  await manager.refreshList();
  const first = Promise.withResolvers<RemoteResult<SessionListValue>>();
  list.mockReturnValueOnce(first.promise);
  const search = manager.loadMore(alpha);
  expect(manager.getListSnapshot()).toMatchObject({
    hasMore: true,
    state: "idle",
    workspaceHistory: { alpha: "loading" },
  });

  // A different Workspace can be requested while this search is outstanding.
  list.mockResolvedValueOnce(paged([row(archived)], "beta-next"));
  const betaSearch = manager.loadMore(beta);
  first.resolve(paged([], "alpha-next"));
  await Promise.all([search, betaSearch]);
  expect(list).toHaveBeenLastCalledWith({
    includeArchived: false,
    workspaceId: "beta",
    cursor: "head",
  });
  expect(manager.getListSnapshot().workspaceHistory).toEqual({ alpha: "continue", beta: "search" });

  list.mockResolvedValueOnce(paged([], null));
  await manager.loadMore(alpha);
  expect(list).toHaveBeenLastCalledWith({
    includeArchived: false,
    workspaceId: "alpha",
    cursor: "alpha-next",
  });
  expect(manager.getListSnapshot()).toMatchObject({
    hasMore: true,
    workspaceHistory: { alpha: "done", beta: "search" },
  });
  expect(new Set(ids(manager))).toEqual(new Set([ordinary, archived]));
  expect(manager.getListSnapshot().workspaceOnlyIds).toEqual([archived]);
  const count = list.mock.calls.length;
  await manager.loadMore(alpha);
  expect(list).toHaveBeenCalledTimes(count);

  list.mockResolvedValueOnce(paged([row(deleted)], null));
  await manager.loadMore(beta);
  expect(list).toHaveBeenLastCalledWith({
    includeArchived: false,
    workspaceId: "beta",
    cursor: "beta-next",
  });
  expect(manager.getListSnapshot().workspaceHistory).toEqual({ alpha: "done", beta: "done" });

  list.mockResolvedValueOnce(paged([row(archived)], null));
  await manager.loadMore();
  expect(list).toHaveBeenLastCalledWith({ includeArchived: false, cursor: "head" });
  expect(manager.getListSnapshot().workspaceOnlyIds).toEqual([deleted]);
  await manager.dispose();
});

it("retries a Workspace at the same page and fences its result when archive scope changes", async () => {
  const { manager, list } = fixture();
  list.mockResolvedValueOnce(paged([row(ordinary)], "active"));
  await manager.refreshList();
  list.mockResolvedValueOnce({
    ok: false,
    error: { code: "test/offline", message: "offline" },
  } as RemoteResult<SessionListValue>);
  await manager.loadMore(alpha);
  expect(manager.getListSnapshot()).toMatchObject({
    state: "idle",
    error: null,
    workspaceHistory: { alpha: "retry" },
  });
  const pending = Promise.withResolvers<RemoteResult<SessionListValue>>();
  list.mockReturnValueOnce(pending.promise);
  const retry = manager.loadMore(alpha);
  expect(list).toHaveBeenLastCalledWith({
    includeArchived: false,
    workspaceId: "alpha",
    cursor: "active",
  });
  list.mockResolvedValueOnce(paged([row(archived)], "inclusive", [archived]));
  await manager.setIncludeArchived(true);
  pending.resolve(paged([row(deleted)], null));
  await retry;
  expect(manager.getListSnapshot().workspaceHistory).toEqual({});
  expect(ids(manager)).not.toContain(deleted);

  list.mockResolvedValueOnce(paged([], null));
  await manager.loadMore(alpha);
  expect(list).toHaveBeenLastCalledWith({
    includeArchived: true,
    workspaceId: "alpha",
    cursor: "inclusive",
  });
  await manager.dispose();
});

it("retries a thrown Workspace page error without losing waiting Recents requests", async () => {
  const { manager, list } = fixture();
  list.mockResolvedValueOnce(paged([row(ordinary)], "head"));
  await manager.refreshList();
  const projectPage = Promise.withResolvers<RemoteResult<SessionListValue>>();
  const refreshedHead = Promise.withResolvers<RemoteResult<SessionListValue>>();
  list.mockReturnValueOnce(projectPage.promise).mockReturnValueOnce(refreshedHead.promise);
  const project = manager.loadMore(alpha);
  const head = manager.refreshList();
  const older = manager.loadMore();
  projectPage.reject(new Error("Invalid response"));
  refreshedHead.resolve(paged([row(ordinary)], "head"));
  list.mockResolvedValueOnce(paged([row(archived)], null));
  await Promise.all([project, head, older]);
  expect(manager.getListSnapshot().workspaceHistory).toEqual({ alpha: "retry" });
  expect(ids(manager)).toContain(archived);
  expect(list).toHaveBeenLastCalledWith({ includeArchived: false, cursor: "head" });
  list.mockResolvedValueOnce(paged([row(deleted)], null));
  await manager.loadMore(alpha);
  expect(list).toHaveBeenLastCalledWith({
    includeArchived: false,
    cursor: "head",
    workspaceId: alpha,
  });
  expect(manager.getListSnapshot().workspaceHistory).toEqual({ alpha: "done" });
  await manager.dispose();
});

it("does not let another browser or an old archive-scope page overwrite the current continuation", async () => {
  const a = fixture(),
    b = fixture();
  a.list.mockResolvedValueOnce(paged([row(ordinary)], "a20"));
  b.list.mockResolvedValueOnce(paged([row(ordinary)], "b20"));
  await Promise.all([a.manager.refreshList(), b.manager.refreshList()]);
  const old = Promise.withResolvers<RemoteResult<SessionListValue>>();
  a.list.mockReturnValueOnce(old.promise);
  const page = a.manager.loadMore();
  a.list.mockResolvedValueOnce(paged([row(archived)], "archive20", [archived]));
  await a.manager.setIncludeArchived(true);
  old.resolve(paged([row(deleted)], null));
  await page;
  expect(ids(a.manager)).not.toContain(deleted);
  expect(a.manager.getListSnapshot().hasMore).toBe(true);
  a.list.mockResolvedValueOnce(paged([row(archived)], null, [archived]));
  await a.manager.loadMore();
  expect(a.list).toHaveBeenLastCalledWith({ includeArchived: true, cursor: "archive20" });
  b.list.mockResolvedValueOnce(paged([row(deleted)], null));
  await b.manager.loadMore();
  expect(b.list).toHaveBeenLastCalledWith({ includeArchived: false, cursor: "b20" });
  await Promise.all([a.manager.dispose(), b.manager.dispose()]);
});

it("keeps the page cursor on errors, replays explicit removals, and resolves direct links without scanning", async () => {
  const { manager, list } = fixture();
  list.mockResolvedValueOnce(paged([row(ordinary)], "20"));
  await manager.refreshList();
  list.mockResolvedValueOnce({
    ok: false,
    error: { code: "test/offline", message: "offline" },
  } as RemoteResult<SessionListValue>);
  await manager.loadMore();
  expect(list).toHaveBeenLastCalledWith({
    includeArchived: false,
    cursor: "20",
  });
  expect(manager.getListSnapshot()).toMatchObject({
    state: "error",
    errorPage: "more",
    hasMore: true,
  });
  expect(ids(manager)).toEqual([ordinary]);
  const gate = Promise.withResolvers<RemoteResult<SessionListValue>>();
  list.mockReturnValueOnce(gate.promise);
  const page = manager.loadMore();
  manager.handleSessionRemoved(ordinary);
  gate.resolve(paged([row(ordinary), row(deleted)], null));
  await page;
  expect(ids(manager)).toEqual([deleted]);
  expect(manager.getListSnapshot().errorPage).toBeNull();
  list.mockResolvedValueOnce(ok([row(archived)]));
  await manager.loadSummary(archived);
  expect(list).toHaveBeenLastCalledWith({ sessionId: archived });
  manager.resolveTarget(archived);
  await manager.dispose();
});

it("restores a retained Session when the Host adds the same identity again", async () => {
  const { manager } = fixture();
  manager.handleSessionAdded(row(ordinary));
  const resident = manager.get(ordinary);
  manager.handleSessionRemoved(ordinary);
  expect(resident.getSnapshot().removed).toBe(true);
  manager.handleSessionAdded(row(ordinary));
  expect(manager.get(ordinary)).toBe(resident);
  expect(resident.getSnapshot().removed).toBe(false);
  await manager.dispose();
});

it("does not infer archives from omission and replays real removals during a scoped refresh", async () => {
  const { manager, list } = fixture();
  list.mockResolvedValueOnce(ok([row(ordinary), row(archived)]));
  await manager.setIncludeArchived(true);
  list.mockResolvedValueOnce(ok([row(ordinary)]));
  await manager.setIncludeArchived(false);
  expect(ids(manager)).toEqual([ordinary]);
  manager.handleSessionAdded(row(archived));
  const gate = Promise.withResolvers<RemoteResult<SessionListValue>>();
  list.mockReturnValueOnce(gate.promise);
  const pull = manager.refreshList();
  manager.handleSessionRemoved(archived);
  gate.resolve(ok([row(ordinary)], [archived]));
  await pull;
  expect(ids(manager)).toEqual([ordinary]);
  await manager.dispose();
});

it("keeps each browser's choice through reconnect and ignores a previous generation's completion", async () => {
  const a = fixture();
  const b = fixture();
  await a.manager.setIncludeArchived(true);
  await b.manager.refreshList();
  const old = Promise.withResolvers<RemoteResult<SessionListValue>>();
  a.list.mockReturnValueOnce(old.promise);
  const oldPull = a.manager.refreshList();
  a.manager.handleConnected();
  b.manager.handleConnected();
  await Promise.all([a.manager.refreshList(), b.manager.refreshList()]);
  expect(a.list).toHaveBeenLastCalledWith({ includeArchived: true });
  expect(b.list).toHaveBeenLastCalledWith({ includeArchived: false });
  old.resolve(ok([row(deleted)]));
  await oldPull;
  expect(ids(a.manager)).toEqual([ordinary]);
  expect(ids(b.manager)).toEqual([ordinary]);
  await Promise.all([a.manager.dispose(), b.manager.dispose()]);
});

it("filters chat-only projections, drops no-op updates, and coalesces live stream updates per animation frame", async () => {
  const { manager } = fixture();
  await manager.refreshList();
  const notifications = vi.fn();
  const unsubscribe = manager.subscribe(notifications);

  const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  // Chat-only projections update the store without notifying list subscribers.
  manager.handleControlFrame({
    type: "projection",
    sessionId: ordinary,
    key: "codexhostToolOutput",
    value: { lines: ["hello"] },
    seq: 1,
  });
  manager.handleControlFrame({
    type: "projection",
    sessionId: ordinary,
    key: "codexhostUsage",
    value: { total: 10 },
    seq: 1,
  });
  await flushMicrotasks();
  expect(notifications).not.toHaveBeenCalled();
  expect(manager.projectionValues(ordinary)?.codexhostToolOutput).toEqual({ lines: ["hello"] });

  // No-op upsert and status updates do not notify list subscribers.
  manager.handleSessionAdded(row(ordinary));
  manager.handleSessionStatus(ordinary, false);
  await flushMicrotasks();
  expect(notifications).not.toHaveBeenCalled();

  // Identical control projection values do not notify a second time.
  manager.handleControlFrame({
    type: "projection",
    sessionId: ordinary,
    key: "title",
    value: "Stable Title",
    seq: 2,
  });
  await flushMicrotasks();
  expect(notifications).toHaveBeenCalledTimes(1);
  manager.handleControlFrame({
    type: "projection",
    sessionId: ordinary,
    key: "title",
    value: "Stable Title",
    seq: 3,
  });
  await flushMicrotasks();
  expect(notifications).toHaveBeenCalledTimes(1);

  // When requestAnimationFrame exists, burst live stream updates coalesce into one flush.
  const frames: FrameRequestCallback[] = [];
  const originalRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  }) as typeof globalThis.requestAnimationFrame;
  try {
    notifications.mockClear();
    manager.handleSessionStatus(ordinary, true);
    manager.handleSessionActivity(ordinary, 999);
    manager.handleControlFrame({
      type: "projection",
      sessionId: ordinary,
      key: "title",
      value: "Next Title",
      seq: 4,
    });
    await flushMicrotasks();
    expect(notifications).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);
    frames[0]!(16);
    expect(notifications).toHaveBeenCalledTimes(1);
    const snapshot = manager.getListSnapshot();
    expect(snapshot.items[0]?.title).toBe("Next Title");
    expect(snapshot.items[0]?.running).toBe(true);
    expect(snapshot.items[0]?.updatedAt).toBe(999);
  } finally {
    globalThis.requestAnimationFrame = originalRaf;
    unsubscribe();
    await manager.dispose();
  }
});

it("notifies on summaryOnly clearance, projection-only removal, subagent status flips, and fences stale null projection reads across same-value frames", async () => {
  const direct = SessionId("direct-only");
  const projectionOnly = SessionId("projection-only");
  const subagent = SessionId("subagent-only");
  const projectionsGate = Promise.withResolvers<RemoteResult<null>>();
  const list = vi.fn<(request: SessionListRequest) => Promise<RemoteResult<SessionListValue>>>(
    async (request) => (request.sessionId === direct ? ok([row(direct)]) : ok([row(ordinary)])),
  );
  const projections = vi.fn(async () => projectionsGate.promise);
  const manager = new SessionManager({
    session: { list, projections },
  } as unknown as SessionRemotes);

  await manager.refreshList();
  const notifications = vi.fn();
  const unsubscribe = manager.subscribe(notifications);
  const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  try {
    // 1. Direct loadSummary followed by identical catalog handleSessionAdded must clear summaryOnlyIds.
    await manager.loadSummary(direct);
    await flushMicrotasks();
    expect(manager.getListSnapshot().summaryOnlyIds).toContain(direct);
    notifications.mockClear();
    manager.handleSessionAdded(row(direct));
    await flushMicrotasks();
    expect(notifications).toHaveBeenCalledTimes(1);
    expect(manager.getListSnapshot().summaryOnlyIds).not.toContain(direct);

    // 2. Removing a session that has only a control projection must invalidate projectionsBySession.
    manager.handleControlFrame({
      type: "projection",
      sessionId: projectionOnly,
      key: "title",
      value: "Ghost",
      seq: 1,
    });
    await flushMicrotasks();
    expect(manager.getListSnapshot().projectionsBySession[projectionOnly]?.values.title).toBe(
      "Ghost",
    );
    notifications.mockClear();
    manager.handleSessionRemoved(projectionOnly);
    await flushMicrotasks();
    expect(notifications).toHaveBeenCalledTimes(1);
    expect(manager.getListSnapshot().projectionsBySession[projectionOnly]).toBeUndefined();
    // Repeated removal of an already-absent id remains a no-op.
    notifications.mockClear();
    manager.handleSessionRemoved(projectionOnly);
    await flushMicrotasks();
    expect(notifications).not.toHaveBeenCalled();

    // 3. A resident subagent absent from summaries still notifies list consumers when running flips.
    const residentChild = manager.get(subagent);
    expect(residentChild.getSnapshot().running).toBe(false);
    notifications.mockClear();
    manager.handleSessionStatus(subagent, true);
    await flushMicrotasks();
    expect(residentChild.getSnapshot().running).toBe(true);
    expect(notifications).toHaveBeenCalledTimes(1);
    notifications.mockClear();
    manager.handleSessionStatus(subagent, false);
    await flushMicrotasks();
    expect(residentChild.getSnapshot().running).toBe(false);
    expect(notifications).toHaveBeenCalledTimes(1);
    notifications.mockClear();
    manager.handleSessionStatus(subagent, false);
    await flushMicrotasks();
    expect(notifications).not.toHaveBeenCalled();

    // 4. Same-value live frame during in-flight refreshProjections prevents stale null from clearing the store.
    manager.handleControlFrame({
      type: "projection",
      sessionId: ordinary,
      key: "title",
      value: "Confirmed",
      seq: 1,
    });
    await flushMicrotasks();
    const refresh = manager.refreshProjections(ordinary);
    manager.handleControlFrame({
      type: "projection",
      sessionId: ordinary,
      key: "title",
      value: "Confirmed",
      seq: 2,
    });
    projectionsGate.resolve({ ok: true, value: null });
    await refresh;
    expect(manager.projectionValues(ordinary)?.title).toBe("Confirmed");

    // 5. Same-seq remoteHistoryError update during in-flight refreshProjections is not clobbered by the late RPC baseline.
    const sameSeqGate = Promise.withResolvers<RemoteResult<unknown>>();
    projections.mockReturnValueOnce(sameSeqGate.promise as Promise<RemoteResult<null>>);
    manager.handleControlFrame({
      type: "projection",
      sessionId: ordinary,
      key: "remoteHistoryError",
      value: { code: "remote/request-failed", message: "HTTP 502" },
      seq: 10,
    });
    const staleRefresh = manager.refreshProjections(ordinary, true);
    manager.handleControlFrame({
      type: "projection",
      sessionId: ordinary,
      key: "remoteHistoryError",
      value: null,
      seq: 10,
    });
    sameSeqGate.resolve({
      ok: true,
      value: {
        asOfSeq: 10,
        values: {
          title: "Confirmed",
          remoteHistoryError: { code: "remote/request-failed", message: "HTTP 502" },
        },
      },
    });
    await staleRefresh;
    expect(manager.projectionValues(ordinary)?.remoteHistoryError).toBeNull();
  } finally {
    unsubscribe();
    await manager.dispose();
  }
});

function makeView(payloadChars: number, toolOutputChars = 0): SessionViewData {
  const entry = {
    type: "event" as const,
    event: {
      type: "user/message",
      seq: 1,
      time: 1,
      data: {
        id: "m1",
        content: [{ type: "text", text: "x".repeat(payloadChars) }],
        source: { kind: "user" },
      },
    },
  };
  const toolOutputs =
    toolOutputChars > 0 ? new Map([["call-1", "o".repeat(toolOutputChars)]]) : undefined;
  return {
    // Share record references with entries just like Session.captureView().
    journal: {
      epoch: "ep-1",
      cursor: 1,
      records: [entry as unknown as NonNullable<SessionViewData["journal"]>["records"][number]],
      hasMore: false,
    },
    ...(toolOutputs === undefined ? {} : { toolOutputs }),
    entries: [entry as unknown as SessionViewData["entries"][number]],
    baseSeq: SessionLogOffset(1),
    hasMore: false,
    projections: Object.freeze({ title: "Cached" }),
    lastSyncedAt: 1,
  };
}

it("evicts oldest RecentSessionViews under byte budget before 8 entries and rejects oversized single views", () => {
  expect(MAX_RECENT_SESSION_VIEWS).toBe(8);
  expect(MAX_RECENT_SESSION_VIEW_BYTES).toBe(24 * 1024 * 1024);

  // Each ~2_000-char payload estimates to ~4 KiB + small structural overhead (< 5 KiB).
  const cache = new RecentSessionViews({ maxEntries: 8, maxBytes: 12_000 });
  const s1 = SessionId("recent-1");
  const s2 = SessionId("recent-2");
  const s3 = SessionId("recent-3");
  const huge = SessionId("recent-huge");

  expect(cache.remember(s1, makeView(2_000))).toEqual([]);
  expect(cache.remember(s2, makeView(2_000))).toEqual([]);
  expect(cache.size).toBe(2);
  expect(cache.totalBytes).toBeGreaterThan(8_000);
  expect(cache.totalBytes).toBeLessThanOrEqual(12_000);

  // Third entry pushes total past 12_000 bytes with only 3 entries (< 8), evicting oldest (s1).
  expect(cache.remember(s3, makeView(2_000))).toEqual([s1]);
  expect(cache.size).toBe(2);
  expect(cache.totalBytes).toBeLessThanOrEqual(12_000);

  // A single view exceeding maxBytes is rejected without disturbing existing cached views.
  expect(cache.remember(huge, makeView(7_000))).toEqual([huge]);
  expect(cache.size).toBe(2);
  expect(cache.take(huge)).toBeUndefined();
  expect(cache.take(s1)).toBeUndefined();
  expect(cache.take(s2)).toBeDefined();
  expect(cache.take(s3)).toBeDefined();
  expect(cache.totalBytes).toBe(0);

  // Tool output strings contribute to view byte estimation and trigger multi-eviction when needed.
  const s4 = SessionId("recent-4");
  const s5 = SessionId("recent-5");
  const s6 = SessionId("recent-6");
  expect(cache.remember(s4, makeView(1_000))).toEqual([]);
  expect(cache.remember(s5, makeView(1_000))).toEqual([]);
  expect(cache.remember(s6, makeView(100, 4_500))).toEqual([s4, s5]);
  expect(cache.size).toBe(1);
  expect(cache.clear()).toEqual([s6]);
  expect(cache.size).toBe(0);
  expect(cache.totalBytes).toBe(0);
});

it("refreshes LRU order on ToolOutputCache hits and evicts oldest entries above the byte budget", async () => {
  expect(MAX_TOOL_OUTPUT_CACHE_BYTES).toBe(8 * 1024 * 1024);

  const remote = vi.fn<SessionRemotes["session"]["toolOutput"]>();
  const ref = (callId: string): WebToolOutputReference => ({
    sessionId: ordinary,
    epoch: "ep-1",
    turn: 1,
    seq: 1,
    callId,
    part: "output",
    version: "v1",
  });

  // Key JSON is ~80 chars (~160 bytes + 64 overhead); a 200-char payload adds 400 bytes (~624 B each).
  const cache = new ToolOutputCache(remote, undefined, { maxBytes: 1_400 });
  remote
    .mockResolvedValueOnce({ ok: true, value: { text: "a".repeat(200) } })
    .mockResolvedValueOnce({ ok: true, value: { text: "b".repeat(200) } })
    .mockResolvedValueOnce({ ok: true, value: { text: "c".repeat(200) } })
    .mockResolvedValueOnce({ ok: true, value: { text: "b-reloaded" } })
    .mockResolvedValueOnce({ ok: true, value: { text: "z".repeat(1_000) } });

  expect(await cache.read(ref("call-a"))).toBe("a".repeat(200));
  expect(await cache.read(ref("call-b"))).toBe("b".repeat(200));
  expect(cache.values.size).toBe(2);

  // Hit on call-a refreshes its recency so call-b becomes oldest.
  expect(await cache.read(ref("call-a"))).toBe("a".repeat(200));
  expect(remote).toHaveBeenCalledTimes(2);

  // Loading call-c exceeds 1_400 bytes and evicts call-b while keeping call-a and call-c.
  expect(await cache.read(ref("call-c"))).toBe("c".repeat(200));
  expect(cache.values.size).toBe(2);
  expect(cache.estimatedBytes).toBeLessThanOrEqual(1_400);

  // call-a stays cached (no new remote read), while call-b must be re-fetched.
  expect(await cache.read(ref("call-a"))).toBe("a".repeat(200));
  expect(remote).toHaveBeenCalledTimes(3);
  expect(await cache.read(ref("call-b"))).toBe("b-reloaded");
  expect(remote).toHaveBeenCalledTimes(4);

  // Oversized single tool output resolves for immediate display without evicting existing entries.
  const beforeSize = cache.values.size;
  expect(await cache.read(ref("call-huge"))).toBe("z".repeat(1_000));
  expect(cache.values.size).toBe(beforeSize);
  expect(cache.estimatedBytes).toBeLessThanOrEqual(1_400);
});

it("tracks live Session estimatedBytes incrementally across events, tool outputs, and projections", async () => {
  const toolOutput = vi
    .fn<SessionRemotes["session"]["toolOutput"]>()
    .mockResolvedValue({ ok: true, value: { text: "t".repeat(1_000) } });
  const projections = new ProjectionValueStore();
  const session = new Session(ordinary, { session: { toolOutput } } as unknown as SessionRemotes, {
    projections,
  });
  try {
    const baseline = session.estimatedBytes();
    const view = makeView(1_500);
    session.eventSource.replace(view.entries, false);
    const afterEvents = session.estimatedBytes();
    expect(afterEvents - baseline).toBeGreaterThanOrEqual(3_000);

    await session.readToolOutput({
      sessionId: ordinary,
      epoch: "ep-1",
      turn: 1,
      seq: 1,
      callId: "call-1",
      part: "output",
      version: "v1",
    });
    const afterTool = session.estimatedBytes();
    expect(afterTool - afterEvents).toBeGreaterThanOrEqual(2_000);

    projections.apply("title", "p".repeat(500), 1 as never);
    expect(session.estimatedBytes() - afterTool).toBeGreaterThanOrEqual(1_000);
  } finally {
    await session.dispose();
  }
});

const makeStream = <Frame>(open: (signal: AbortSignal) => AsyncIterable<Frame>) => {
  const controller = new AbortController();
  return {
    async *[Symbol.asyncIterator]() {
      for await (const value of open(controller.signal)) {
        yield { value, generation: 1, accept: () => {} };
      }
    },
    dispose: vi.fn(async () => {
      controller.abort();
    }),
  };
};

it("refreshes a cached writer conflict only when the conversation is opened in a view", async () => {
  const ctx = new Context();
  const id = SessionId("native-thread");
  const message = "thread native-thread already has an active writer. 请先在另一端关闭此会话。";
  let writerError: string | null = message;
  const projections = vi.fn(async () => ({
    ok: true as const,
    value: {
      asOfSeq: writerError === null ? 1 : 0,
      values: { nativeInteractionError: writerError },
    },
  }));
  const sessions = new ClientSessions(
    ctx,
    {
      $stream: ({ open }: { open: (signal: AbortSignal) => AsyncIterable<unknown> }) =>
        makeStream(open),
      session: {
        projections,
        follow: async function* (_request: unknown, signal: AbortSignal) {
          yield {
            type: "snapshot",
            epoch: "ep-1",
            cursor: -1,
            records: [],
            hasMore: false,
            assistantStream: { revision: 0, blocks: [] },
          };
          await new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      },
    } as unknown as SessionRemotes,
    { tailCache: null },
  );
  try {
    sessions.handleSessionAdded(row(id));
    const cached = sessions.retain(id, { source: "backgroundWarm" });
    await cached.ready;
    const opened = cached.binding.session.getSnapshot();
    expect(opened.openState, opened.openError?.message).toBe("open");
    await sessions.refreshProjections(id);
    writerError = null;

    const warm = sessions.retain(id, { source: "backgroundWarm" });
    await warm.ready;
    warm.release();
    expect(projections).toHaveBeenCalledTimes(1);
    const reopened = sessions.retain(id, { source: "mainView" });
    await reopened.ready;
    expect(reopened.binding).toBe(cached.binding);
    await vi.waitFor(() => {
      expect(
        sessions.list.getSnapshot().byId[id]?.projectionValues?.nativeInteractionError,
      ).toBeNull();
    });
    expect(projections).toHaveBeenCalledTimes(2);
    reopened.release();
    cached.release();
  } finally {
    await ctx.fiber.dispose();
  }
});

it("publishes buffered and fetched summaries before requestAnimationFrame fires on loadSummary and syncSummary", async () => {
  const buffered = SessionId("buffered-canonical");
  const fetched = SessionId("fetched-direct");
  const unknown = SessionId("unknown-session");
  const frames: FrameRequestCallback[] = [];
  const originalRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  }) as typeof globalThis.requestAnimationFrame;

  const list = vi.fn<(request: SessionListRequest) => Promise<RemoteResult<SessionListValue>>>(
    async (request) => (request.sessionId === fetched ? ok([row(fetched)]) : ok([])),
  );
  const ctx = new Context();
  const sessions = new ClientSessions(ctx, { session: { list } } as unknown as SessionRemotes);

  try {
    // 1. Live api-session/added stays rAF-coalesced, yet loadSummary publishes it before rAF.
    sessions.handleSessionAdded(row(buffered));
    expect(sessions.list.getSnapshot().byId[buffered]).toBeUndefined();
    expect(frames).toHaveLength(1);

    await sessions.loadSummary(buffered);
    expect(list).not.toHaveBeenCalled();
    expect(sessions.list.getSnapshot().byId[buffered]?.id).toBe(buffered);

    // 2. Direct RPC loadSummary also publishes the fetched row before rAF fires.
    await sessions.loadSummary(fetched);
    expect(list).toHaveBeenCalledWith({ sessionId: fetched });
    expect(sessions.list.getSnapshot().byId[fetched]?.id).toBe(fetched);

    // 3. syncSummary flushes only when the requested id is already buffered.
    const nextBuffered = SessionId("buffered-sync-only");
    sessions.handleSessionAdded(row(nextBuffered));
    expect(sessions.list.getSnapshot().byId[nextBuffered]).toBeUndefined();
    expect(sessions.syncSummary?.(unknown)).toBe(false);
    expect(sessions.list.getSnapshot().byId[nextBuffered]).toBeUndefined();
    expect(sessions.syncSummary?.(nextBuffered)).toBe(true);
    expect(sessions.list.getSnapshot().byId[nextBuffered]?.id).toBe(nextBuffered);
  } finally {
    globalThis.requestAnimationFrame = originalRaf;
    await ctx.fiber.dispose();
  }
});

it("clones toolOutputs in captureView, clears cachedJournal after successful open while keeping it on failure, and avoids caching depth-truncated frozen sub-objects", async () => {
  // 1. Depth-truncated frozen sub-object must not pollute immutableObjectBytes cache.
  const deepPayload = Object.freeze({ text: "z".repeat(1_000) });
  let wrapped: Record<string, unknown> = { leaf: deepPayload };
  for (let i = 0; i < 12; i += 1) {
    wrapped = { next: wrapped };
  }
  // Visit deepPayload past MAX_WALK_DEPTH first.
  estimateUnknownBytes(wrapped);
  // Direct top-level estimate must still report full string bytes (~2000+), not truncated 64 bytes.
  expect(estimateUnknownBytes(deepPayload)).toBeGreaterThanOrEqual(2_000);

  // 2. captureView clones toolOutputs so subsequent live reads do not mutate captured snapshots.
  const toolOutput = vi
    .fn<SessionRemotes["session"]["toolOutput"]>()
    .mockResolvedValueOnce({ ok: true, value: { text: "first" } })
    .mockResolvedValueOnce({ ok: true, value: { text: "second" } });
  const view = makeView(200);
  const session = new Session(
    ordinary,
    {
      $stream: ({ open }: { open: (signal: AbortSignal) => AsyncIterable<unknown> }) =>
        makeStream(open),
      session: {
        toolOutput,
        follow: async function* () {
          throw new RemoteError("test/offline", "offline", {});
        },
      },
    } as unknown as SessionRemotes,
    { cachedView: view },
  );
  try {
    await session.readToolOutput({
      sessionId: ordinary,
      epoch: "ep-1",
      turn: 1,
      seq: 1,
      callId: "call-1",
      part: "output",
      version: "v1",
    });
    const captured = session.captureView();
    expect(captured?.toolOutputs?.size).toBe(1);

    await session.readToolOutput({
      sessionId: ordinary,
      epoch: "ep-1",
      turn: 1,
      seq: 2,
      callId: "call-2",
      part: "output",
      version: "v1",
    });
    expect(captured?.toolOutputs?.size).toBe(1);

    // 3. Failed open preserves cachedJournal for retry; successful open releases cachedJournal.
    await session.open();
    expect(session.getSnapshot().openState).toBe("error");
    expect(session.captureView()?.journal).toBeDefined();
  } finally {
    await session.dispose();
  }

  let releaseStream!: () => void;
  const keepOpen = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });
  const okSession = new Session(
    ordinary,
    {
      $stream: ({ open }: { open: (signal: AbortSignal) => AsyncIterable<unknown> }) =>
        makeStream(open),
      session: {
        follow: async function* (_req: unknown, signal: AbortSignal) {
          yield {
            type: "snapshot",
            epoch: "ep-1",
            cursor: 1,
            resumedAfter: 1,
            records: [],
            hasMore: false,
            assistantStream: { revision: 0, blocks: [] },
          };
          await Promise.race([
            keepOpen,
            new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            }),
          ]);
        },
      },
    } as unknown as SessionRemotes,
    { cachedView: view },
  );
  try {
    await okSession.open();
    expect(okSession.getSnapshot().openState).toBe("open");
    // cachedJournal is cleared after open succeeds (events stream now owns live capture).
    expect((okSession as unknown as { cachedJournal: unknown }).cachedJournal).toBeUndefined();
  } finally {
    releaseStream();
    await okSession.dispose();
  }
});

it("paginates unloaded descendants via loadMoreChildren, skips head-overlapping slices, and tracks loading/retry/done", async () => {
  const parent = SessionId("parent-big");
  const children = Array.from({ length: 60 }, (_, i) => SessionId(`child-${i}`));
  // Head page only delivered parent + first 30 children.
  const headItems = [row(parent), ...children.slice(0, 30).map((id) => row(id))];
  let failNextChildrenCall = false;
  const requestedCursors: Array<string | undefined> = [];

  const list = vi.fn<(request: SessionListRequest) => Promise<RemoteResult<SessionListValue>>>(
    async (request) => {
      if (request.parentSessionId === parent) {
        requestedCursors.push(request.cursor);
        if (failNextChildrenCall) {
          failNextChildrenCall = false;
          return {
            ok: false,
            error: {
              kind: "remote",
              code: "remote/read-failed",
              message: "temporary failure",
              details: {},
            },
          } as unknown as RemoteResult<SessionListValue>;
        }
        const offset = request.cursor ? Number(request.cursor) : 0;
        const limit = request.limit ?? 25;
        const slice = children.slice(offset, offset + limit).map((id) => row(id));
        const nextOffset = offset + slice.length;
        return {
          ok: true,
          value: {
            items: [row(parent), ...slice],
            nextCursor: nextOffset < children.length ? String(nextOffset) : null,
          },
        };
      }
      return {
        ok: true,
        value: { items: headItems, nextCursor: "global-page-2" },
      };
    },
  );
  const manager = new SessionManager({
    session: { list },
  } as unknown as SessionRemotes);

  try {
    await manager.refreshList();
    expect(manager.getListSnapshot().items).toHaveLength(31);

    // First loadMoreChildren skips offset 0..25 (already in head) and advances to 25..50 to fetch 20 brand-new children.
    await manager.loadMoreChildren(parent, 25);
    expect(requestedCursors).toEqual([undefined, "25"]);
    expect(manager.getListSnapshot().items).toHaveLength(51);
    expect(manager.getListSnapshot().parentChildrenHistory[parent]).toBe("idle");

    // Transient failure surfaces retry state without losing cursor progress.
    failNextChildrenCall = true;
    await manager.loadMoreChildren(parent, 25);
    expect(manager.getListSnapshot().parentChildrenHistory[parent]).toBe("retry");

    // Retrying resumes from cursor "50" and marks parent "done" when exhausted.
    await manager.loadMoreChildren(parent, 25);
    expect(requestedCursors).toEqual([undefined, "25", "50", "50"]);
    expect(manager.getListSnapshot().items).toHaveLength(61);
    expect(manager.getListSnapshot().parentChildrenHistory[parent]).toBe("done");

    // Subsequent call after "done" is a no-op.
    const callsBeforeNoop = list.mock.calls.length;
    await manager.loadMoreChildren(parent, 25);
    expect(list.mock.calls.length).toBe(callsBeforeNoop);
  } finally {
    await manager.dispose();
  }
});

it.each(["head refresh", "archive scope change", "reconnect"] as const)(
  "restarts child pagination after %s and ignores the old last page",
  async (reset) => {
    const { manager, list } = fixture();
    const oldLastPage = Promise.withResolvers<RemoteResult<SessionListValue>>();
    const previousChild = SessionId("previous-child");
    const recoveredChild = SessionId("recovered-child");
    try {
      await manager.refreshList();
      list.mockResolvedValueOnce(paged([row(ordinary), row(previousChild)], "child-cursor"));
      await manager.loadMoreChildren(ordinary);
      list.mockReturnValueOnce(oldLastPage.promise);
      const pending = manager.loadMoreChildren(ordinary);
      expect(list).toHaveBeenLastCalledWith({
        parentSessionId: ordinary,
        cursor: "child-cursor",
        includeArchived: false,
        limit: 25,
      });

      const includeArchived = reset === "archive scope change";
      if (includeArchived) await manager.setIncludeArchived(true);
      else {
        if (reset === "reconnect") manager.handleConnected();
        await manager.refreshList();
      }
      expect(manager.getListSnapshot().parentChildrenHistory[ordinary]).toBeUndefined();

      list.mockResolvedValueOnce(paged([row(ordinary), row(recoveredChild)], null));
      await manager.loadMoreChildren(ordinary);
      expect(list).toHaveBeenLastCalledWith({
        parentSessionId: ordinary,
        includeArchived,
        limit: 25,
      });
      oldLastPage.resolve(paged([row(ordinary), row(deleted)], null));
      await pending;
      expect(ids(manager)).toEqual(expect.arrayContaining([ordinary, recoveredChild]));
      expect(ids(manager)).not.toContain(deleted);
      expect(ids(manager).filter((id) => id === ordinary)).toHaveLength(1);
      expect(manager.getListSnapshot().parentChildrenHistory[ordinary]).toBe("done");
    } finally {
      oldLastPage.resolve(paged([], null));
      await manager.dispose();
    }
  },
);

it("skips redundant session/list reloads on reconnect when catalogRev is unchanged and falls back when stateVector is absent", async () => {
  const active = SessionId("active-sv");
  const list = vi.fn().mockResolvedValue(paged([row(active)]));
  const manager = new SessionManager({ session: { list } } as unknown as SessionRemotes);
  const baseVector = {
    catalogRev: 5,
    workspaceRev: 1,
    settingsRev: 1,
    modelsRev: 1,
    extensionsRev: 1,
    groupsRev: 1,
    permissionsRev: 1,
  };
  try {
    // Initial connect loads the session catalog once.
    manager.handleConnected({ stateVector: baseVector });
    await vi.waitFor(() => expect(manager.getListSnapshot().phase).toBe("ready"));
    expect(list).toHaveBeenCalledTimes(1);
    expect(ids(manager)).toEqual([active]);

    // Reconnect with identical catalogRev: 0 redundant session/list RPCs and preserved catalog.
    manager.handleConnected({
      stateVector: { ...baseVector },
      changedSubsystems: new Set(),
    });
    await Promise.resolve();
    expect(list).toHaveBeenCalledTimes(1);
    expect(ids(manager)).toEqual([active]);

    // Reconnect with bumped catalogRev: refreshes session/list.
    manager.handleConnected({
      stateVector: { ...baseVector, catalogRev: 6 },
      changedSubsystems: new Set(["catalogRev"]),
    });
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));

    // Reconnect against an older server without stateVector: falls back to legacy reload.
    manager.handleConnected();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
  } finally {
    await manager.dispose();
  }
});

it("preserves sidebar identity and tree display projections as cached across reconnects and lets newer frames overwrite them", async () => {
  const sessionId = SessionId("sidebar-reconnect");
  const list = vi.fn().mockResolvedValue(paged([row(sessionId)]));
  const manager = new SessionManager({ session: { list } } as unknown as SessionRemotes);
  const baseVector = {
    catalogRev: 10,
    workspaceRev: 1,
    settingsRev: 1,
    modelsRev: 1,
    extensionsRev: 1,
    groupsRev: 1,
    permissionsRev: 1,
  };
  try {
    manager.handleConnected({ stateVector: baseVector });
    await vi.waitFor(() => expect(manager.getListSnapshot().phase).toBe("ready"));

    // Seed sequenced sidebar identity, role, remote host, tree, and behavioral projections.
    manager.handleControlFrame({
      type: "baseline",
      value: {
        projections: {
          [sessionId]: {
            asOfSeq: 12,
            values: {
              title: "Original Title",
              harnessIdentity: { id: "antigravity", name: "Antigravity" },
              roleSnapshot: { slug: "designer", name: "Designer" },
              draftRoleSlug: "architect",
              remoteHost: { hostId: "peer-1", label: "Work Mac" },
              threadTreeParent: { parentSessionId: "parent-1" },
              threadTreeDescendantCount: 3,
              threadReference: { kind: "handoff", sourceSessionId: "src-1" },
              sessionListMetadata: { blank: false, lastPromptAt: 1000 },
              permissions: { pending: [{ id: "perm-1" }] },
            },
          },
        },
      },
    } as Parameters<SessionManager["handleControlFrame"]>[0]);

    // Hold the reconnect session/list response so we can inspect state mid-reconnect.
    const nextList = Promise.withResolvers<ReturnType<typeof paged>>();
    list.mockReturnValueOnce(nextList.promise);

    manager.handleConnected({
      stateVector: { ...baseVector, catalogRev: 11 },
      changedSubsystems: new Set(["catalogRev"]),
    });

    // Display projections stay populated (demoted to cached, never deleted) while behavioral keys clear.
    const duringReconnect = manager.projectionValues(sessionId) as Record<string, unknown>;
    expect(duringReconnect.title).toBe("Original Title");
    expect(duringReconnect.harnessIdentity).toEqual({ id: "antigravity", name: "Antigravity" });
    expect(duringReconnect.roleSnapshot).toEqual({ slug: "designer", name: "Designer" });
    expect(duringReconnect.draftRoleSlug).toBe("architect");
    expect(duringReconnect.remoteHost).toEqual({ hostId: "peer-1", label: "Work Mac" });
    expect(duringReconnect.threadTreeParent).toEqual({ parentSessionId: "parent-1" });
    expect(duringReconnect.threadTreeDescendantCount).toBe(3);
    expect(duringReconnect.threadReference).toEqual({
      kind: "handoff",
      sourceSessionId: "src-1",
    });
    expect(duringReconnect.sessionListMetadata).toEqual({ blank: false, lastPromptAt: 1000 });
    expect(duringReconnect.permissions).toBeUndefined();

    // Demoted cached rows yield seamlessly even to a fresh frame with a lower seq (seq 1 < old seq 12).
    manager.handleControlFrame({
      type: "projection",
      sessionId,
      key: "harnessIdentity",
      value: { id: "claude-code", name: "Claude Code" },
      seq: 1,
    } as Parameters<SessionManager["handleControlFrame"]>[0]);
    manager.handleControlFrame({
      type: "projection",
      sessionId,
      key: "roleSnapshot",
      value: { slug: "reviewer", name: "Reviewer" },
      seq: 1,
    } as Parameters<SessionManager["handleControlFrame"]>[0]);
    manager.handleControlFrame({
      type: "projection",
      sessionId,
      key: "remoteHost",
      value: { hostId: "peer-2", label: "Studio" },
      seq: 1,
    } as Parameters<SessionManager["handleControlFrame"]>[0]);

    const afterFreshFrame = manager.projectionValues(sessionId) as Record<string, unknown>;
    expect(afterFreshFrame.harnessIdentity).toEqual({ id: "claude-code", name: "Claude Code" });
    expect(afterFreshFrame.roleSnapshot).toEqual({ slug: "reviewer", name: "Reviewer" });
    expect(afterFreshFrame.remoteHost).toEqual({ hostId: "peer-2", label: "Studio" });

    nextList.resolve(paged([row(sessionId)]));
    await vi.waitFor(() => expect(manager.getListSnapshot().state).toBe("idle"));
  } finally {
    await manager.dispose();
  }
});

it("merges turn times across cached lists, sequenced history and reconnect without lifting running rows", async () => {
  const { manager, list } = fixture();
  const started = Date.parse("2026-12-31T17:44:56Z");
  const ended = Date.parse("2026-12-31T18:03:36Z");
  const initial = { blank: false, lastPromptAt: started, lastStartedAt: started };
  const cached = (updatedAt: number, times: { lastCompletedAt?: number }) => ({
    ...row(ordinary),
    updatedAt,
    projections: {
      kind: "cached" as const,
      asOfSeq: 0,
      values: { sessionListMetadata: { ...initial, ...times } },
    },
  });
  const current = () => manager.getListSnapshot().items[0]!;
  const metadata = () => current().projectionValues?.sessionListMetadata;
  list.mockResolvedValue(ok([cached(started, {})]));
  try {
    await manager.refreshList();
    manager.handleSessionAdded({ ...cached(started + 1000, {}), running: true });
    expect(current().updatedAt).toBe(started);
    manager.handleControlFrame({
      type: "baseline",
      value: {
        projections: {
          [ordinary]: {
            asOfSeq: 5,
            values: { sessionListMetadata: { ...initial, projectPath: "/project" } },
          },
        },
      },
    } as Parameters<SessionManager["handleControlFrame"]>[0]);
    manager.handleSessionAdded(cached(ended, { lastCompletedAt: ended }));
    expect(current().updatedAt).toBe(ended);
    expect(metadata()).toMatchObject({ lastCompletedAt: ended, projectPath: "/project" });
    const next = ended + 3000;
    manager.handleControlFrame({
      type: "projection",
      sessionId: ordinary,
      key: "sessionListMetadata",
      value: { ...initial, lastStartedAt: next },
      seq: 6,
    });
    expect(current().updatedAt).toBe(next);
    expect(metadata()).toMatchObject({ lastStartedAt: next, lastCompletedAt: ended });
    manager.handleConnected();
    await manager.refreshList();
    expect(current().updatedAt).toBe(next);
    expect(metadata()).toMatchObject({ lastStartedAt: next, lastCompletedAt: ended });
  } finally {
    await manager.dispose();
  }
});

it("advances updatedAt monotonically on handleSessionAdded even after sequenced sessionListMetadata is seeded", async () => {
  const sessionId = SessionId("previously-opened");
  const list = vi.fn(async () => ok([{ ...row(sessionId), updatedAt: 1000 }]));
  const manager = new SessionManager({ session: { list } } as unknown as SessionRemotes);

  await manager.refreshList();
  // Opening the session seeds a sequenced sessionListMetadata projection, so later
  // cached list blocks from api-session/added cannot overwrite it.
  manager.handleControlFrame({
    type: "baseline",
    value: {
      projections: {
        [sessionId]: {
          asOfSeq: 5,
          values: {
            sessionListMetadata: { blank: false, lastPromptAt: 1000 },
          },
        },
      },
    },
  } as Parameters<SessionManager["handleControlFrame"]>[0]);

  const notifications = vi.fn();
  const unsubscribe = manager.subscribe(notifications);
  const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  try {
    // Newer background catalog update must advance updatedAt and notify subscribers.
    manager.handleSessionAdded({
      ...row(sessionId),
      updatedAt: 2500,
      projections: {
        kind: "cached",
        asOfSeq: 0,
        values: {
          sessionListMetadata: { blank: false, lastPromptAt: 2500 },
        },
      },
    });
    await flushMicrotasks();
    expect(notifications).toHaveBeenCalledTimes(1);
    expect(manager.getListSnapshot().items[0]?.updatedAt).toBe(2500);

    // Older out-of-order upsert must not regress updatedAt or fire redundant notifications.
    notifications.mockClear();
    manager.handleSessionAdded({ ...row(sessionId), updatedAt: 1500 });
    await flushMicrotasks();
    expect(notifications).not.toHaveBeenCalled();
    expect(manager.getListSnapshot().items[0]?.updatedAt).toBe(2500);
  } finally {
    unsubscribe();
    await manager.dispose();
  }
});

it("invalidates list snapshot cache and projectionLoads when trimDetachedViews discards follow keys", async () => {
  const sessionId = SessionId("detached-follow");
  const list = vi.fn(async () => ok([row(sessionId)]));
  const projections = vi.fn(async () => ({
    ok: true as const,
    value: {
      asOfSeq: 1,
      values: {
        title: "Keep Title",
        codexhostToolOutput: { lines: ["drop me"] },
      },
    },
  }));
  const manager = new SessionManager({
    session: { list, projections },
  } as unknown as SessionRemotes);

  const notifications = vi.fn();
  const unsubscribe = manager.subscribe(notifications);
  const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  try {
    await manager.refreshList();
    await manager.refreshProjections(sessionId);
    await flushMicrotasks();
    expect(projections).toHaveBeenCalledTimes(1);

    // Seed a cached view by dropping a resident session that has a synced view.
    const resident = manager.get(sessionId);
    vi.spyOn(resident, "captureView").mockReturnValueOnce(makeView(16));
    await manager.drop(sessionId, resident);

    const beforeValues = manager.getListSnapshot().projectionsBySession[sessionId]?.values;
    expect(beforeValues?.title).toBe("Keep Title");
    expect(beforeValues?.codexhostToolOutput).toEqual({ lines: ["drop me"] });

    // Non-force refresh skips RPC while projectionLoads is ready.
    await manager.refreshProjections(sessionId);
    expect(projections).toHaveBeenCalledTimes(1);

    notifications.mockClear();
    expect(manager.trimDetachedViews()).toBe(1);
    await flushMicrotasks();

    expect(notifications).toHaveBeenCalledTimes(1);
    const afterSnapshot = manager.getListSnapshot().projectionsBySession[sessionId];
    expect(afterSnapshot?.values).not.toBe(beforeValues);
    expect(afterSnapshot?.values.title).toBe("Keep Title");
    expect(afterSnapshot?.values.codexhostToolOutput).toBeUndefined();
    expect(afterSnapshot?.state).toBe("idle");

    // Non-force refresh re-fetches now that projectionLoads was cleared.
    await manager.refreshProjections(sessionId);
    expect(projections).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
    await manager.dispose();
  }
});

describe("initial session/list transient retry and foreground/online recovery", () => {
  const httpFailure = (status: number): RemoteResult<SessionListValue> =>
    carrierFailure(
      "session/list",
      new Error(`transport failure for /api/session/list: HTTP ${status}`),
    );
  const networkFailure = (message = "Failed to fetch"): RemoteResult<SessionListValue> =>
    carrierFailure("session/list", new TypeError(message));

  let windowTarget: EventTarget;
  let documentTarget: EventTarget;
  let visibilityState: DocumentVisibilityState;
  const setVisibility = (next: DocumentVisibilityState): void => {
    visibilityState = next;
    documentTarget.dispatchEvent(new Event("visibilitychange"));
  };
  const emitOnline = (): void => {
    windowTarget.dispatchEvent(new Event("online"));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    windowTarget = new EventTarget();
    documentTarget = new EventTarget();
    visibilityState = "visible";
    Object.defineProperty(documentTarget, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });
    vi.stubGlobal("window", windowTarget);
    vi.stubGlobal("document", documentTarget);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("retries initial 503 with exponential backoff (1s -> 2s -> 4s) and recovers seamlessly", async () => {
    const { manager, list } = fixture();
    list
      .mockResolvedValueOnce(httpFailure(503))
      .mockResolvedValueOnce(httpFailure(503))
      .mockResolvedValueOnce(ok([row(ordinary)]));

    await manager.refreshList();
    expect(list).toHaveBeenCalledTimes(1);
    expect(manager.getListSnapshot()).toMatchObject({ phase: "pending", state: "error" });

    await vi.advanceTimersByTimeAsync(999);
    expect(list).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(2);
    expect(manager.getListSnapshot()).toMatchObject({ phase: "pending", state: "error" });

    await vi.advanceTimersByTimeAsync(1_999);
    expect(list).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(3);
    expect(manager.getListSnapshot()).toMatchObject({
      phase: "ready",
      state: "idle",
      error: null,
    });
    expect(ids(manager)).toEqual([ordinary]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(list).toHaveBeenCalledTimes(3);
    await manager.dispose();
  });

  it("stops after 3 automatic retries without infinite polling", async () => {
    const { manager, list } = fixture();
    list.mockResolvedValue(httpFailure(503));

    await manager.refreshList();
    expect(list).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(list).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(list).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(4_000);
    expect(list).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(list).toHaveBeenCalledTimes(4);
    expect(manager.getListSnapshot()).toMatchObject({ phase: "pending", state: "error" });
    await manager.dispose();
  });

  it("does not auto-retry 401/403 or non-transient errors, nor on visibilitychange/online", async () => {
    for (const failure of [
      httpFailure(401),
      httpFailure(403),
      httpFailure(400),
      {
        ok: false as const,
        error: new RemoteError("gateway/arguments-invalid", "bad args", {
          endpoint: "session/list",
        }),
      },
    ]) {
      const { manager, list } = fixture();
      list.mockResolvedValue(failure);

      await manager.refreshList();
      expect(list).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(30_000);
      setVisibility("hidden");
      setVisibility("visible");
      emitOnline();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(list).toHaveBeenCalledTimes(1);
      await manager.dispose();
    }
  });

  it("recovers once on visibilitychange (visible) or online after retries are exhausted, with throttle", async () => {
    const { manager, list } = fixture();
    list
      .mockResolvedValueOnce(httpFailure(503))
      .mockResolvedValueOnce(httpFailure(503))
      .mockResolvedValueOnce(httpFailure(503))
      .mockResolvedValueOnce(httpFailure(503))
      .mockResolvedValueOnce(networkFailure("Load failed"))
      .mockResolvedValueOnce(ok([row(ordinary)]));

    await manager.refreshList();
    await vi.advanceTimersByTimeAsync(1_000 + 2_000 + 4_000);
    expect(list).toHaveBeenCalledTimes(4);

    setVisibility("hidden");
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(5);

    // Immediate online event inside throttle window is coalesced.
    emitOnline();
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(5);

    // Single recovery failure does not start another automatic retry burst.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(list).toHaveBeenCalledTimes(5);

    // After throttle window, online triggers one pull and recovers.
    emitOnline();
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(6);
    expect(manager.getListSnapshot()).toMatchObject({
      phase: "ready",
      state: "idle",
      error: null,
    });
    await manager.dispose();
  });

  it("cancels pending retry timers on manual refreshList or handleConnected", async () => {
    const { manager, list } = fixture();
    list.mockResolvedValueOnce(httpFailure(503)).mockResolvedValueOnce(ok([row(ordinary)]));

    await manager.refreshList();
    expect(list).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(500);
    await manager.refreshList();
    expect(list).toHaveBeenCalledTimes(2);
    expect(manager.getListSnapshot().phase).toBe("ready");

    await vi.advanceTimersByTimeAsync(5_000);
    expect(list).toHaveBeenCalledTimes(2);
    await manager.dispose();

    const second = fixture();
    second.list.mockResolvedValueOnce(httpFailure(503)).mockResolvedValueOnce(ok([row(ordinary)]));
    await second.manager.refreshList();
    expect(second.list).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(500);
    second.manager.handleConnected();
    await vi.advanceTimersByTimeAsync(0);
    expect(second.list).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(second.list).toHaveBeenCalledTimes(2);
    await second.manager.dispose();
  });

  it("does not auto-retry or foreground-poll once list has already reached ready phase", async () => {
    const { manager, list } = fixture();
    list.mockResolvedValueOnce(ok([row(ordinary)])).mockResolvedValue(httpFailure(503));

    await manager.refreshList();
    expect(manager.getListSnapshot().phase).toBe("ready");

    await manager.refreshList();
    expect(list).toHaveBeenCalledTimes(2);
    expect(manager.getListSnapshot()).toMatchObject({ phase: "ready", state: "error" });

    await vi.advanceTimersByTimeAsync(30_000);
    setVisibility("hidden");
    setVisibility("visible");
    emitOnline();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(list).toHaveBeenCalledTimes(2);
    await manager.dispose();
  });

  it("clears pending timers and event listeners on dispose", async () => {
    const { manager, list } = fixture();
    list.mockResolvedValue(httpFailure(503));

    await manager.refreshList();
    expect(list).toHaveBeenCalledTimes(1);

    await manager.dispose();
    await vi.advanceTimersByTimeAsync(30_000);
    setVisibility("hidden");
    setVisibility("visible");
    emitOnline();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(list).toHaveBeenCalledTimes(1);
  });
});
