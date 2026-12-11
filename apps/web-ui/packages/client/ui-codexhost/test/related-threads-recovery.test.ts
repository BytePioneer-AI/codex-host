import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RelatedThreadFollowFrame,
  RelatedThreadListResponse,
  RelatedThreadReadResponse,
  RelatedThreadTarget,
} from "@codexhost/shared-contracts";
import { relatedThreadAddress } from "../src/client/related-threads/related-threads-address.ts";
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
const response = (value = read) => Response.json({ result: { ok: true, value } });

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

  function page(...ids: string[]): RelatedThreadReadResponse {
    return {
      ...read,
      turns: ids.map((id) => ({ id, status: "completed", items: [] })),
      nextCursor: "older",
      hasOlder: true,
      bodyUnavailableReason: undefined,
    };
  }

  it.each(["no further event", "physical close", "protocol end"] as const)(
    "backs off after a transient Host history read with %s, respecting a terminal end",
    async (after) => {
      store.subscribeViewer(target, () => {});
      const socket = Mux.sockets[0]!;
      socket.open();
      const cached = page("one", "two");
      socket.message({ type: "item", value: { type: "snapshot", ...cached } });
      socket.message({
        type: "item",
        value: {
          type: "unavailable",
          code: "host/timeout",
          message: "Host read temporarily failed",
        },
      });
      expect(store.getViewerSnapshot(target)).toMatchObject({
        status: "reconnecting",
        turns: cached.turns,
        nextCursor: cached.nextCursor,
        hasOlder: true,
      });
      if (after === "physical close") socket.close();
      if (after === "protocol end") socket.message({ type: "end" });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(Mux.sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      if (after === "protocol end") {
        await vi.advanceTimersByTimeAsync(40_000);
        expect(Mux.sockets).toHaveLength(1);
        expect(store.getViewerSnapshot(target)).toMatchObject({
          status: "ready",
          liveSupported: false,
          turns: cached.turns,
        });
      } else {
        expect(Mux.sockets).toHaveLength(2);
        const next = Mux.sockets[1]!;
        next.open();
        next.message({ type: "item", value: { type: "snapshot", ...page("two", "three") } });
        expect(store.getViewerSnapshot(target)).toMatchObject({
          status: "ready",
          turns: page("one", "two", "three").turns,
        });
      }
      expect(store.getViewerSnapshot(target).manualRefreshFailed).toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each(["before its first frame", "after its first frame"] as const)(
    "retires the old follow %s when a manual head wins, but accepts a real rollback on its replacement",
    async (phase) => {
      store.subscribeViewer(target, () => {});
      const old = Mux.sockets[0]!;
      old.open();
      const oldHead = { type: "snapshot" as const, ...page("11", "12") };
      if (phase === "after its first frame") old.message({ type: "item", value: oldHead });
      const verified = {
        ...page("12", "13"),
        summary: { ...read.summary, title: "verified head" },
        nextCursor: "verified cursor",
      };
      fetch.mockResolvedValueOnce(response(verified));
      await store.refreshViewer(target);

      const stale =
        phase === "before its first frame" ? oldHead : { ...oldHead, turns: page("12").turns };
      old.message({ type: "item", value: stale });
      expect(store.getViewerSnapshot(target)).toMatchObject({
        turns: verified.turns,
        summary: verified.summary,
        nextCursor: verified.nextCursor,
        imageRetryGeneration: 1,
      });
      expect(Mux.sockets).toHaveLength(2);
      const fresh = Mux.sockets[1]!;
      fresh.open();
      fresh.message({ type: "item", value: { type: "snapshot", ...page("12", "13", "14") } });
      expect(store.getViewerSnapshot(target).turns).toEqual(page("12", "13", "14").turns);
      fresh.message({ type: "item", value: { type: "snapshot", ...page("12") } });
      expect(store.getViewerSnapshot(target).turns).toEqual(page("12").turns);
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps manual heads after a protocol end snapshot-only", async () => {
    store.subscribeViewer(target, () => {});
    const socket = Mux.sockets[0]!;
    socket.open();
    socket.message({ type: "item", value: { type: "snapshot", ...page("old") } });
    socket.message({ type: "end" });
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "ready",
      liveSupported: false,
      turns: page("old").turns,
    });
    fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await store.refreshViewer(target);
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "ready",
      liveSupported: false,
      turns: page("old").turns,
      errorCode: "gateway/http",
      manualRefreshFailed: true,
    });
    const verified = page("fresh");
    fetch.mockResolvedValueOnce(response(verified));
    await store.refreshViewer(target);
    store.handleReconnect();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(store.getViewerSnapshot(target)).toMatchObject({
      turns: verified.turns,
      liveSupported: false,
    });
    expect(store.getViewerSnapshot(target).manualRefreshFailed).toBeUndefined();
    expect(Mux.sockets).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["pending initial read", "settled initial read", "unknown boundary"] as const)(
    "uses only the requested HTTP read on a snapshot-only manual refresh (%s)",
    async (phase) => {
      vi.stubGlobal("WebSocket", undefined);
      const initial = Promise.withResolvers<Response>();
      fetch.mockReturnValueOnce(initial.promise);
      store.subscribeViewer(target, () => {});
      const settle = () => initial.resolve(response(page("old")));
      if (phase !== "pending initial read") {
        settle();
        await vi.advanceTimersByTimeAsync(0);
      }
      const verified = phase === "unknown boundary" ? read : page("fresh");
      fetch.mockResolvedValueOnce(response(verified));
      await store.refreshViewer(target);
      if (phase === "pending initial read") settle();
      await vi.advanceTimersByTimeAsync(40_000);
      expect(store.getViewerSnapshot(target)).toMatchObject({
        turns: verified.turns,
        liveSupported: false,
        imageRetryGeneration: 1,
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(Mux.sockets).toHaveLength(0);
    },
  );

  it("keeps paged, snapshot-only history and its cursor across a failed manual refresh until an explicit retry", async () => {
    vi.stubGlobal("WebSocket", undefined);
    const ok = (value: RelatedThreadReadResponse) => Response.json({ result: { ok: true, value } });
    fetch.mockResolvedValueOnce(ok(page("three", "four")));
    store.subscribeViewer(target, () => {});
    await vi.advanceTimersByTimeAsync(0);
    fetch.mockResolvedValueOnce(ok({ ...page("one", "two"), nextCursor: "before-one" }));
    await store.loadOlderTurns(target);
    fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await store.refreshViewer(target);
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "ready",
      manualRefreshFailed: true,
      errorCode: "gateway/http",
      liveSupported: false,
      imageRetryGeneration: 0,
      turns: page("one", "two", "three", "four").turns,
      nextCursor: "before-one",
      hasOlder: true,
    });
    fetch.mockResolvedValueOnce(ok(page("four", "five")));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(fetch).toHaveBeenCalledTimes(3);
    await store.refreshViewer(target);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "ready",
      turns: page("four", "five").turns,
      nextCursor: "older",
    });
    expect(store.getViewerSnapshot(target).errorCode).toBeUndefined();
    expect(store.getViewerSnapshot(target).manualRefreshFailed).toBeUndefined();
  });

  it.each(["ended", "disconnected"] as const)(
    "distinguishes a static manual warning from real mux retry (%s)",
    async (mode) => {
      store.subscribeViewer(target, () => {});
      const socket = Mux.sockets[0]!;
      socket.open();
      socket.message({ type: "item", value: { type: "snapshot", ...page("old") } });
      if (mode === "ended") socket.message({ type: "end" });
      else socket.close();
      fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await store.refreshViewer(target);
      expect(store.getViewerSnapshot(target).manualRefreshFailed).toBe(
        mode === "ended" ? true : undefined,
      );
      if (mode === "ended") {
        store.noteAuxiliaryHistoryReadFailure(
          target,
          "e1",
          new RelatedThreadsApiError("denied", "gateway/access-denied"),
        );
        expect(store.getViewerSnapshot(target)).toMatchObject({ status: "unavailable", turns: [] });
        expect(store.getViewerSnapshot(target).manualRefreshFailed).toBeUndefined();
      }
      await vi.advanceTimersByTimeAsync(2000);
      expect(Mux.sockets).toHaveLength(mode === "ended" ? 1 : 2);
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["relation", "permission"] as const)(
    "discards history, cancels pending retries and rejects stale frames on confirmed %s loss",
    async (denial) => {
      store.subscribeViewer(target, () => {});
      const socket = Mux.sockets[0]!;
      socket.open();
      const head = { type: "snapshot" as const, ...page("private") };
      socket.message({ type: "item", value: head });
      socket.message({
        type: "item",
        value: { type: "unavailable", code: "host/timeout", message: "read interrupted" },
      });
      const code =
        denial === "relation" ? "related-thread/relation-mismatch" : "gateway/access-denied";
      if (denial === "relation") {
        socket.message({
          type: "item",
          value: { type: "unavailable", code, message: "relation no longer verified" },
        });
      } else {
        fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
        await store.refreshViewer(target);
      }
      socket.message({ type: "item", value: head }); // a retired transport must not revive cleared history
      store.handleReconnect();
      await vi.advanceTimersByTimeAsync(40_000);
      expect(Mux.sockets).toHaveLength(1);
      expect(store.getViewerSnapshot(target)).toMatchObject({
        status: "unavailable",
        errorCode: code,
        turns: [],
        hasOlder: false,
        nextCursor: null,
      });
    },
  );

  it.each([
    403,
    "auth/required",
    "related-thread/deleted",
    "related-thread/relation-mismatch",
    "related-thread/ownership-unconfirmed",
    "host/rejected",
  ] as const)(
    "an older-page denial (%s) revokes cached history and retires its watch",
    async (failure) => {
      store.subscribeViewer(target, () => {});
      const socket = Mux.sockets[0]!;
      socket.open();
      const head = { type: "snapshot" as const, ...page("old") };
      socket.message({ type: "item", value: head });
      fetch.mockResolvedValueOnce(
        typeof failure === "number"
          ? new Response(null, { status: failure })
          : Response.json({ result: { ok: false, error: { code: failure, message: "denied" } } }),
      );
      await store.loadOlderTurns(target);
      socket.message({ type: "item", value: head });
      store.handleReconnect();
      await vi.advanceTimersByTimeAsync(40_000);
      expect(Mux.sockets).toHaveLength(1);
      expect(store.getViewerSnapshot(target)).toMatchObject({
        status: "unavailable",
        turns: [],
        hasOlder: false,
        nextCursor: null,
        loadingOlder: false,
      });
    },
  );

  it.each(["related-thread/invalid-cursor", "host/timeout"])(
    "does not discard the viewer or restart its watch for a page-local %s failure",
    async (code) => {
      store.subscribeViewer(target, () => {});
      const socket = Mux.sockets[0]!;
      socket.open();
      const head = page("head");
      socket.message({ type: "item", value: { type: "snapshot", ...head } });
      fetch.mockResolvedValueOnce(
        Response.json({ result: { ok: false, error: { code, message: "page failed" } } }),
      );
      await store.loadOlderTurns(target);
      expect(store.getViewerSnapshot(target)).toMatchObject({
        status: "ready",
        turns: head.turns,
        nextCursor: "older",
        hasOlder: true,
        olderErrorMessage: "page failed",
        loadingOlder: false,
      });
      await vi.advanceTimersByTimeAsync(40_000);
      expect(Mux.sockets).toHaveLength(1);
    },
  );

  it.each(["page from another epoch", "confirmed stale epoch"])(
    "discards old-epoch pages and waits for a verified head on %s",
    async (mode) => {
      store.subscribeViewer(target, () => {});
      const socket = Mux.sockets[0]!;
      socket.open();
      const old = { type: "snapshot" as const, ...page("old") };
      socket.message({ type: "item", value: old });
      fetch.mockResolvedValueOnce(
        Response.json({
          result:
            mode === "confirmed stale epoch"
              ? {
                  ok: false,
                  error: { code: "related-thread/stale-epoch", message: "epoch changed" },
                }
              : { ok: true, value: { ...page("new older page"), epoch: "e2" } },
        }),
      );
      await store.loadOlderTurns(target);
      socket.message({ type: "item", value: old });
      expect(store.getViewerSnapshot(target)).toMatchObject({
        turns: [],
        epoch: null,
        nextCursor: null,
        status: "reconnecting",
      });
      await vi.advanceTimersByTimeAsync(2_000);
      const recovered = Mux.sockets[1]!;
      recovered.open();
      const fresh = { ...page("new head"), epoch: "e2" };
      recovered.message({ type: "item", value: { type: "snapshot", ...fresh } });
      expect(store.getViewerSnapshot(target)).toMatchObject({
        turns: fresh.turns,
        epoch: "e2",
        status: "ready",
      });
    },
  );

  it("scrubs a terminal unavailable status just like a coded denial", async () => {
    store.subscribeViewer(target, () => {});
    const socket = Mux.sockets[0]!;
    socket.open();
    const old = { type: "snapshot" as const, ...page("old") };
    socket.message({ type: "item", value: old });
    socket.message({ type: "item", value: { type: "status", state: "unavailable" } });
    socket.message({ type: "end" });
    socket.message({ type: "item", value: old });
    store.handleReconnect();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "unavailable",
      turns: [],
      nextCursor: null,
      liveSupported: false,
    });
    expect(Mux.sockets).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("makes a clean end before any verified head usable without creating another watch", async () => {
    store.subscribeViewer(target, () => {});
    const socket = Mux.sockets[0]!;
    socket.open();
    socket.message({ type: "end" });
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "error",
      turns: [],
      liveSupported: false,
    });
    fetch.mockResolvedValueOnce(response(page("verified")));
    await store.refreshViewer(target);
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "ready",
      turns: page("verified").turns,
      liveSupported: false,
    });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(Mux.sockets).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["ended watch", "stale cursor", "success"],
    ["ended watch", "changed epoch", "timeout"],
    ["HTTP only", "changed epoch", "success"],
    ["HTTP only", "stale cursor", "denied"],
  ] as const)(
    "verifies one static head after epoch invalidation (%s, %s, %s)",
    async (transport, invalidation, outcome) => {
      const initial = page("old");
      if (transport === "HTTP only") {
        vi.stubGlobal("WebSocket", undefined);
        fetch.mockResolvedValueOnce(response(initial));
      }
      store.subscribeViewer(target, () => {});
      const socket = Mux.sockets[0];
      socket?.open();
      socket?.message({ type: "item", value: { type: "snapshot", ...initial } });
      socket?.message({ type: "end" });
      await vi.advanceTimersByTimeAsync(0);
      fetch.mockClear();
      const head = Promise.withResolvers<Response>();
      fetch
        .mockResolvedValueOnce(
          invalidation === "changed epoch"
            ? response({ ...page("never append this page"), epoch: "e2" })
            : Response.json({
                result: {
                  ok: false,
                  error: { code: "related-thread/stale-epoch", message: "epoch changed" },
                },
              }),
        )
        .mockReturnValueOnce(head.promise);
      await store.loadOlderTurns(target);
      expect(store.getViewerSnapshot(target)).toMatchObject({
        status: "loading",
        epoch: null,
        summary: null,
        turns: [],
        nextCursor: null,
        liveSupported: false,
      });
      await store.refreshViewer(target); // The pending scoped head already covers this retry.
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(fetch.mock.calls[1]![1]!.body)).payload.args).toEqual(target);
      const fresh = { ...page("fresh"), epoch: "e2" };
      head.resolve(
        outcome === "success"
          ? response(fresh)
          : new Response(null, { status: outcome === "denied" ? 403 : 503 }),
      );
      await vi.advanceTimersByTimeAsync(40_000);
      expect(Mux.sockets).toHaveLength(transport === "ended watch" ? 1 : 0);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(store.getViewerSnapshot(target)).toMatchObject(
        outcome === "success"
          ? {
              status: "ready",
              turns: fresh.turns,
              epoch: fresh.epoch,
              imageRetryGeneration: 0,
              liveSupported: false,
            }
          : {
              status: outcome === "denied" ? "unavailable" : "error",
              turns: [],
              epoch: null,
              errorCode: outcome === "denied" ? "gateway/access-denied" : "gateway/http",
            },
      );
      if (outcome === "timeout") {
        fetch.mockResolvedValueOnce(response(fresh));
        await store.refreshViewer(target);
        expect(store.getViewerSnapshot(target)).toMatchObject({
          status: "ready",
          turns: fresh.turns,
          liveSupported: false,
        });
        expect(Mux.sockets).toHaveLength(1);
      }
    },
  );

  it.each(["typed stale epoch", "successful changed epoch"] as const)(
    "scopes and coalesces auxiliary %s while superseding an old manual read",
    async (mode) => {
      store.subscribeViewer(target, () => {});
      const socket = Mux.sockets[0]!;
      socket.open();
      const old = page("old");
      socket.message({ type: "item", value: { type: "snapshot", ...old } });
      socket.message({ type: "end" });
      const manual = Promise.withResolvers<Response>();
      const next = Promise.withResolvers<Response>();
      fetch.mockReturnValueOnce(manual.promise).mockReturnValueOnce(next.promise);
      const pending = store.refreshViewer(target);
      const invalidate = (scope: RelatedThreadTarget, epoch: string | null) =>
        mode === "typed stale epoch"
          ? store.noteAuxiliaryHistoryReadFailure(
              scope,
              epoch,
              new RelatedThreadsApiError("stale", "related-thread/stale-epoch"),
            )
          : store.noteAuxiliaryHistoryEpochChanged(scope, epoch);
      invalidate({ ...target, childId: "foreign" }, old.epoch);
      invalidate(target, "foreign-epoch");
      expect(store.getViewerSnapshot(target).turns).toEqual(old.turns);
      expect(fetch).toHaveBeenCalledTimes(1);
      invalidate(target, old.epoch);
      expect(fetch.mock.calls[0]![1]!.signal?.aborted).toBe(true);
      manual.resolve(response(page("late manual head")));
      await pending;
      invalidate(target, old.epoch);
      await store.refreshViewer(target);
      expect(store.getViewerSnapshot(target)).toMatchObject({
        status: "loading",
        turns: [],
        nextCursor: null,
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      next.resolve(response({ ...page("verified"), epoch: "e2" }));
      await vi.advanceTimersByTimeAsync(40_000);
      expect(store.getViewerSnapshot(target)).toMatchObject({
        status: "ready",
        epoch: "e2",
        turns: page("verified").turns,
        liveSupported: false,
      });
      expect(Mux.sockets).toHaveLength(1);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["denied", "released"] as const)(
    "ignores late head and epoch signals after the viewer is %s",
    async (mode) => {
      const stop = store.subscribeViewer(target, () => {});
      const socket = Mux.sockets[0]!;
      socket.open();
      const old = page("old");
      socket.message({ type: "item", value: { type: "snapshot", ...old } });
      socket.message({ type: "end" });
      const late = Promise.withResolvers<Response>();
      fetch.mockReturnValueOnce(late.promise);
      const pending = store.refreshViewer(target);
      if (mode === "denied")
        store.noteAuxiliaryHistoryReadFailure(
          target,
          old.epoch,
          new RelatedThreadsApiError("denied", "gateway/access-denied"),
        );
      else stop();
      store.noteAuxiliaryHistoryEpochChanged(target, old.epoch);
      expect(fetch.mock.calls[0]![1]!.signal?.aborted).toBe(true);
      late.resolve(response(old));
      await pending;
      await vi.advanceTimersByTimeAsync(40_000);
      expect(store.getViewerSnapshot(target)).toMatchObject({
        status: mode === "denied" ? "unavailable" : "loading",
        turns: [],
        nextCursor: null,
        liveSupported: false,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(Mux.sockets).toHaveLength(1);
    },
  );

  it("ignores auxiliary reads for another target or epoch, and invalidates only on a matching authoritative denial", () => {
    store.subscribeViewer(target, () => {});
    const socket = Mux.sockets[0]!;
    socket.open();
    const head = page("head");
    socket.message({ type: "item", value: { type: "snapshot", ...head } });
    const denied = new RelatedThreadsApiError("denied", "gateway/access-denied");
    store.noteAuxiliaryHistoryReadFailure(target, "earlier-epoch", denied);
    store.noteAuxiliaryHistoryReadFailure({ ...target, childId: "other" }, head.epoch, denied);
    store.noteAuxiliaryHistoryReadFailure(target, head.epoch, new TypeError("image failed"));
    store.noteAuxiliaryHistoryReadFailure(
      target,
      head.epoch,
      new RelatedThreadsApiError("stale page", "related-thread/invalid-cursor"),
    );
    expect(store.getViewerSnapshot(target)).toMatchObject({ status: "ready", turns: head.turns });
    store.noteAuxiliaryHistoryReadFailure(target, head.epoch, denied);
    expect(store.getViewerSnapshot(target)).toMatchObject({
      status: "unavailable",
      turns: [],
      nextCursor: null,
    });
  });

  it.each(["older page", "auxiliary history"] as const)(
    "clears protected turns, cursors and late frames when %s can no longer verify the inheritance boundary",
    async (source) => {
      store.subscribeViewer(target, () => {});
      const socket = Mux.sockets[0]!;
      socket.open();
      const cached = page("protected");
      const head = { type: "snapshot" as const, ...cached };
      socket.message({ type: "item", value: head });
      const pending = Promise.withResolvers<Response>();
      fetch.mockReturnValueOnce(pending.promise);
      const older = store.loadOlderTurns(target);
      if (source === "auxiliary history") {
        store.noteAuxiliaryHistoryBoundaryUnavailable(
          { ...target, childId: "other" },
          cached.epoch,
        );
        store.noteAuxiliaryHistoryBoundaryUnavailable(target, "different-epoch");
        expect(store.getViewerSnapshot(target).turns).toEqual(cached.turns);
        store.noteAuxiliaryHistoryBoundaryUnavailable(target, cached.epoch);
        pending.resolve(Response.json({ result: { ok: true, value: page("late older") } }));
      } else {
        pending.resolve(response()); // same target/epoch, authoritative summary-only result
      }
      await older;
      socket.message({ type: "item", value: head });
      expect(store.getViewerSnapshot(target)).toMatchObject({
        status: "ready",
        epoch: cached.epoch,
        summary: cached.summary,
        turns: [],
        nextCursor: null,
        hasOlder: false,
        loadingOlder: false,
        liveSupported: false,
        bodyUnavailableReason: "unknown-inherited-boundary",
      });
      await vi.advanceTimersByTimeAsync(2_000);
      const fresh = Mux.sockets[1]!;
      fresh.open();
      // A new verified head, not the in-flight older page or the retired stream, can restore a body.
      fresh.message({ type: "item", value: { type: "snapshot", ...page("safe") } });
      expect(store.getViewerSnapshot(target).turns).toEqual(page("safe").turns);
      expect(store.getViewerSnapshot(target).bodyUnavailableReason).toBeUndefined();
    },
  );

  it.each(["e1", "e2"])(
    "keeps only the verified manual head summary for epoch %s after the inheritance boundary becomes unknown",
    async (epoch) => {
      store.subscribeViewer(target, () => {});
      const old = Mux.sockets[0]!;
      old.open();
      const oldHead = { type: "snapshot" as const, ...page("protected") };
      old.message({ type: "item", value: oldHead });
      const verified = {
        ...read,
        epoch,
        summary: { ...read.summary, title: "verified new summary" },
      };
      fetch.mockResolvedValueOnce(Response.json({ result: { ok: true, value: verified } }));
      await store.refreshViewer(target);
      old.message({ type: "item", value: oldHead });
      expect(store.getViewerSnapshot(target)).toMatchObject({
        status: "ready",
        epoch: verified.epoch,
        summary: verified.summary,
        bodyUnavailableReason: "unknown-inherited-boundary",
        turns: [],
        nextCursor: null,
        hasOlder: false,
        liveSupported: false,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(Mux.sockets).toHaveLength(2);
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

  it.each([
    ["fresh head", "related-thread/stale-epoch"],
    ["stale head", "related-thread/stale-epoch"],
    ["ordinary page error", "related-thread/invalid-cursor"],
    ["denied page", "gateway/access-denied"],
    ["archived parent", "related-thread/parent-unavailable"],
    ["timeout", "host/timeout"],
  ] as const)(
    "reverifies a stale catalog append once without reusing its cursor (%s)",
    async (mode, code) => {
      const list = vi.fn<RelatedThreadsTransport["list"]>();
      const store = new RelatedThreadsStore({ list, read: vi.fn(), follow: vi.fn() });
      const scope = { hostId: target.hostId, parentId: target.parentId, kind: target.kind };
      const page = { ...scope, epoch: "e1", items: [read.summary], nextCursor: "expired" };
      const changed = mode === "fresh head" || mode === "stale head";
      const stale = new RelatedThreadsApiError("stale", "related-thread/stale-epoch");
      list
        .mockResolvedValueOnce(page)
        .mockRejectedValueOnce(changed ? stale : new RelatedThreadsApiError("page failed", code));
      const fresh = Promise.withResolvers<RelatedThreadListResponse>();
      list.mockReturnValueOnce(fresh.promise);
      const state = () => store.getCatalogSnapshot(target.parentId, target.kind);
      store.ensureLoaded(target.parentId, target.kind);
      await vi.waitFor(() => expect(state().headRevision).toBe(1));
      store.loadMoreCatalog(target.parentId, target.kind);
      if (changed) {
        await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
        expect(list.mock.lastCall?.[0]).toEqual(scope);
        expect(state().nextCursor).toBeNull();
        store.loadMoreCatalog(target.parentId, target.kind);
        if (mode === "fresh head") {
          fresh.resolve({ ...page, epoch: "e2", nextCursor: "fresh", items: [] });
          await vi.waitFor(() =>
            expect(state()).toMatchObject({
              headRevision: 2,
              epoch: "e2",
              nextCursor: "fresh",
              items: [],
            }),
          );
        } else {
          fresh.reject(stale);
          await vi.waitFor(() =>
            expect(state()).toMatchObject({ headRevision: 1, nextCursor: null, error: "stale" }),
          );
          store.loadMoreCatalog(target.parentId, target.kind);
        }
      } else if (mode === "archived parent") {
        await vi.waitFor(() =>
          expect(state()).toMatchObject({
            status: "error",
            items: [],
            epoch: null,
            nextCursor: null,
            error: "page failed",
          }),
        );
        expect(store.getKnownSummary(relatedThreadAddress(target))).toBeUndefined();
        store.loadMoreCatalog(target.parentId, target.kind);
      } else {
        await vi.waitFor(() =>
          expect(state()).toMatchObject({
            headRevision: 1,
            nextCursor: "expired",
            error: "page failed",
          }),
        );
      }
      expect(list).toHaveBeenCalledTimes(changed ? 3 : 2);
      store.dispose();
    },
  );

  it.each(["denied head", "new epoch head", "same epoch reverified"] as const)(
    "revokes only the stale catalog scope until first-page proof (%s)",
    async (outcome) => {
      const scope = { hostId: "local", parentId: "p", kind: "subagent" as const };
      const child = { ...read.summary, ...scope, childId: "old" };
      const freshChild = { ...child, childId: "new" };
      const otherKind = { ...child, kind: "sidechat" as const };
      const otherParent = { ...child, parentId: "q" };
      const lateChild = { ...child, childId: "late" };
      const list = vi.fn<RelatedThreadsTransport["list"]>();
      const detail = vi.fn<RelatedThreadsTransport["read"]>();
      let push!: (frame: RelatedThreadFollowFrame) => void;
      const store = new RelatedThreadsStore({
        list,
        read: detail,
        follow: (_req, cb) => {
          push = cb.onFrame;
          return () => {};
        },
      });
      const first = { ...scope, epoch: "e1", items: [child], nextCursor: "expired" };
      for (const item of [child, otherKind, otherParent]) {
        list.mockResolvedValueOnce({
          ...first,
          parentId: item.parentId,
          kind: item.kind,
          items: [item],
        });
        store.ensureLoaded(item.parentId, item.kind);
        await vi.waitFor(() =>
          expect(store.getCatalogSnapshot(item.parentId, item.kind).headRevision).toBe(1),
        );
      }
      const delayed = Promise.withResolvers<RelatedThreadReadResponse>();
      detail.mockReturnValueOnce(delayed.promise);
      const lookup = store.verifyReceiverOnDemand(scope.parentId, lateChild.childId);
      store.subscribeViewer(child, () => {});
      const oldWatch = push;
      const pending = Promise.withResolvers<RelatedThreadListResponse>();
      list
        .mockRejectedValueOnce(
          new RelatedThreadsApiError("epoch changed", "related-thread/stale-epoch"),
        )
        .mockReturnValueOnce(pending.promise);
      store.loadMoreCatalog(scope.parentId, scope.kind);
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(5));
      const state = () => store.getCatalogSnapshot(scope.parentId, scope.kind);
      const checkRevoked = () => {
        expect(store.findVerifiedChild(scope.parentId, scope.kind, child.childId)).toBeUndefined();
        expect(store.getKnownSummary(relatedThreadAddress(child))).toBeUndefined();
        expect(
          store.findVerifiedChild(otherKind.parentId, otherKind.kind, otherKind.childId),
        ).toEqual(otherKind);
        expect(
          store.findVerifiedChild(otherParent.parentId, otherParent.kind, otherParent.childId),
        ).toEqual(otherParent);
      };
      expect(state()).toMatchObject({
        status: "loading",
        items: [],
        epoch: null,
        nextCursor: null,
      });
      const oldFrame = { ...snapshot(["old turn"]), summary: child };
      oldWatch(oldFrame);
      checkRevoked();
      if (outcome === "denied head") {
        pending.reject(
          new RelatedThreadsApiError("parent hidden", "related-thread/parent-unavailable"),
        );
        await vi.waitFor(() =>
          expect(state()).toMatchObject({ status: "error", error: "parent hidden", items: [] }),
        );
      } else {
        const epoch = outcome === "same epoch reverified" ? "e1" : "e2";
        pending.resolve({ ...first, epoch, items: [freshChild], nextCursor: null });
        await vi.waitFor(() =>
          expect(state()).toMatchObject({ headRevision: 2, epoch, items: [freshChild] }),
        );
      }
      oldWatch(oldFrame);
      delayed.resolve({ ...read, ...scope, childId: lateChild.childId, summary: lateChild });
      await expect(lookup).rejects.toMatchObject({ code: "related-thread/stale-epoch" });
      expect(
        store.findVerifiedChild(scope.parentId, scope.kind, lateChild.childId),
      ).toBeUndefined();
      checkRevoked();
      expect(list).toHaveBeenCalledTimes(5);
      store.dispose();
    },
  );

  it.each(["live", "clean end", "HTTP only"] as const)(
    "renews only live summary producers after a same-epoch parent revalidation (%s)",
    async (mode) => {
      const scope = { hostId: target.hostId, parentId: target.parentId, kind: target.kind };
      const head = { ...scope, epoch: "e1", items: [read.summary], nextCursor: null };
      const list = vi
        .fn<RelatedThreadsTransport["list"]>()
        .mockResolvedValueOnce(head)
        .mockRejectedValueOnce(
          new RelatedThreadsApiError("archived", "related-thread/parent-unavailable"),
        )
        .mockResolvedValueOnce(head);
      const follow = vi.fn<RelatedThreadsTransport["follow"]>(() => () => {});
      const store = new RelatedThreadsStore({
        list,
        read: vi.fn(),
        follow,
        canStream: () => mode !== "HTTP only",
      });
      const state = () => store.getCatalogSnapshot(target.parentId, target.kind);
      const frame = (title: string) => ({
        ...snapshot([title]),
        summary: { ...read.summary, title },
      });
      store.ensureLoaded(target.parentId, target.kind);
      await vi.waitFor(() => expect(state().headRevision).toBe(1));
      if (mode !== "HTTP only") {
        store.subscribeViewer(target, () => {});
        const first = follow.mock.calls[0]![1];
        first.onFrame(frame("before archive"));
        if (mode === "clean end") first.onClose?.("end");
      }
      store.refreshCatalog(target.parentId, target.kind);
      await vi.waitFor(() => expect(state().status).toBe("error"));
      // A one-shot read can also start while the catalog proof is revoked.
      if (mode === "HTTP only") store.subscribeViewer(target, () => {});
      const old = follow.mock.calls[0]![1];
      store.refreshCatalog(target.parentId, target.kind);
      await vi.waitFor(() => expect(state().headRevision).toBe(2));
      if (mode !== "clean end") old.onFrame(frame("from the retired generation"));
      expect(state().items[0]).toEqual(read.summary);
      expect(store.getKnownSummary(relatedThreadAddress(target))).toEqual(read.summary);
      if (mode === "live") {
        expect(follow).toHaveBeenCalledTimes(2);
        follow.mock.calls[1]![1].onFrame(frame("updated after unarchive"));
        old.onFrame(frame("late"));
        const updated = { ...read.summary, title: "updated after unarchive" };
        expect(state().items[0]).toEqual(updated);
        expect(store.getKnownSummary(relatedThreadAddress(target))).toEqual(updated);
        expect(store.getViewerSnapshot(target).summary).toEqual(updated);
      } else {
        expect(follow).toHaveBeenCalledTimes(1);
      }
      store.dispose();
    },
  );

  it("preserves confirmed children across a matching first head and accepts a genuine new epoch on an existing watch", async () => {
    const scope = { hostId: "local", parentId: "p", kind: "subagent" as const };
    const child = { ...read.summary, ...scope, childId: "watched" };
    const offPage = { ...child, childId: "direct" };
    const list = vi.fn<RelatedThreadsTransport["list"]>();
    const detail = vi
      .fn<RelatedThreadsTransport["read"]>()
      .mockResolvedValueOnce({ ...read, ...scope, childId: offPage.childId, summary: offPage });
    let push!: (frame: RelatedThreadFollowFrame) => void;
    const follow = vi.fn<RelatedThreadsTransport["follow"]>((_req, cb) => {
      push = cb.onFrame;
      return () => {};
    });
    const store = new RelatedThreadsStore({ list, read: detail, follow });
    await expect(store.verifyReceiverOnDemand(scope.parentId, offPage.childId)).resolves.toEqual(
      offPage,
    );
    store.subscribeViewer(child, () => {});
    const frame = (epoch: string, title: string) => ({
      ...snapshot(["turn"]),
      epoch,
      summary: { ...child, title },
    });
    push(frame("e1", "first"));
    const head = { ...scope, epoch: "e1", items: [child], nextCursor: "page" };
    list.mockResolvedValueOnce(head);
    store.ensureLoaded(scope.parentId, scope.kind);
    const state = () => store.getCatalogSnapshot(scope.parentId, scope.kind);
    await vi.waitFor(() => expect(state().headRevision).toBe(1));
    expect(store.findVerifiedChild(scope.parentId, scope.kind, offPage.childId)).toEqual(offPage);
    push(frame("e1", "live after first head"));
    expect(state().items[0]?.title).toBe("live after first head");
    list
      .mockRejectedValueOnce(new RelatedThreadsApiError("expired", "related-thread/stale-epoch"))
      .mockResolvedValueOnce({ ...head, epoch: "e2", items: [] });
    store.loadMoreCatalog(scope.parentId, scope.kind);
    await vi.waitFor(() => expect(state().headRevision).toBe(2));
    expect(store.findVerifiedChild(scope.parentId, scope.kind, offPage.childId)).toBeUndefined();
    push(frame("e1", "late old frame"));
    expect(store.getKnownSummary(relatedThreadAddress(child))).toBeUndefined();
    push(frame("e2", "newly verified"));
    expect(store.getKnownSummary(relatedThreadAddress(child))?.title).toBe("newly verified");
    expect(follow).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it("evicts the old summary and rejects its in-flight receiver when its catalog scope is dropped", async () => {
    const scope = { hostId: "local", parentId: "p", kind: "subagent" as const };
    const child = { ...read.summary, ...scope };
    const list = vi
      .fn<RelatedThreadsTransport["list"]>()
      .mockResolvedValueOnce({ ...scope, epoch: "e1", items: [child], nextCursor: "page" });
    const delayed = Promise.withResolvers<RelatedThreadReadResponse>();
    const detail = vi.fn<RelatedThreadsTransport["read"]>().mockReturnValueOnce(delayed.promise);
    const store = new RelatedThreadsStore({ list, read: detail, follow: vi.fn() });
    store.ensureLoaded(scope.parentId, scope.kind);
    const state = () => store.getCatalogSnapshot(scope.parentId, scope.kind);
    await vi.waitFor(() => expect(state().headRevision).toBe(1));
    const lateChild = { ...child, childId: "delayed" };
    const pending = store.verifyReceiverOnDemand(scope.parentId, lateChild.childId);
    const oldPage = Promise.withResolvers<RelatedThreadListResponse>();
    list.mockReturnValueOnce(oldPage.promise);
    store.loadMoreCatalog(scope.parentId, scope.kind);
    store.handleReconnect(); // Release an unsubscribed catalog.
    expect(store.getKnownSummary(relatedThreadAddress(child))).toBeUndefined();
    const currentChild = { ...child, childId: "current" };
    list.mockResolvedValueOnce({ ...scope, epoch: "e2", items: [currentChild], nextCursor: null });
    store.ensureLoaded(scope.parentId, scope.kind);
    await vi.waitFor(() => expect(state().epoch).toBe("e2"));
    oldPage.resolve({ ...scope, epoch: "after-release", items: [child], nextCursor: null });
    delayed.resolve({ ...read, ...scope, childId: lateChild.childId, summary: lateChild });
    await expect(pending).rejects.toMatchObject({ code: "related-thread/stale-epoch" });
    expect(store.findVerifiedChild(scope.parentId, scope.kind, child.childId)).toBeUndefined();
    expect(state()).toMatchObject({ items: [currentChild], epoch: "e2" });
    expect(store.getKnownSummary(relatedThreadAddress(currentChild))).toEqual(currentChild);
    expect(list).toHaveBeenCalledTimes(3);
    store.dispose();
  });

  it("discards a cross-epoch append and ignores a superseded stale error after a verified rollback", async () => {
    const scope = { hostId: target.hostId, parentId: target.parentId, kind: target.kind };
    const first = { ...scope, epoch: "e1", items: [read.summary], nextCursor: "e1-page" };
    const list = vi.fn<RelatedThreadsTransport["list"]>();
    const store = new RelatedThreadsStore({ list, read: vi.fn(), follow: vi.fn() });
    const state = () => store.getCatalogSnapshot(scope.parentId, scope.kind);
    const second = {
      ...first,
      epoch: "e2",
      nextCursor: "e2-page",
      items: [{ ...read.summary, childId: "fresh" }],
    };
    list
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...second, items: [{ ...read.summary, childId: "not a head" }] })
      .mockResolvedValueOnce(second);
    store.ensureLoaded(scope.parentId, scope.kind);
    await vi.waitFor(() => expect(state().headRevision).toBe(1));
    store.loadMoreCatalog(scope.parentId, scope.kind);
    await vi.waitFor(() =>
      expect(state()).toMatchObject({ headRevision: 2, items: second.items, epoch: "e2" }),
    );
    expect(list.mock.calls[2]?.[0].cursor).toBeUndefined();
    expect(store.findVerifiedChild(scope.parentId, scope.kind, "not a head")).toBeUndefined();
    const stale = Promise.withResolvers<RelatedThreadListResponse>();
    list.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ ...first, nextCursor: null });
    store.loadMoreCatalog(scope.parentId, scope.kind);
    store.refreshCatalog(scope.parentId, scope.kind);
    await vi.waitFor(() =>
      expect(state()).toMatchObject({ headRevision: 3, items: first.items, epoch: "e1" }),
    );
    stale.reject(new RelatedThreadsApiError("delayed stale cursor", "related-thread/stale-epoch"));
    await Promise.resolve();
    expect(state()).toMatchObject({ headRevision: 3, items: first.items, epoch: "e1" });
    expect(store.findVerifiedChild(scope.parentId, scope.kind, "fresh")).toBeUndefined();
    expect(list).toHaveBeenCalledTimes(5);
    store.dispose();
  });

  it("distinguishes a confirmed non-child from an indeterminate read so a later refresh can retry", async () => {
    const verified = {
      ...read,
      kind: "subagent" as const,
      summary: { ...read.summary, kind: "subagent" as const },
    };
    const readPage = vi
      .fn<RelatedThreadsTransport["read"]>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(
        new RelatedThreadsApiError("wrong parent", "related-thread/relation-mismatch"),
      )
      .mockResolvedValueOnce(verified);
    const store = new RelatedThreadsStore({ list: vi.fn(), read: readPage, follow: vi.fn() });
    await expect(store.verifyReceiverOnDemand("p", "c")).rejects.toThrow("Failed to fetch");
    await expect(store.verifyReceiverOnDemand("p", "other")).resolves.toBeNull();
    await expect(store.verifyReceiverOnDemand("p", "c")).resolves.toEqual(verified.summary);
    readPage.mockResolvedValueOnce({
      ...verified,
      summary: { ...verified.summary, parentId: "elsewhere" },
    });
    await expect(store.verifyReceiverOnDemand("p", "foreign")).rejects.toMatchObject({
      code: "related-thread/stale-epoch",
    });
    store.dispose();
  });
});
