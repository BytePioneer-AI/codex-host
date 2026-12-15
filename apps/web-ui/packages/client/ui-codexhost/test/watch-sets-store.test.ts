import { describe, expect, it, vi } from "vitest";
import type {
  WatchSetDeliveryState,
  WatchSetProgress,
  WatchSetsListResponse,
} from "@codexhost/shared-contracts";
import { parseWatchSetsChangedEvent } from "../src/client/watch-sets/watch-sets-api.ts";
import {
  bindWatchSetsReconnect,
  isEligibleWatchSetThread,
  isTerminalWatchSet,
  WatchSetsStore,
  type WatchSetsReconnectConnection,
  type WatchSetsTransport,
} from "../src/client/watch-sets/watch-sets-store.ts";

function makeWave(watchSetId: string, overrides: Partial<WatchSetProgress> = {}): WatchSetProgress {
  return {
    watchSetId,
    revision: 1,
    members: [
      {
        threadId: "child-1",
        label: "Worker 1",
        state: "running",
        lastObservedAt: null,
        startedAt: 1_000,
      },
    ],
    completedCount: 0,
    startedAt: 1_000,
    updatedAt: 2_000,
    deliveryState: "watching",
    ...overrides,
  };
}

function makeResponse(
  threadId: string,
  watchSets: WatchSetProgress[],
  hostId = "local",
): WatchSetsListResponse {
  return { hostId, threadId, watchSets };
}

describe("WatchSetsStore", () => {
  it("merges watch sets monotonically by (revision, updatedAt) and sorts active-first by updatedAt desc", async () => {
    const responses: WatchSetsListResponse[] = [
      makeResponse("parent-1", [
        makeWave("ws-term", {
          revision: 2,
          updatedAt: 9_000,
          deliveryState: "settled",
          completedCount: 1,
        }),
        makeWave("ws-active", {
          revision: 3,
          updatedAt: 5_000,
          deliveryState: "watching",
          completedCount: 1,
        }),
      ]),
      // Stale older revision for ws-active + newer active wave ws-active-2
      makeResponse("parent-1", [
        makeWave("ws-active", {
          revision: 2,
          updatedAt: 8_000,
          deliveryState: "watching",
          completedCount: 0,
        }),
        makeWave("ws-active-2", {
          revision: 1,
          updatedAt: 7_000,
          deliveryState: "inFlight",
        }),
        makeWave("ws-term", {
          revision: 2,
          updatedAt: 8_500,
          deliveryState: "settled",
          completedCount: 1,
        }),
      ]),
      // Same revision with newer updatedAt updates in-place
      makeResponse("parent-1", [
        makeWave("ws-active", {
          revision: 3,
          updatedAt: 6_500,
          deliveryState: "watching",
          completedCount: 1,
        }),
      ]),
    ];

    const list = vi.fn<WatchSetsTransport["list"]>(async () => responses.shift()!);
    const store = new WatchSetsStore({ list });
    const unsub = store.subscribe("parent-1", () => {});

    store.ensureLoaded("parent-1");
    await vi.waitFor(() => expect(store.getSnapshot("parent-1").status).toBe("ready"));
    expect(store.getSnapshot("parent-1").visibleWatchSets.map((w) => w.watchSetId)).toEqual([
      "ws-active",
      "ws-term",
    ]);

    store.refresh("parent-1");
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    const afterStale = store.getSnapshot("parent-1").visibleWatchSets;
    // Active waves come first sorted by updatedAt desc; ws-active must NOT regress from rev 3 -> rev 2.
    expect(afterStale.map((w) => w.watchSetId)).toEqual(["ws-active-2", "ws-active", "ws-term"]);
    expect(afterStale.find((w) => w.watchSetId === "ws-active")?.revision).toBe(3);
    expect(afterStale.find((w) => w.watchSetId === "ws-active")?.completedCount).toBe(1);
    expect(afterStale.find((w) => w.watchSetId === "ws-term")?.updatedAt).toBe(9_000);

    store.refresh("parent-1");
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    expect(store.getSnapshot("parent-1").visibleWatchSets).toHaveLength(1);
    expect(store.getSnapshot("parent-1").visibleWatchSets[0]?.updatedAt).toBe(6_500);

    unsub();
    store.dispose();
  });

  it("ignores late superseded responses, mismatched threadId responses, and isolates changed events", async () => {
    const first = Promise.withResolvers<WatchSetsListResponse>();
    const second = Promise.withResolvers<WatchSetsListResponse>();
    const signals: Array<AbortSignal | undefined> = [];
    const list = vi
      .fn<WatchSetsTransport["list"]>()
      .mockImplementationOnce((_req, signal) => {
        signals.push(signal);
        return first.promise;
      })
      .mockImplementationOnce((_req, signal) => {
        signals.push(signal);
        return second.promise;
      })
      .mockResolvedValueOnce(
        // Mismatched threadId payload must be rejected
        makeResponse("parent-other", [makeWave("ws-foreign", { revision: 99 })]),
      );

    const store = new WatchSetsStore({ list });
    const unsubA = store.subscribe("parent-a", () => {});

    store.ensureLoaded("parent-a");
    // Force a newer request via handleReconnect while first is still in flight
    store.handleReconnect();
    expect(signals[0]?.aborted).toBe(true);

    // Resolve the second (current) request first
    second.resolve(makeResponse("parent-a", [makeWave("ws-fresh", { revision: 2 })]));
    await vi.waitFor(() =>
      expect(store.getSnapshot("parent-a").visibleWatchSets[0]?.watchSetId).toBe("ws-fresh"),
    );

    // Late arrival of the superseded first request must NOT overwrite parent-a
    first.resolve(makeResponse("parent-a", [makeWave("ws-stale", { revision: 10 })]));
    await Promise.resolve();
    expect(store.getSnapshot("parent-a").visibleWatchSets.map((w) => w.watchSetId)).toEqual([
      "ws-fresh",
    ]);

    // Subscribe parent-b and emit server changed for parent-b only; mismatched threadId response must be dropped
    const unsubB = store.subscribe("parent-b", () => {});
    store.handleServerChanged({ threadId: "parent-b" });
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    expect(store.getSnapshot("parent-b").visibleWatchSets).toEqual([]);
    expect(store.getSnapshot("parent-a").visibleWatchSets.map((w) => w.watchSetId)).toEqual([
      "ws-fresh",
    ]);

    unsubA();
    unsubB();
    store.dispose();
  });

  it("coalesces bursts during in-flight refresh and refreshes subscribed buckets on reconnect & visibilitychange", async () => {
    const first = Promise.withResolvers<WatchSetsListResponse>();
    const list = vi
      .fn<WatchSetsTransport["list"]>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(makeResponse("parent-1", [makeWave("ws-1", { revision: 2 })]));

    const store = new WatchSetsStore({ list });
    const unsub1 = store.subscribe("parent-1", () => {});
    const unsub2 = store.subscribe("parent-2", () => {});
    unsub2(); // parent-2 becomes unsubscribed

    store.ensureLoaded("parent-1");
    expect(list).toHaveBeenCalledTimes(1);

    // Multiple events while request #1 is in flight coalesce into a single follow-up refresh
    store.handleServerChanged({ threadId: "parent-1" });
    store.handleServerChanged({ threadId: "parent-1" });
    store.handleVisibilityChange(true);
    expect(list).toHaveBeenCalledTimes(1);

    first.resolve(makeResponse("parent-1", [makeWave("ws-1", { revision: 1 })]));
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(store.getSnapshot("parent-1").visibleWatchSets[0]?.revision).toBe(2);

    // Visibility hidden is a no-op; visible refreshes subscribed bucket only
    store.handleVisibilityChange(false);
    expect(list).toHaveBeenCalledTimes(2);
    store.handleVisibilityChange(true);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    expect(list).toHaveBeenLastCalledWith(
      { hostId: "local", threadId: "parent-1" },
      expect.any(AbortSignal),
    );

    // Reconnect retires unsubscribed parent-2 and refreshes subscribed parent-1
    store.handleReconnect();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(4));
    expect(list).toHaveBeenLastCalledWith(
      { hostId: "local", threadId: "parent-1" },
      expect.any(AbortSignal),
    );

    unsub1();
    store.dispose();
  });

  it("skips draft, web-remote, and readonly session ids with zero RPCs", () => {
    const list = vi.fn<WatchSetsTransport["list"]>();
    const store = new WatchSetsStore({ list });

    for (const id of ["", "draft-abc", "web-remote:peer-1:t1", "readonly:t1"]) {
      expect(isEligibleWatchSetThread(id)).toBe(false);
      const unsub = store.subscribe(id, () => {});
      store.ensureLoaded(id);
      store.refresh(id);
      store.handleServerChanged({ threadId: id });
      expect(store.getSnapshot(id).visibleWatchSets).toEqual([]);
      unsub();
    }

    expect(list).not.toHaveBeenCalled();
    store.dispose();
  });

  it("allows dismissing terminal watch sets at their revision, blocks dismissing active waves, and re-shows on revision bump", async () => {
    const terminalStates: WatchSetDeliveryState[] = [
      "settled",
      "delivered",
      "revoked",
      "undeliverable",
      "deliveryUnknown",
    ];
    for (const state of terminalStates) {
      expect(isTerminalWatchSet({ deliveryState: state })).toBe(true);
    }
    for (const state of ["watching", "pendingDelivery", "inFlight"] as const) {
      expect(isTerminalWatchSet({ deliveryState: state })).toBe(false);
    }

    const list = vi
      .fn<WatchSetsTransport["list"]>()
      .mockResolvedValueOnce(
        makeResponse("parent-1", [
          makeWave("ws-active", { revision: 1, deliveryState: "watching" }),
          makeWave("ws-done", { revision: 3, deliveryState: "delivered", completedCount: 1 }),
        ]),
      )
      .mockResolvedValueOnce(
        makeResponse("parent-1", [
          makeWave("ws-active", { revision: 1, deliveryState: "watching" }),
          makeWave("ws-done", { revision: 3, deliveryState: "delivered", completedCount: 1 }),
        ]),
      )
      .mockResolvedValueOnce(
        makeResponse("parent-1", [
          makeWave("ws-active", { revision: 1, deliveryState: "watching" }),
          makeWave("ws-done", { revision: 4, deliveryState: "settled", completedCount: 1 }),
        ]),
      );

    const store = new WatchSetsStore({ list });
    const unsub = store.subscribe("parent-1", () => {});
    store.ensureLoaded("parent-1");
    await vi.waitFor(() => expect(store.getSnapshot("parent-1").visibleWatchSets).toHaveLength(2));

    // Active wave cannot be dismissed
    expect(store.dismiss("parent-1", "ws-active")).toBe(false);
    expect(store.getSnapshot("parent-1").visibleWatchSets).toHaveLength(2);

    // Terminal wave can be dismissed
    expect(store.dismiss("parent-1", "ws-done")).toBe(true);
    expect(store.getSnapshot("parent-1").visibleWatchSets.map((w) => w.watchSetId)).toEqual([
      "ws-active",
    ]);

    // Refresh returning the same revision keeps it dismissed
    store.refresh("parent-1");
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(store.getSnapshot("parent-1").visibleWatchSets.map((w) => w.watchSetId)).toEqual([
      "ws-active",
    ]);

    // Revision increment resurfaces the wave
    store.refresh("parent-1");
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    expect(store.getSnapshot("parent-1").visibleWatchSets.map((w) => w.watchSetId)).toEqual([
      "ws-active",
      "ws-done",
    ]);

    unsub();
    store.dispose();
  });

  it("keeps completed waves hidden through delivery but resurfaces delivery problems", async () => {
    const completed = (id: string, deliveryState: WatchSetDeliveryState, revision: number) =>
      makeWave(id, {
        revision,
        deliveryState,
        completedCount: 1,
        members: [{ threadId: id, label: "Worker", state: "completed", lastObservedAt: null }],
      });
    const list = vi
      .fn<WatchSetsTransport["list"]>()
      .mockResolvedValueOnce(
        makeResponse("parent", [
          completed("a", "pendingDelivery", 1),
          completed("b", "inFlight", 1),
          makeWave("active"),
        ]),
      )
      .mockResolvedValueOnce(
        makeResponse("parent", [completed("a", "inFlight", 2), completed("b", "undeliverable", 2)]),
      )
      .mockResolvedValueOnce(makeResponse("parent", [completed("a", "delivered", 3)]));
    const store = new WatchSetsStore({ list });
    const snapshot = () => store.getSnapshot("parent");
    const visible = () => snapshot().visibleWatchSets.map((ws) => ws.watchSetId);
    store.ensureLoaded("parent");
    await vi.waitFor(() => expect(visible()).toHaveLength(3));
    expect(store.dismiss("parent", ["a", "b", "active"])).toBe(true);
    expect(visible()).toEqual(["active"]);
    store.refresh("parent");
    await vi.waitFor(() => expect(visible()).toEqual(["b"]));
    store.refresh("parent");
    await vi.waitFor(() => expect(snapshot().watchSets[0]?.deliveryState).toBe("delivered"));
    expect(visible()).toEqual([]);
    store.dispose();
  });

  it("retries a failed refresh when returning to a thread with cached progress", async () => {
    const list = vi
      .fn<WatchSetsTransport["list"]>()
      .mockResolvedValueOnce(makeResponse("parent-1", [makeWave("ws-1")]))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(makeResponse("parent-1", [makeWave("ws-1", { revision: 2 })]));
    const store = new WatchSetsStore({ list });
    const unsub = store.subscribe("parent-1", () => {});
    store.ensureLoaded("parent-1");
    await vi.waitFor(() => expect(store.getSnapshot("parent-1").status).toBe("ready"));

    store.refresh("parent-1");
    await vi.waitFor(() => expect(store.getSnapshot("parent-1").error).toBe("offline"));
    expect(store.getSnapshot("parent-1").visibleWatchSets[0]?.revision).toBe(1);
    unsub();

    store.subscribe("parent-1", () => {});
    store.ensureLoaded("parent-1");
    await vi.waitFor(() =>
      expect(store.getSnapshot("parent-1").visibleWatchSets[0]?.revision).toBe(2),
    );
    expect(store.getSnapshot("parent-1").status).toBe("ready");
    expect(store.getSnapshot("parent-1").error).toBeUndefined();
    store.dispose();
  });

  it("marks bucket stale when a pending refresh completes with zero listeners so re-mounting re-fetches", async () => {
    const first = Promise.withResolvers<WatchSetsListResponse>();
    const list = vi
      .fn<WatchSetsTransport["list"]>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(makeResponse("parent-1", [makeWave("ws-1", { revision: 2 })]));

    const store = new WatchSetsStore({ list });
    const unsub1 = store.subscribe("parent-1", () => {});
    store.ensureLoaded("parent-1");
    expect(list).toHaveBeenCalledTimes(1);

    // Server change arrives while in-flight, then user switches away before request #1 settles
    store.handleServerChanged({ threadId: "parent-1" });
    unsub1();

    first.resolve(makeResponse("parent-1", [makeWave("ws-1", { revision: 1 })]));
    await Promise.resolve();
    await Promise.resolve();
    // Should not fetch eagerly while unsubscribed
    expect(list).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot("parent-1").visibleWatchSets[0]?.revision).toBe(1);

    // Switching back to the thread must see stale=true and fetch fresh revision 2
    const unsub2 = store.subscribe("parent-1", () => {});
    store.ensureLoaded("parent-1");
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(store.getSnapshot("parent-1").visibleWatchSets[0]?.revision).toBe(2);

    unsub2();
    store.dispose();
  });

  it("binds reconnect to connection.generation increments even without connection/reset and deduplicates shared generations", () => {
    let gen: { id: number } | undefined = { id: 1 };
    let connState: string | undefined = "connected";
    const genListeners = new Set<() => void>();
    const stateListeners = new Set<() => void>();
    const resetListeners = new Set<() => void>();

    const connection: WatchSetsReconnectConnection = {
      generation: {
        getSnapshot: () => gen,
        subscribe: (listener) => {
          genListeners.add(listener);
          return () => genListeners.delete(listener);
        },
      },
      state: {
        getSnapshot: () => connState,
        subscribe: (listener) => {
          stateListeners.add(listener);
          return () => stateListeners.delete(listener);
        },
      },
    };
    const emitGen = () => {
      for (const l of genListeners) l();
    };
    const emitState = () => {
      for (const l of stateListeners) l();
    };
    const emitReset = () => {
      for (const l of resetListeners) l();
    };

    const handleReconnect = vi.fn();
    const dispose = bindWatchSetsReconnect(
      { handleReconnect },
      {
        connection,
        onConnectionReset: (listener) => {
          resetListeners.add(listener);
          return () => resetListeners.delete(listener);
        },
      },
    );

    // Disconnect clears generation -> must not trigger reconnect
    connState = "reconnecting";
    gen = undefined;
    emitState();
    emitGen();
    expect(handleReconnect).toHaveBeenCalledTimes(0);

    // Reconnect establishes generation 2 WITHOUT emitting connection/reset
    connState = "connected";
    emitState();
    gen = { id: 2 };
    emitGen();
    expect(handleReconnect).toHaveBeenCalledTimes(1);

    // A connection/reset emitted for the same generation 2 is deduplicated
    emitReset();
    expect(handleReconnect).toHaveBeenCalledTimes(1);

    // Disconnect & reconnect with generation 3 + connection/reset triggers once
    connState = "reconnecting";
    gen = undefined;
    emitState();
    emitGen();
    connState = "connected";
    emitState();
    gen = { id: 3 };
    emitGen();
    emitReset();
    expect(handleReconnect).toHaveBeenCalledTimes(2);

    // Disposed binding ignores further events
    dispose();
    gen = { id: 4 };
    emitGen();
    emitReset();
    expect(handleReconnect).toHaveBeenCalledTimes(2);
  });

  it("parses valid watch-sets changed events and rejects malformed payloads", () => {
    expect(parseWatchSetsChangedEvent(undefined)).toEqual({});
    expect(parseWatchSetsChangedEvent({})).toEqual({});
    expect(parseWatchSetsChangedEvent({ threadId: "parent-1" })).toEqual({ threadId: "parent-1" });
    expect(parseWatchSetsChangedEvent({ threadId: "" })).toBeUndefined();
    expect(parseWatchSetsChangedEvent({ threadId: 123 })).toBeUndefined();
  });
});
