// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopThreadUnreadSnapshot } from "@codexhost/shared-contracts";
import {
  createDesktopThreadUnreadWatcher,
  isNativeSidebarUnread,
} from "../src/codex-thread-unread.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  for (const stop of cleanups.splice(0)) stop();
  document.body.replaceChildren();
});

function fixture(catalogShape: "map" | "query" = "map") {
  let ready = true;
  let identity = "first-account";
  let executionHost = catalogShape === "query" ? "ssh-config-one" : undefined;
  let snapshot: Record<string, string[]> = {
    local: ["absent-child", "internal"],
    remote: ["read"],
  };
  const stateListeners = new Set<() => void>();
  const scopeListeners = new Set<() => void>();
  const state = {
    identityKey: () => identity,
    executionHostKey: () => executionHost,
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
  const live = Symbol("native-live-sidebar-unread");
  const entries = new Map([
    [
      "local:absent-child",
      { summary: { conversationId: "absent-child", hostId: "local", hasUnreadTurn: false } },
    ],
    ["local:read", { summary: { conversationId: "read", hostId: "local", hasUnreadTurn: false } }],
  ]);
  function projectCatalog() {
    return {
      keys: () => entries.keys(),
      has: (key: string) => entries.has(key),
      reference: (key: string) => {
        const entry = entries.get(key);
        return entry && { ...entry.summary };
      },
      get: (key: string) => {
        const entry = entries.get(key);
        return entry && { summary: { ...entry.summary } };
      },
    };
  }
  let byKey = catalogShape === "map" ? entries : projectCatalog();
  let liveUnread = new Map([
    ["local:internal", false],
    ["local:side-parent", true],
  ]);
  const get = (key: unknown, arg?: string) => {
    if (key === catalog) return { byKey };
    if (key === markers)
      return new Map(Object.entries(snapshot).map(([host, ids]) => [host, new Set(ids)]));
    if (key === live) return liveUnread.get(arg ?? "") ?? false;
    throw Error("Unknown native dependency");
  };
  // External native module boundary: mirrors Desktop's catalog/live-selector dispatch contract.
  interface NativeGet {
    (key: typeof catalog): { byKey: typeof byKey };
    (key: typeof markers): Map<string, Set<string>>;
    (key: typeof live, id: string): boolean;
  }
  function nativeUnread(e: NativeGet, t: string, n = e(catalog).byKey.get(t) ?? null) {
    return n != null
      ? (e(markers)?.get(n.summary.hostId)?.has(n.summary.conversationId) ??
          n.summary.hasUnreadTurn)
      : e(live, t);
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
  const imported = async () => ({ state, arbitraryUnreadAlias: nativeUnread, nativeSummary });
  const owned = { read: {} };
  const watch = createDesktopThreadUnreadWatcher(owner, imported, undefined, () => owned);
  const received: DesktopThreadUnreadSnapshot[] = [];
  const stop = watch(["absent-child", "read", "internal", "side-parent"], (value) =>
    received.push(value),
  );
  cleanups.push(stop);
  return {
    reprojectCatalog() {
      byKey = projectCatalog();
      for (const refresh of [...scopeListeners]) refresh();
    },
    setExecutionHost(key: string) {
      executionHost = key;
      for (const receive of [...stateListeners]) receive();
    },
    received,
    entries,
    owner,
    state,
    nativeUnread,
    nativeSummary,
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

it("uses native sidebar semantics without mounted rows, follows reads, and isolates accounts and hosts", async () => {
  const f = fixture();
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
});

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
  let close = () => {};
  close = f.watch(["read"], (value) => {
    if (typeof value.read === "boolean") close();
  });
  cleanups.push(close);
  await new Promise((resolve) => setTimeout(resolve));
  expect(f.stateListeners.size).toBe(0);
  expect(f.scopeListeners.size).toBe(0);
});

const catalogShapes = ["map", "query"] as const;
it.each(catalogShapes)("keeps SSH unread scoped (%s)", async (shape) => {
  const f = fixture(shape);
  const remote = "remote-ssh:fixture";
  const values: DesktopThreadUnreadSnapshot[] = [];
  const stop = f.watch(["read"], (value) => values.push(value), remote);
  cleanups.push(stop);
  await new Promise((r) => setTimeout(r));
  f.change({ [remote]: ["read"] });
  expect(values.at(-1)).toEqual({ read: null }); // same UUID is cataloged on local
  expect(f.received.at(-1)?.read).toBeNull();
  f.entries.set("local:read", {
    summary: { conversationId: "read", hostId: remote, hasUnreadTurn: true },
  });
  f.change({ local: [] }); // no persisted bucket yet
  expect(values.at(-1)).toEqual({ read: true });
  expect(f.received.at(-1)?.read).toBe(false);
  f.change({ local: [], [remote]: ["read"] });
  expect(f.received.at(-1)?.read).toBe(false);
  expect(values.at(-1)).toEqual({ read: true });
  f.change({ local: ["read"] }, "another-account");
  expect(values.at(-1)).toEqual({ read: null });
  f.change({ [remote]: [] }, "another-account");
  expect(values.at(-1)).toEqual({ read: shape === "query" ? false : null });
  f.entries.set("local:read", {
    summary: { conversationId: "read", hostId: remote, hasUnreadTurn: false },
  });
  f.change({ [remote]: [] });
  expect(values.at(-1)).toEqual({ read: false });
  f.entries.delete("local:read");
  f.change({ [remote]: ["read"] }); // internal/live fallback has no evidence of SSH ownership
  expect(values.at(-1)).toEqual({ read: null });
  stop();
  const n = values.length;
  f.change({ [remote]: ["read"] });
  expect(values).toHaveLength(n);
});

it.each(catalogShapes)("clears old SSH unread (%s)", async (shape) => {
  vi.useFakeTimers();
  const f = fixture(shape);
  const host = "remote-ssh:fixture";
  let connection: object | null = {};
  let verified: object | null = null;
  const owned = { read: {} };
  const watch = createDesktopThreadUnreadWatcher(
    f.owner,
    f.imported,
    () => connection,
    (_host, current) => (current === verified ? owned : undefined),
  );
  const values: DesktopThreadUnreadSnapshot[] = [];
  const attach = () => {
    const stop = watch(["read"], (value) => values.push(value), host);
    cleanups.push(stop);
    return stop;
  };
  const summary = { conversationId: "read", hostId: host, hasUnreadTurn: true };
  f.entries.set("local:read", { summary });
  f.change({ [host]: ["read"] });
  let stop = attach();
  await vi.advanceTimersByTimeAsync(0);
  expect(values.at(-1)).toEqual({ read: true });
  connection = null;
  await vi.advanceTimersByTimeAsync(1000);
  expect(values.at(-1)).toEqual({ read: null });
  connection = {};
  await vi.advanceTimersByTimeAsync(1000);
  expect(values.at(-1)).toEqual({ read: null });
  f.change({ [host]: ["read", "another-thread"] });
  expect(values.at(-1)).toEqual({ read: null });
  verified = connection;
  f.entries.set("local:read", { summary: { ...summary } });
  f.change({ [host]: ["read"] });
  expect(values.at(-1)).toEqual({ read: true });
  stop();
  f.change({ local: [] }, "another-account");
  stop = attach();
  await vi.advanceTimersByTimeAsync(0);
  expect(values.at(-1)).toEqual({ read: null });
  f.entries.set("local:read", { summary: { ...summary, hasUnreadTurn: false } });
  f.change(shape === "query" ? { [host]: [] } : { local: [] });
  expect(values.at(-1)).toEqual({ read: false });
  stop();
});

it.each([false, true])(
  "rejects older directory entries when a replacement watch requests new IDs (added in place: %s)",
  async (addedInPlace) => {
    vi.useFakeTimers();
    const f = fixture();
    const host = "remote-ssh:fixture";
    let connection = {};
    const watch = createDesktopThreadUnreadWatcher(f.owner, f.imported, () => connection);
    const initial: DesktopThreadUnreadSnapshot[] = [];
    const values: DesktopThreadUnreadSnapshot[] = [];
    const entry = (hasUnreadTurn: boolean) => ({
      summary: { conversationId: "sibling", hostId: host, hasUnreadTurn },
    });
    if (!addedInPlace) f.entries.set("local:sibling", entry(true));
    f.entries.set("local:read", {
      summary: { conversationId: "read", hostId: host, hasUnreadTurn: true },
    });
    const stop = watch(
      [addedInPlace ? "read" : "not-in-catalog"],
      (value) => initial.push(value),
      host,
    );
    cleanups.push(stop);
    await vi.advanceTimersByTimeAsync(0);
    expect(initial.at(-1)).toEqual(addedInPlace ? { read: true } : { "not-in-catalog": null });
    if (addedInPlace) f.entries.set("local:sibling", entry(true));
    stop();

    connection = {};
    cleanups.push(watch(["sibling"], (value) => values.push(value), host));
    await vi.advanceTimersByTimeAsync(0);
    expect(values.at(-1)).toEqual({ sibling: null });
    f.entries.set("local:sibling", entry(false));
    f.change({ local: [] });
    expect(values.at(-1)).toEqual({ sibling: false });
  },
);

it("does not revive old unread on reprojection and waits for the replacement SSH route to own the thread", async () => {
  vi.useFakeTimers();
  const f = fixture("query");
  const host = "remote-ssh:fixture";
  let connection: object | null = {};
  let verified = connection;
  let nodes: Record<string, unknown> = { read: {} };
  const saved = { [host]: ["read"] };
  const values: DesktopThreadUnreadSnapshot[] = [];
  f.entries.set("local:read", {
    summary: { conversationId: "read", hostId: host, hasUnreadTurn: true },
  });
  f.reprojectCatalog();
  f.change(saved);
  const watch = createDesktopThreadUnreadWatcher(
    f.owner,
    f.imported,
    () => connection,
    (_host, current) => (current === verified ? nodes : undefined),
  );
  cleanups.push(watch(["read"], (value) => values.push(value), host));
  await vi.advanceTimersByTimeAsync(0);
  expect(values.at(-1)).toEqual({ read: true });

  connection = null;
  await vi.advanceTimersByTimeAsync(1000);
  expect(values.at(-1)).toEqual({ read: null });
  connection = {};
  await vi.advanceTimersByTimeAsync(1000);
  f.reprojectCatalog();
  expect(values.at(-1)).toEqual({ read: null });
  f.change({ [host]: ["read", "sibling"] });
  expect(values.at(-1)).toEqual({ read: null });

  f.change(saved);
  verified = connection;
  nodes = { sibling: {} };
  await vi.advanceTimersByTimeAsync(1000);
  expect(values.at(-1)).toEqual({ read: null });
  nodes = { read: {} };
  await vi.advanceTimersByTimeAsync(1000);
  // A same-config reconnect can reuse the native markers once the new route proves ownership.
  expect(values.at(-1)).toEqual({ read: true });
});

it.each(["account", "host"] as const)(
  "requires new native markers after a %s change",
  async (kind) => {
    const f = fixture("query");
    const host = "remote-ssh:fixture";
    const saved = { [host]: ["read"] };
    const values: DesktopThreadUnreadSnapshot[] = [];
    f.entries.set("local:read", {
      summary: { conversationId: "read", hostId: host, hasUnreadTurn: true },
    });
    f.change(saved);
    const conn = {};
    const owned = { read: {} };
    const watch = createDesktopThreadUnreadWatcher(
      f.owner,
      f.imported,
      () => conn,
      () => owned,
    );
    cleanups.push(watch(["read"], (value) => values.push(value), host));
    await new Promise((resolve) => setTimeout(resolve));
    expect(values.at(-1)).toEqual({ read: true });

    if (kind === "account") f.change(saved, "account-two");
    else f.setExecutionHost("ssh-config-two");
    f.reprojectCatalog();
    expect(values.at(-1)).toEqual({ read: null });
    f.change({ ...saved });
    expect(values.at(-1)).toEqual({ read: null });
    f.change({ [host]: [] });
    expect(values.at(-1)).toEqual({ read: false });
  },
);
