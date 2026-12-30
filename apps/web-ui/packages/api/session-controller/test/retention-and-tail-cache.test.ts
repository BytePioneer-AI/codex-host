import { Context } from "@deepseek-ai/cordis";
import { MessageId } from "@deepseek-ai/dsh-llm/brand";
import { SessionId, SessionSeq } from "@deepseek-ai/dsh-session/types";
import { describe, expect, it, vi } from "vitest";
import type {
  RemoteStream,
  RemoteStreamItem,
  RemoteStreamOptions,
} from "../../gateway/src/client/remote-stream.ts";
import type { SessionLiveEventEntry } from "../src/client/contract/events.ts";
import type { SessionRemotes } from "../src/client/sessions/remotes.ts";
import { ClientSessions } from "../src/client/sessions/service.ts";
import {
  extractTailTurns,
  SessionTailCache,
  TAIL_CACHE_STORE_NAME,
} from "../src/client/sessions/tail-cache.ts";

vi.mock("@deepseek-ai/dsh-api-gateway/client", () => import("../../gateway/src/client/index.ts"));

/** Minimal in-memory IDBFactory supporting open, upgrade, get, getAll, put, delete, and reload. */
function createFakeIndexedDB() {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();

  const makeRequest = <T>(exec: () => T): IDBRequest<T> => {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
      onerror: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
    } as unknown as IDBRequest<T>;
    queueMicrotask(() => {
      try {
        (req as { result: T }).result = exec();
        req.onsuccess?.call(req, new Event("success"));
      } catch (err) {
        (req as { error: DOMException | null }).error =
          err instanceof Error ? (err as unknown as DOMException) : new DOMException(String(err));
        req.onerror?.call(req, new Event("error"));
      }
    });
    return req;
  };

  const factory: IDBFactory = {
    open(name: string, _version?: number): IDBOpenDBRequest {
      let stores = databases.get(name);
      const isNew = stores === undefined;
      if (stores === undefined) {
        stores = new Map();
        databases.set(name, stores);
      }
      const dbStores = stores;
      const db = {
        name,
        version: 1,
        objectStoreNames: {
          contains: (storeName: string) => dbStores.has(storeName),
        } as DOMStringList,
        createObjectStore: (storeName: string) => {
          if (!dbStores.has(storeName)) dbStores.set(storeName, new Map());
          return {} as IDBObjectStore;
        },
        close: () => {},
        onversionchange: null,
        transaction(storeName: string, _mode?: IDBTransactionMode): IDBTransaction {
          const map = dbStores.get(storeName);
          if (map === undefined) throw new Error(`Missing object store ${storeName}`);
          const tx = {
            error: null as DOMException | null,
            oncomplete: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
            onerror: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
            onabort: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
            objectStore: () =>
              ({
                get: (key: string) => makeRequest(() => structuredClone(map.get(key))),
                getAll: () =>
                  makeRequest(() => [...map.values()].map((item) => structuredClone(item))),
                put: (value: { sessionId: string }) => {
                  const cloned = structuredClone(value);
                  map.set(cloned.sessionId, cloned);
                  return makeRequest(() => cloned.sessionId);
                },
                delete: (key: string) => {
                  map.delete(key);
                  return makeRequest(() => undefined);
                },
              }) as unknown as IDBObjectStore,
          } as unknown as IDBTransaction;
          queueMicrotask(() => {
            tx.oncomplete?.call(tx, new Event("complete"));
          });
          return tx;
        },
      } as unknown as IDBDatabase;

      const openReq = {
        result: db,
        error: null,
        onupgradeneeded: null as
          ((this: IDBOpenDBRequest, ev: IDBVersionChangeEvent) => unknown) | null,
        onsuccess: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
        onerror: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
        onblocked: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
      } as unknown as IDBOpenDBRequest;

      queueMicrotask(() => {
        if (isNew) {
          openReq.onupgradeneeded?.call(
            openReq,
            new Event("upgradeneeded") as IDBVersionChangeEvent,
          );
        }
        openReq.onsuccess?.call(openReq, new Event("success"));
      });
      return openReq;
    },
  } as unknown as IDBFactory;

  return {
    factory,
    persistedKeys(dbName: string): string[] {
      const store = databases.get(dbName)?.get(TAIL_CACHE_STORE_NAME);
      return store ? [...store.keys()] : [];
    },
  };
}

function turnEntries(turn: number, baseSeq: number, payload: string): SessionLiveEventEntry[] {
  return [
    {
      type: "event",
      event: { type: "turn/start", seq: SessionSeq(baseSeq), time: baseSeq, data: { turn } },
    },
    {
      type: "event",
      event: {
        type: "user/message",
        seq: SessionSeq(baseSeq + 1),
        time: baseSeq + 1,
        surfaceOp: "append",
        data: {
          id: MessageId(`u-${turn}`),
          role: "user",
          source: { kind: "user" },
          content: [{ type: "text", text: payload }],
        },
      } as unknown as SessionLiveEventEntry["event"],
    },
    {
      type: "event",
      event: {
        type: "turn/end",
        seq: SessionSeq(baseSeq + 2),
        time: baseSeq + 2,
        data: { turn, reason: { kind: "completed" } },
      },
    },
  ];
}

function createCatalogRemotes(options?: {
  readonly waitForOpen?: () => Promise<void>;
  readonly openRecords?: readonly unknown[];
}): SessionRemotes {
  return {
    $stream<Item>(streamOpts: RemoteStreamOptions<Item>): RemoteStream<Item> {
      const controller = new AbortController();
      const stream: Partial<RemoteStream<Item>> = {
        signal: controller.signal,
        async *[Symbol.asyncIterator]() {
          if (options?.waitForOpen) await options.waitForOpen();
          if (controller.signal.aborted) return;
          yield {
            generation: 1,
            signal: controller.signal,
            value: {
              type: "opened",
              cursor: (options?.openRecords?.length ?? 0) - 1,
              page: {
                records: options?.openRecords ?? [],
                hasMore: false,
                assistantStream: { revision: 0 },
              },
            },
            accept() {},
          } as RemoteStreamItem<Item>;
          await new Promise<void>((resolve) => {
            controller.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
        async dispose() {
          controller.abort();
        },
        restart() {},
      };
      void streamOpts;
      return stream as RemoteStream<Item>;
    },
    session: {
      list: async () => ({ ok: true, value: { items: [], nextCursor: null } }),
    },
  } as unknown as SessionRemotes;
}

describe("ClientSessions retention isolation", () => {
  it("hovering/retaining with backgroundWarm does NOT change sessions.list identity or emit notifications", async () => {
    const ctx = new Context();
    const s1 = SessionId("s-1");
    const s2 = SessionId("s-2");
    const sessions = new ClientSessions(ctx, createCatalogRemotes(), { tailCache: null });

    try {
      sessions.handleSessionAdded({
        sessionId: s1,
        title: "First",
        running: false,
        blank: false,
        updatedAt: 100,
      });
      sessions.handleSessionAdded({
        sessionId: s2,
        title: "Second",
        running: false,
        blank: false,
        updatedAt: 200,
      });

      const listBefore = sessions.list.getSnapshot();
      const idsBefore = listBefore.ids;
      const listListener = vi.fn();
      const offList = sessions.list.subscribe(listListener);
      const retainListener = vi.fn();
      const offRetain = sessions.retainInfo(s1).subscribe(retainListener);

      // Hover prewarm (`backgroundWarm`) must NOT replace sessions.list or sessions.list.ids.
      const warmRef = sessions.retain(s1, { source: "backgroundWarm" });
      expect(sessions.list.getSnapshot()).toBe(listBefore);
      expect(sessions.list.getSnapshot().ids).toBe(idsBefore);
      expect(listListener).not.toHaveBeenCalled();
      expect(sessions.retainInfo(s1).getSnapshot().referenceCount).toBe(1);
      expect(sessions.retainInfo(s1).getSnapshot().retainedBy.backgroundWarm).toBe(1);
      expect(sessions.retention.getSnapshot().get(s1)?.referenceCount).toBe(1);
      expect(retainListener).toHaveBeenCalledTimes(1);

      // Releasing the hover lease must also leave sessions.list untouched.
      warmRef.release();
      expect(sessions.list.getSnapshot()).toBe(listBefore);
      expect(sessions.list.getSnapshot().ids).toBe(idsBefore);
      expect(listListener).not.toHaveBeenCalled();
      expect(sessions.retainInfo(s1).getSnapshot().referenceCount).toBe(0);
      expect(sessions.retention.getSnapshot().has(s1)).toBe(false);
      expect(retainListener).toHaveBeenCalledTimes(2);

      // Switching mainView updates only the affected byId rows while keeping ids array stable.
      const mainRef = sessions.retain(s2, { source: "mainView" });
      expect(listListener).toHaveBeenCalledTimes(1);
      expect(sessions.list.getSnapshot().ids).toBe(idsBefore);
      expect(sessions.list.getSnapshot().byId[s2]?.retainedBy.mainView).toBe(1);
      expect(sessions.list.getSnapshot().byId[s1]).toBe(listBefore.byId[s1]);

      // Adding a backgroundWarm lease onto an already-selected mainView session still emits 0 list updates.
      const listWhileSelected = sessions.list.getSnapshot();
      const warmWhileSelected = sessions.retain(s2, { source: "backgroundWarm" });
      expect(sessions.list.getSnapshot()).toBe(listWhileSelected);
      expect(listListener).toHaveBeenCalledTimes(1);
      warmWhileSelected.release();
      expect(sessions.list.getSnapshot()).toBe(listWhileSelected);
      expect(listListener).toHaveBeenCalledTimes(1);

      mainRef.release();
      offList();
      offRetain();
    } finally {
      await ctx.fiber.dispose();
    }
  });
});

describe("SessionTailCache bounded IndexedDB LRU", () => {
  it("extracts only the last 2 durable turns and marks hasMore when earlier turns are trimmed", () => {
    const entries: SessionLiveEventEntry[] = [
      ...turnEntries(1, 0, "turn-1"),
      ...turnEntries(2, 10, "turn-2"),
      ...turnEntries(3, 20, "turn-3"),
    ];
    const extracted = extractTailTurns(entries, false, 2);
    expect(extracted).toBeDefined();
    expect(extracted?.hasMore).toBe(true);
    expect(extracted?.entries[0]?.event.seq).toBe(SessionSeq(10));
    expect(extracted?.entries).toHaveLength(6);
  });

  it("persists and restores tail snapshots across reload and enforces byte cap via LRU eviction", async () => {
    const fakeIdb = createFakeIndexedDB();
    let clock = 1_000;
    const dbName = "test-tail-cache-lru";
    const s1 = SessionId("lru-1");
    const s2 = SessionId("lru-2");
    const s3 = SessionId("lru-3");

    // Size each session tail so 2 fit comfortably under maxBytes, while a 3rd forces LRU eviction.
    const payload = "x".repeat(800);
    const cache = new SessionTailCache({
      dbName,
      indexedDB: fakeIdb.factory,
      maxBytes: 5_000,
      maxEntryBytes: 3_000,
      hotMemoryMaxBytes: 5_000,
      now: () => (clock += 10),
    });

    expect(await cache.put(s1, turnEntries(1, 0, payload), false)).toBe(true);
    expect(await cache.put(s2, turnEntries(1, 0, payload), false)).toBe(true);
    expect(cache.size).toBe(2);
    expect(cache.totalBytes).toBeLessThanOrEqual(5_000);

    // Touch s1 so s2 becomes the least recently used entry.
    const hit1 = cache.peek(s1);
    expect(hit1?.sessionId).toBe(s1);

    // Putting s3 exceeds maxBytes -> s2 (LRU) must be evicted while s1 and s3 survive!
    expect(await cache.put(s3, turnEntries(1, 0, payload), false)).toBe(true);
    expect(cache.totalBytes).toBeLessThanOrEqual(5_000);
    expect(cache.peek(s2)).toBeUndefined();
    expect(await cache.get(s2)).toBeUndefined();
    expect(cache.peek(s1)).toBeDefined();
    expect(cache.peek(s3)).toBeDefined();
    expect(fakeIdb.persistedKeys(dbName).sort()).toEqual([s1, s3]);
    cache.close();

    // Simulate page reload with a fresh SessionTailCache against the same IndexedDB.
    const reloaded = new SessionTailCache({
      dbName,
      indexedDB: fakeIdb.factory,
      maxBytes: 5_000,
      maxEntryBytes: 3_000,
      hotMemoryMaxBytes: 5_000,
      now: () => (clock += 10),
    });
    await reloaded.preload();
    expect(reloaded.peek(s1)?.entries).toHaveLength(3);
    expect(reloaded.peek(s3)?.entries).toHaveLength(3);
    expect(reloaded.peek(s2)).toBeUndefined();
    reloaded.close();
  });

  it("only warms tails from the confirmed Codex profile", async () => {
    const { factory: indexedDB } = createFakeIndexedDB();
    const id = SessionId("same-id");
    const open = (scope: string) => {
      vi.stubGlobal("__CODEXHOST_CODEX_HOME_SCOPE__", scope);
      return new SessionTailCache({ indexedDB });
    };
    try {
      const shared = open("shared");
      expect(await shared.put(id, turnEntries(1, 0, "private"), false)).toBe(true);
      shared.close();
      for (const scope of ["unknown", "a".repeat(32), "shared"]) {
        const cache = open(scope);
        await cache.preload();
        expect(cache.peek(id)?.sessionId).toBe(scope === "shared" ? id : undefined);
        cache.close();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("degrades cleanly when indexedDB is absent or throws SecurityError", async () => {
    const noIdb = new SessionTailCache({ indexedDB: null });
    expect(noIdb.isIndexedDbAvailable).toBe(false);
    const sid = SessionId("private-mode-session");
    await expect(noIdb.preload()).resolves.toBeUndefined();
    expect(await noIdb.put(sid, turnEntries(1, 0, "hello"), false)).toBe(true);
    expect(noIdb.peek(sid)?.entries).toHaveLength(3);
    await expect(noIdb.delete(sid)).resolves.toBeUndefined();
    expect(await noIdb.get(sid)).toBeUndefined();
    noIdb.close();

    const throwingFactory = {
      open: () => {
        throw new DOMException("SecurityError", "SecurityError");
      },
    } as unknown as IDBFactory;
    const blocked = new SessionTailCache({ indexedDB: throwingFactory });
    await expect(blocked.preload()).resolves.toBeUndefined();
    expect(blocked.isIndexedDbAvailable).toBe(false);
    expect(await blocked.put(sid, turnEntries(1, 0, "still works in ram"), false)).toBe(true);
    expect(blocked.peek(sid)?.entries).toHaveLength(3);
    blocked.close();
  });

  it("paints cached tail turns on Frame 0 before session/follow resolves, then reconciles authoritatively", async () => {
    const fakeIdb = createFakeIndexedDB();
    const sid = SessionId("peer-session-1");
    const cachedEntries = turnEntries(1, 0, "cached frame-0 turn");
    const liveEntries = [
      ...turnEntries(1, 0, "cached frame-0 turn"),
      ...turnEntries(2, 10, "fresh authoritative turn"),
    ];

    const seedCache = new SessionTailCache({
      dbName: "frame-0-test",
      indexedDB: fakeIdb.factory,
    });
    await seedCache.put(sid, cachedEntries, false);
    seedCache.close();

    let releaseFollow!: () => void;
    const followGate = new Promise<void>((resolve) => {
      releaseFollow = resolve;
    });

    const ctx = new Context();
    const runtimeCache = new SessionTailCache({
      dbName: "frame-0-test",
      indexedDB: fakeIdb.factory,
    });
    await runtimeCache.preload();
    const sessions = new ClientSessions(
      ctx,
      createCatalogRemotes({
        waitForOpen: () => followGate,
        openRecords: liveEntries,
      }),
      { tailCache: runtimeCache },
    );

    try {
      sessions.handleSessionAdded({
        sessionId: sid,
        title: "Remote Peer Thread",
        running: false,
        blank: false,
        updatedAt: 500,
      });

      const ref = sessions.retain(sid, { source: "mainView" });
      // Frame 0: cached tail entries are synchronously visible before session/follow returns!
      expect(ref.binding.session.getSnapshot().openState).toBe("loading");
      expect(ref.binding.eventSource.getSnapshot().entries).toHaveLength(3);

      // Authoritative live follow lands -> replaces eventSource cleanly with full live baseline.
      releaseFollow();
      await ref.ready;
      expect(ref.binding.session.getSnapshot().openState).toBe("open");
      expect(ref.binding.eventSource.getSnapshot().entries).toHaveLength(6);

      ref.release();
      // Removing the session prunes its tail cache entry too.
      sessions.handleSessionRemoved(sid);
      await Promise.resolve();
      expect(runtimeCache.peek(sid)).toBeUndefined();
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it("retainSnapshot reads live retention counts without allocating retainObservers entries", async () => {
    const ctx = new Context();
    const sessions = new ClientSessions(ctx, createCatalogRemotes({}));
    try {
      const sid = SessionId("snapshot-only-session");
      sessions.handleSessionAdded({
        sessionId: sid,
        title: "Snapshot Only",
        running: false,
        blank: false,
        updatedAt: 100,
      });

      const observers = (sessions as unknown as { retainObservers: Map<SessionId, unknown> })
        .retainObservers;
      expect(observers.size).toBe(0);
      expect(sessions.retainSnapshot(sid)).toEqual({ referenceCount: 0, retainedBy: {} });
      expect(observers.size).toBe(0);

      const ref = sessions.retain(sid, { source: "mainView" });
      await ref.ready;
      expect(sessions.retainSnapshot(sid)).toEqual({
        referenceCount: 1,
        retainedBy: { mainView: 1 },
      });
      expect(observers.size).toBe(0);

      ref.release();
      expect(sessions.retainSnapshot(sid)).toEqual({ referenceCount: 0, retainedBy: {} });
      expect(observers.size).toBe(0);
    } finally {
      await ctx.fiber.dispose();
    }
  });
});
