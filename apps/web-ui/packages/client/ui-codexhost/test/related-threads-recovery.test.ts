import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RelatedThreadFollowFrame,
  RelatedThreadListResponse,
  RelatedThreadReadResponse,
  RelatedThreadTarget,
} from "@codexhost/shared-contracts";
import {
  probeHiddenRelatedThread,
  RelatedThreadsApiError,
} from "../src/client/related-threads/related-threads-api.ts";
import {
  RelatedThreadsStore,
  type RelatedThreadsTransport,
} from "../src/client/related-threads/related-threads-store.ts";

const target: RelatedThreadTarget = {
  hostId: "local",
  parentId: "p",
  childId: "c",
  kind: "sidechat",
};
const read: RelatedThreadReadResponse = {
  ...target,
  epoch: "e1",
  summary: {
    ...target,
    harnessId: "codex",
    harnessName: "Codex",
    title: "side",
    status: "running",
    updatedAt: 1,
  },
  turns: [],
  nextCursor: null,
  hasOlder: false,
  liveSupported: true,
  bodyUnavailableReason: "unknown-inherited-boundary",
};
const response = () => Response.json({ result: { ok: true, value: read } });

class Mux extends EventTarget {
  static readonly OPEN = 1;
  static readonly sockets: Mux[] = [];
  readyState = 1;
  streamId = "";
  constructor() {
    super();
    Mux.sockets.push(this);
  }
  send(json: string) {
    this.streamId = (JSON.parse(json) as { streamId: string }).streamId;
  }
  open() {
    this.dispatchEvent(new Event("open"));
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
  message(
    msg:
      | { type: "end" }
      | { type: "error"; error: { code: string; message: string } }
      | { type: "item"; value: RelatedThreadFollowFrame },
  ) {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({ streamId: this.streamId, ...msg }) }),
    );
  }
}

describe("related-thread mux recovery", () => {
  let store: RelatedThreadsStore;
  const fetch = vi.fn<typeof globalThis.fetch>();
  beforeEach(() => {
    vi.useFakeTimers();
    Mux.sockets.length = 0;
    fetch.mockReset().mockImplementation(async () => response());
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("WebSocket", Mux);
    vi.stubGlobal("window", { location: { href: "https://example.test/app/" } });
    store = new RelatedThreadsStore();
  });
  afterEach(() => {
    store.dispose();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("reads after a silent pre-frame close, backs off despite HTTP success, and restores live updates", async () => {
    store.subscribeViewer(target, () => {});
    const first = Mux.sockets[0]!;
    first.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "ready",
      liveSupported: false,
      bodyUnavailableReason: "unknown-inherited-boundary",
    });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(Mux.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const second = Mux.sockets[1]!;
    second.dispatchEvent(new Event("error"));
    second.close();
    await vi.advanceTimersByTimeAsync(3_999);
    expect(fetch).toHaveBeenCalledTimes(2); // error + close is one failure
    expect(Mux.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    const recovered = Mux.sockets[2]!;
    recovered.open();
    const live = {
      ...read,
      turns: [{ id: "new", status: "completed", items: [] }],
      bodyUnavailableReason: undefined,
    };
    recovered.message({ type: "item", value: { type: "snapshot", ...live } });
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "ready",
      turns: live.turns,
      liveSupported: true,
    });
    expect(store.getViewerSnapshot(target).bodyUnavailableReason).toBeUndefined();
    recovered.close();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(Mux.sockets).toHaveLength(4); // live snapshot reset the backoff
    expect(fetch).toHaveBeenCalledTimes(2); // keep the previous snapshot after a later drop
  });

  it("keeps cached history visible after a transient fallback failure", async () => {
    store.subscribeViewer(target, () => {});
    Mux.sockets[0]!.close();
    await vi.advanceTimersByTimeAsync(2_000);
    fetch.mockRejectedValueOnce(new TypeError("offline"));
    Mux.sockets[1]!.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "reconnecting",
      summary: read.summary,
      bodyUnavailableReason: read.bodyUnavailableReason,
    });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(Mux.sockets).toHaveLength(3);
  });

  it("does not let a late fallback overwrite a recovered live snapshot", async () => {
    const late = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(late.promise);
    store.subscribeViewer(target, () => {});
    Mux.sockets[0]!.close();
    await vi.advanceTimersByTimeAsync(2_000);
    const socket = Mux.sockets[1]!;
    socket.open();
    const turns = [{ id: "live", status: "completed", items: [] }];
    socket.message({
      type: "item",
      value: { type: "snapshot", ...read, turns, bodyUnavailableReason: undefined },
    });
    late.resolve(response());
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getViewerSnapshot(target)).toMatchObject({ turns, liveSupported: true });
    expect(store.getViewerSnapshot(target).bodyUnavailableReason).toBeUndefined();
  });

  it.each(["end", "physical close", "error"] as const)(
    "does not replace a terminal unavailable state on %s",
    async (ending) => {
      store.subscribeViewer(target, () => {});
      const socket = Mux.sockets[0]!;
      socket.open();
      socket.message({ type: "item", value: { type: "status", state: "reconnecting" } });
      const error = { code: "related-thread/deleted", message: "deleted" };
      if (ending === "error") {
        socket.message({ type: "error", error });
      } else {
        socket.message({ type: "item", value: { type: "unavailable", ...error } });
        if (ending === "end") socket.message({ type: "end" });
        else socket.close();
      }
      await vi.advanceTimersByTimeAsync(40_000);
      expect(Mux.sockets).toHaveLength(1);
      expect(fetch).not.toHaveBeenCalled();
      expect(store.getViewerSnapshot(target)).toMatchObject({
        status: "unavailable",
        errorCode: error.code,
        turns: [],
      });
    },
  );

  it("recovers an archived parent after a transport drop and a denied initial reattach, without restoring old turns", async () => {
    store.subscribeViewer(target, () => {});
    const first = Mux.sockets[0]!;
    first.open();
    const head = (id: string) => ({
      type: "snapshot" as const,
      ...read,
      bodyUnavailableReason: undefined,
      turns: [{ id, items: [], status: "completed" }],
    });
    const reason = { code: "related-thread/parent-unavailable", message: "parent archived" };
    first.message({ type: "item", value: head("old") });
    first.message({ type: "item", value: { type: "unavailable", ...reason } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(Mux.sockets).toHaveLength(1); // the healthy subscription can observe an unarchive
    first.close();
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "unavailable",
      turns: [],
      errorCode: reason.code,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const retry = Mux.sockets[1]!;
    retry.open();
    retry.message({ type: "error", error: reason }); // the server still cannot admit a fresh follower
    await vi.advanceTimersByTimeAsync(3_999);
    expect(Mux.sockets).toHaveLength(2);
    expect(store.getViewerSnapshot(target)).toMatchObject({ status: "unavailable", turns: [] });
    await vi.advanceTimersByTimeAsync(1);
    const recovered = Mux.sockets[2]!;
    recovered.open();
    recovered.message({ type: "item", value: head("fresh") });
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "ready",
      turns: head("fresh").turns,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("respects a protocol end after parent-unavailable", async () => {
    store.subscribeViewer(target, () => {});
    const socket = Mux.sockets[0]!;
    socket.open();
    socket.message({
      type: "item",
      value: {
        type: "unavailable",
        code: "related-thread/parent-unavailable",
        message: "parent hidden",
      },
    });
    socket.message({ type: "end" });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(Mux.sockets).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(store.getViewerSnapshot(target)).toMatchObject({ status: "unavailable", turns: [] });
  });

  it.each([401, 403])("stops retrying when HTTP denies access with %s", async (status) => {
    fetch.mockResolvedValueOnce(new Response(null, { status }));
    store.subscribeViewer(target, () => {});
    Mux.sockets[0]!.close();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(Mux.sockets).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "unavailable",
      errorCode: "gateway/access-denied",
      turns: [],
    });
  });

  it.each([
    [400, "gateway/http-error"],
    [408, "gateway/http"],
    [429, "gateway/http"],
    [503, "gateway/http"],
  ] as const)("classifies HTTP %s as %s", async (status, code) => {
    fetch.mockResolvedValueOnce(new Response(null, { status }));
    await expect(probeHiddenRelatedThread("c")).rejects.toMatchObject({ code });
  });

  it("keeps a no-WebSocket client in snapshot-only mode and preserves its unavailable reason", async () => {
    vi.stubGlobal("WebSocket", undefined);
    store.subscribeViewer(target, () => {});
    await vi.advanceTimersByTimeAsync(40_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "ready",
      liveSupported: false,
      bodyUnavailableReason: read.bodyUnavailableReason,
    });
    expect(Mux.sockets).toHaveLength(0);
  });

  it("cancels a pending fallback on unsubscribe so no stale frame or retry revives the viewer", async () => {
    const late = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(late.promise);
    const listener = vi.fn();
    const stop = store.subscribeViewer(target, listener);
    Mux.sockets[0]!.close();
    stop();
    listener.mockClear();
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    late.resolve(response());
    await vi.advanceTimersByTimeAsync(40_000);
    expect(listener).not.toHaveBeenCalled();
    expect(Mux.sockets).toHaveLength(1);
  });
});

describe("related-thread store request ordering", () => {
  const turns = (...ids: string[]) => ids.map((id) => ({ id, status: "completed", items: [] }));
  const snapshot = (ids: string[]): Extract<RelatedThreadFollowFrame, { type: "snapshot" }> => ({
    type: "snapshot",
    epoch: "e1",
    summary: read.summary,
    turns: turns(...ids),
    nextCursor: "older",
    hasOlder: true,
    liveSupported: true,
  });
  function viewer() {
    let push!: (frame: RelatedThreadFollowFrame) => void;
    const readPage = vi.fn<RelatedThreadsTransport["read"]>();
    const store = new RelatedThreadsStore({
      read: readPage,
      list: vi.fn(),
      follow: (_request, cb) => {
        push = cb.onFrame;
        return () => {};
      },
    });
    store.subscribeViewer(target, () => {});
    return { store, readPage, push };
  }

  it.each(["resolve", "reject"] as const)(
    "ignores a late manual refresh %s after a newer overlapping same-epoch snapshot",
    async (outcome) => {
      const { store, readPage, push } = viewer();
      push(snapshot(["11", "12"]));
      const late = Promise.withResolvers<RelatedThreadReadResponse>();
      readPage.mockReturnValueOnce(late.promise);
      const refresh = store.refreshViewer(target);
      push(snapshot(["12", "13"]));
      if (outcome === "resolve") late.resolve({ ...target, ...snapshot(["11", "12"]) });
      else late.reject(new Error("old read failed"));
      await refresh;
      expect(store.getViewerSnapshot(target)).toMatchObject({
        status: "ready",
        turns: turns("11", "12", "13"),
        imageRetryGeneration: 0,
      });
      store.dispose();
    },
  );

  it("retains older-page errors alongside history, allows a retry, and accepts that page across a live head update", async () => {
    const { store, readPage, push } = viewer();
    push(snapshot(["2", "3"]));
    readPage.mockRejectedValueOnce(new Error("page unavailable"));
    await store.loadOlderTurns(target);
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "ready",
      turns: turns("2", "3"),
      hasOlder: true,
      olderErrorMessage: "page unavailable",
    });
    const late = Promise.withResolvers<RelatedThreadReadResponse>();
    readPage.mockReturnValueOnce(late.promise);
    const retry = store.loadOlderTurns(target);
    expect(store.getViewerSnapshot(target).olderErrorMessage).toBeUndefined();
    push(snapshot(["3", "4"]));
    late.resolve({ ...target, ...snapshot(["1"]), nextCursor: null, hasOlder: false });
    await retry;
    expect(store.getViewerSnapshot(target)).toMatchObject({
      turns: turns("1", "2", "3", "4"),
      loadingOlder: false,
      hasOlder: false,
    });
    store.dispose();
  });

  it("blocks a stale catalog cursor during head refresh and preserves items and a retry after a page error", async () => {
    const list = vi.fn<RelatedThreadsTransport["list"]>();
    const store = new RelatedThreadsStore({ list, read: vi.fn(), follow: vi.fn() });
    const page = {
      hostId: target.hostId,
      parentId: target.parentId,
      kind: target.kind,
      epoch: "e1",
      items: [read.summary],
      nextCursor: "old",
    };
    list.mockRejectedValueOnce(new Error("temporarily offline")).mockResolvedValueOnce(page);
    const state = () => store.getCatalogSnapshot(target.parentId, target.kind);
    store.ensureLoaded(target.parentId, target.kind);
    await vi.waitFor(() => expect(state().status).toBe("error"));
    store.ensureLoaded(target.parentId, target.kind); // a remount can retry an unsuccessful head
    await vi.waitFor(() => expect(state().nextCursor).toBe("old"));
    expect(state().headRevision).toBe(1);
    const updatedHead = Promise.withResolvers<RelatedThreadListResponse>();
    list.mockReturnValueOnce(updatedHead.promise);
    store.refreshCatalog(target.parentId, target.kind);
    store.loadMoreCatalog(target.parentId, target.kind);
    expect(state().nextCursor).toBeNull();
    expect(list).toHaveBeenCalledTimes(3);
    expect(list.mock.calls[2]?.[1]?.aborted).toBe(false);
    updatedHead.resolve({ ...page, nextCursor: "new" });
    await vi.waitFor(() => expect(state().headRevision).toBe(2));
    list.mockRejectedValueOnce(new Error("failed to fetch page"));
    store.loadMoreCatalog(target.parentId, target.kind);
    expect(list.mock.lastCall?.[0].cursor).toBe("new");
    await vi.waitFor(() => expect(state().error).toBe("failed to fetch page"));
    expect(state()).toMatchObject({
      status: "ready",
      items: page.items,
      nextCursor: "new",
      loadingMore: false,
    });
    list.mockResolvedValueOnce({ ...page, nextCursor: null });
    store.loadMoreCatalog(target.parentId, target.kind);
    expect(state().error).toBeUndefined();
    await vi.waitFor(() => expect(state().nextCursor).toBeNull());
    expect(state().headRevision).toBe(2);
    store.dispose();
  });

  it("distinguishes a confirmed non-child from an indeterminate read so a later refresh can retry", async () => {
    const readPage = vi
      .fn<RelatedThreadsTransport["read"]>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(
        new RelatedThreadsApiError("wrong parent", "related-thread/relation-mismatch"),
      )
      .mockResolvedValueOnce(read);
    const store = new RelatedThreadsStore({ list: vi.fn(), read: readPage, follow: vi.fn() });
    await expect(store.verifyReceiverOnDemand("p", "c")).rejects.toThrow("Failed to fetch");
    await expect(store.verifyReceiverOnDemand("p", "other")).resolves.toBeNull();
    await expect(store.verifyReceiverOnDemand("p", "c")).resolves.toEqual(read.summary);
    store.dispose();
  });
});
