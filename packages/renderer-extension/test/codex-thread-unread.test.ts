// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopThreadUnreadSnapshot } from "@codexhost/shared-contracts";
import {
  createDesktopThreadUnreadWatcher,
  isNativeSidebarUnread,
} from "../src/codex-thread-unread.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  document.body.replaceChildren();
});

function fixture(options: { readerStyle?: "inline-markers" | "derived-set" } = {}) {
  let ready = true;
  let identity = "first-account";
  let snapshot: Record<string, string[]> = {
    local: ["absent-child", "internal"],
    remote: ["read"],
  };
  const stateListeners = new Set<() => void>();
  const scopeListeners = new Set<() => void>();
  const state = {
    identityKey: () => identity,
    isReady: () => ready,
    read: () => (ready ? snapshot : undefined),
    isUnread: (host: string, id: string) => snapshot[host]?.includes(id),
    subscribe({ listener }: { listener(): void }) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
  };
  const catalog = Symbol("native-sidebar-catalog");
  const markers = Symbol("native-markers");
  const unreadSet = Symbol("native-derived-unread-set");
  const live = Symbol("native-live-sidebar-unread");
  const entries = new Map([
    [
      "local:absent-child",
      { summary: { conversationId: "absent-child", hostId: "local", hasUnreadTurn: false } },
    ],
    ["local:read", { summary: { conversationId: "read", hostId: "local", hasUnreadTurn: false } }],
  ]);
  let liveUnread = new Map([
    ["local:internal", false],
    ["local:side-parent", true],
  ]);
  const get = (key: unknown, arg?: string) => {
    if (key === catalog) return { byKey: entries };
    if (key === markers)
      return new Map(Object.entries(snapshot).map(([host, ids]) => [host, new Set(ids)]));
    if (key === unreadSet) {
      const result = new Set<string>();
      for (const [entryKey, entry] of entries) {
        if (snapshot[entry.summary.hostId]?.includes(entry.summary.conversationId))
          result.add(entryKey);
      }
      return result;
    }
    if (key === live) return liveUnread.get(arg ?? "") ?? false;
    throw Error("Unknown native dependency");
  };
  // External native module boundary: mirrors Desktop's catalog/live-selector dispatch contract.
  interface NativeGet {
    (key: typeof catalog): { byKey: typeof entries };
    (key: typeof markers): Map<string, Set<string>>;
    (key: typeof unreadSet): Set<string>;
    (key: typeof live, id: string): boolean;
  }
  function nativeUnread(e: NativeGet, t: string, n = e(catalog).byKey.get(t) ?? null) {
    return n != null
      ? (e(markers)?.get(n.summary.hostId)?.has(n.summary.conversationId) ??
          n.summary.hasUnreadTurn)
      : e(live, t);
  }
  // Desktop 26.1212 precomputes the catalog unread set in a derived atom.
  function nativeUnreadSet(e: NativeGet, t: string) {
    return e(catalog).byKey.has(t) ? e(unreadSet).has(t) : e(live, t);
  }
  function nativeUnreadFactory(e: NativeGet) {
    const t = e(catalog).byKey;
    const n = e(unreadSet);
    return (r: string) => (t.has(r) ? n.has(r) : e(live, r));
  }
  // Desktop also exports a catalog-entry reader with the same marker dependencies.
  function nativeSummary(e: NativeGet, t: string) {
    const n = e(catalog).byKey.get(t);
    if (n == null) return null;
    const r =
      e(markers)?.get(n.summary.hostId)?.has(n.summary.conversationId) ?? n.summary.hasUnreadTurn;
    return n.summary.hasUnreadTurn === r
      ? n
      : { ...n, summary: { ...n.summary, hasUnreadTurn: r } };
  }
  function nativeSummarySet(e: NativeGet, t: string) {
    const n = e(catalog).byKey.get(t);
    if (n == null) return null;
    const r = e(unreadSet).has(t);
    return n.summary.hasUnreadTurn === r
      ? n
      : { ...n, summary: { ...n.summary, hasUnreadTurn: r } };
  }
  const activeUnread = options.readerStyle === "derived-set" ? nativeUnreadSet : nativeUnread;
  const scope = {
    node: { parent: null, familyBindings: new Map() },
    chain: [],
    scope: {},
    get,
    set() {},
    watch(observe: (value: { get: typeof get }) => void) {
      const refresh = () => observe({ get });
      scopeListeners.add(refresh);
      refresh();
      return () => scopeListeners.delete(refresh);
    },
  };
  const main = document.createElement("main");
  Object.defineProperty(main, "__reactFiber$native", {
    value: { memoizedState: { memoizedState: { current: scope }, next: null } },
  });
  document.body.append(main);
  const owner = {
    document,
    location: { href: "app://-/index.html" },
    __codexhostLoadedModulesV1: {
      documentUrl: "app://-/index.html",
      complete: true,
      urls: ["app://-/assets/loaded.js"],
    },
  } as unknown as Window;
  const callableProxy = new Proxy(function (_a: unknown, _b: unknown) {}, {
    get(target, property, receiver) {
      if (property === "length") throw new TypeError("RPC proxy does not support inspection");
      return Reflect.get(target, property, receiver);
    },
  });
  const imported = async () => ({
    state,
    callableProxy,
    arbitraryUnreadAlias: activeUnread,
    nativeUnreadFactory,
    nativeSummary,
    nativeSummarySet,
  });
  const watch = createDesktopThreadUnreadWatcher(owner, imported);
  const received: DesktopThreadUnreadSnapshot[] = [];
  const stop = watch(["absent-child", "read", "internal", "side-parent"], (value) =>
    received.push(value),
  );
  cleanups.push(stop);
  return {
    received,
    owner,
    state,
    nativeUnread,
    nativeUnreadSet,
    nativeUnreadFactory,
    nativeSummary,
    nativeSummarySet,
    callableProxy,
    imported,
    watch,
    stop,
    stateListeners,
    scopeListeners,
    change(saved: typeof snapshot, nextIdentity = identity) {
      snapshot = saved;
      identity = nextIdentity;
      for (const receive of [...stateListeners]) receive();
      for (const refresh of [...scopeListeners]) refresh();
    },
    unavailable() {
      ready = false;
      for (const receive of [...stateListeners]) receive();
    },
    available() {
      ready = true;
      for (const receive of [...stateListeners]) receive();
    },
    sideRead() {
      liveUnread = new Map(liveUnread).set("local:side-parent", false);
      for (const refresh of [...scopeListeners]) refresh();
    },
  };
}

it.each(["inline-markers", "derived-set"] as const)(
  "uses native sidebar semantics (%s) without mounted rows, follows reads, and isolates accounts and hosts",
  async (readerStyle) => {
    const f = fixture({ readerStyle });
    await new Promise((resolve) => setTimeout(resolve));
    expect(f.received.at(-1)).toEqual({
      "absent-child": true,
      read: false,
      internal: false,
      "side-parent": true,
    });
    expect(Object.isFrozen(f.received.at(-1))).toBe(true);
    f.sideRead();
    expect(f.received.at(-1)?.["side-parent"]).toBe(false);
    f.change({ local: [], remote: ["absent-child"] });
    expect(f.received.at(-1)?.["absent-child"]).toBe(false);
    f.unavailable();
    expect(Object.values(f.received.at(-1)!)).toEqual([null, null, null, null]);
    expect(f.scopeListeners.size).toBe(0);
    f.change({ local: ["read"] }, "second-account");
    f.available();
    expect(f.received.at(-1)).toMatchObject({ "absent-child": false, read: true });
    expect(f.scopeListeners.size).toBe(1);
    const count = f.received.length;
    f.stop();
    expect(f.stateListeners.size).toBe(0);
    expect(f.scopeListeners.size).toBe(0);
    f.change({ local: [] });
    expect(f.received).toHaveLength(count);
  },
);

it("does not attach native listeners after unloading during discovery or guess with missing bindings", async () => {
  const f = fixture();
  f.stop();
  await new Promise((resolve) => setTimeout(resolve));
  expect(f.stateListeners.size).toBe(0);
  expect(f.scopeListeners.size).toBe(0);
  const received: DesktopThreadUnreadSnapshot[] = [];
  const watch = createDesktopThreadUnreadWatcher(f.owner, async () => ({ state: f.state }));
  cleanups.push(watch(["absent-child"], (value) => received.push(value)));
  await new Promise((resolve) => setTimeout(resolve));
  expect(received).toEqual([{ "absent-child": null }]);
  expect(isNativeSidebarUnread(() => true)).toBe(false);
  expect(isNativeSidebarUnread(f.nativeSummary)).toBe(false);
  expect(isNativeSidebarUnread(f.nativeSummarySet)).toBe(false);
  expect(isNativeSidebarUnread(f.nativeUnreadFactory)).toBe(false);
  expect(isNativeSidebarUnread(f.callableProxy)).toBe(false);
  const sharedSetAndLive = new Function(
    "e",
    "t",
    "return e(catalog).byKey.has(t) ? e(shared).has(t) : e(shared, t);",
  );
  expect(sharedSetAndLive.length).toBe(2);
  expect(isNativeSidebarUnread(sharedSetAndLive)).toBe(false);
  let close = () => {};
  close = f.watch(["read"], (value) => {
    if (typeof value.read === "boolean") close();
  });
  cleanups.push(close);
  await new Promise((resolve) => setTimeout(resolve));
  expect(f.stateListeners.size).toBe(0);
  expect(f.scopeListeners.size).toBe(0);
});

it("retries transient cold-startup catalog races and late app-scope mounts with bounded backoff", async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    f.stop();
    await vi.runAllTimersAsync();

    // 1) Module catalog changes mid-discovery on first attempt, then stabilizes.
    let imports = 0;
    const owner = {
      document,
      location: { href: "app://-/index.html" },
      __codexhostLoadedModulesV1: {
        documentUrl: "app://-/index.html",
        complete: true,
        urls: ["app://-/assets/chunk-1.js"],
      },
    } as unknown as Window;
    const watchRace = createDesktopThreadUnreadWatcher(owner, async () => {
      imports += 1;
      if (imports <= 2) {
        (owner as unknown as Record<string, unknown>).__codexhostLoadedModulesV1 = {
          documentUrl: "app://-/index.html",
          complete: true,
          urls: ["app://-/assets/chunk-1.js", "app://-/assets/chunk-2.js"],
        };
      }
      return { state: f.state, arbitraryUnreadAlias: f.nativeUnread };
    });
    const raceReceived: DesktopThreadUnreadSnapshot[] = [];
    const stopRace = watchRace(["absent-child", "read"], (value) => raceReceived.push(value));
    cleanups.push(stopRace);
    await vi.advanceTimersByTimeAsync(0);
    expect(raceReceived).toEqual([{ "absent-child": null, read: null }]);
    await vi.advanceTimersByTimeAsync(150);
    expect(raceReceived.at(-1)).toEqual({ "absent-child": true, read: false });
    stopRace();

    // 2) Native services load before <main> mounts its app scope, then <main> mounts later.
    const main = document.querySelector("main")!;
    main.remove();
    const watchLateScope = createDesktopThreadUnreadWatcher(f.owner, f.imported);
    const scopeReceived: DesktopThreadUnreadSnapshot[] = [];
    const stopLateScope = watchLateScope(["absent-child", "read"], (value) =>
      scopeReceived.push(value),
    );
    cleanups.push(stopLateScope);
    await vi.advanceTimersByTimeAsync(0);
    expect(scopeReceived).toEqual([{ "absent-child": null, read: null }]);
    document.body.append(main);
    await vi.advanceTimersByTimeAsync(150);
    expect(scopeReceived.at(-1)).toEqual({ "absent-child": true, read: false });
    stopLateScope();

    // 3) Stopping a watch while a discovery or scope retry is pending cancels retries cleanly.
    let discoveryReady = false;
    const watchCancelDiscovery = createDesktopThreadUnreadWatcher(f.owner, async () =>
      discoveryReady ? { state: f.state, arbitraryUnreadAlias: f.nativeUnread } : {},
    );
    const cancelledDiscovery: DesktopThreadUnreadSnapshot[] = [];
    const stopCancelDiscovery = watchCancelDiscovery(["read"], (value) =>
      cancelledDiscovery.push(value),
    );
    cleanups.push(stopCancelDiscovery);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    stopCancelDiscovery();
    discoveryReady = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cancelledDiscovery).toEqual([{ read: null }]);
    expect(vi.getTimerCount()).toBe(0);
    expect(f.stateListeners.size).toBe(0);
    expect(f.scopeListeners.size).toBe(0);

    main.remove();
    const watchCancelScope = createDesktopThreadUnreadWatcher(f.owner, f.imported);
    const cancelledScope: DesktopThreadUnreadSnapshot[] = [];
    const stopCancelScope = watchCancelScope(["read"], (value) => cancelledScope.push(value));
    cleanups.push(stopCancelScope);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    stopCancelScope();
    document.body.append(main);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cancelledScope).toEqual([{ read: null }]);
    expect(vi.getTimerCount()).toBe(0);
    expect(f.stateListeners.size).toBe(0);
    expect(f.scopeListeners.size).toBe(0);

    // 4) Permanently missing services stop retrying after bounded backoff and clean up on stop().
    const watchStuck = createDesktopThreadUnreadWatcher(f.owner, async () => ({
      state: f.state,
    }));
    const stuckReceived: DesktopThreadUnreadSnapshot[] = [];
    const stopStuck = watchStuck(["read"], (value) => stuckReceived.push(value));
    cleanups.push(stopStuck);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stuckReceived).toEqual([{ read: null }]);
    expect(vi.getTimerCount()).toBe(0);
    expect(f.stateListeners.size).toBe(0);
    expect(f.scopeListeners.size).toBe(0);
    stopStuck();
  } finally {
    vi.useRealTimers();
  }
});
