// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  threadTreeSnapshotSchema,
  type ThreadTreeSnapshot,
  type DesktopThreadUnreadSnapshot,
} from "@codexhost/shared-contracts";
import { createSshTreeWatches } from "../src/ssh-tree-watches.js";
import {
  createDesktopThreadUnreadWatcher,
  isNativeSidebarUnread,
} from "../src/codex-thread-unread.js";

const cleanups: Array<() => void> = [];
const sshHost = "remote-ssh:fixture";
afterEach(() => {
  vi.useRealTimers();
  for (const stop of cleanups.splice(0)) stop();
  document.body.replaceChildren();
});

function fixture(catalogShape: "map" | "query" = "map") {
  let ready = true;
  let identity = "first-account";
  let executionHost = "ssh-config-one";
  let configuredHost = executionHost;
  let markerAccount = identity;
  let markerHost = executionHost;
  let snapshot: Record<string, string[]> = {
    local: ["absent-child", "internal"],
    remote: ["read"],
  };
  const stateListeners = new Set<() => void>();
  const scopeListeners = new Set<() => void>();
  const state = {
    identityKey: () => identity,
    isHostBacked: () => true,
    executionHostKey: () => executionHost,
    forHost(host: string) {
      const account = identity;
      const key = executionHost;
      const current = () =>
        ready &&
        identity === account &&
        markerAccount === account &&
        executionHost === key &&
        markerHost === key &&
        Array.isArray(snapshot[host]);
      return {
        isReady: current,
        has: (id: string) => (current() ? snapshot[host]?.includes(id) : undefined),
      };
    },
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
  const getExecutionHostKeys = vi.fn<() => Promise<Record<string, string>>>(async () => ({
    [sshHost]: configuredHost,
  }));
  const appServices = {
    executionHosts: () => {},
    remoteConnections: () => {},
    threadReadState: Object.assign(() => {}, { getExecutionHostKeys }),
  };
  const imported = async () => ({
    state,
    appServices,
    arbitraryUnreadAlias: nativeUnread,
    nativeSummary,
  });
  const watch = createDesktopThreadUnreadWatcher(owner, imported);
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
    changeConfiguredHost(key: string) {
      configuredHost = key;
      for (const receive of [...stateListeners]) receive();
    },
    switchAccount() {
      identity = "second-account";
      for (const receive of [...stateListeners]) receive();
    },
    received,
    entries,
    owner,
    state,
    nativeUnread,
    nativeSummary,
    imported,
    getExecutionHostKeys,
    watch,
    stop,
    stateListeners,
    scopeListeners,
    change(saved: typeof snapshot, nextIdentity = identity, nextExecutionHost = executionHost) {
      snapshot = saved;
      identity = nextIdentity;
      executionHost = nextExecutionHost;
      markerAccount = nextIdentity;
      markerHost = nextExecutionHost;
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

function sidebarEntry(hostId: string, hasUnreadTurn: boolean) {
  return { summary: { conversationId: "read", hostId, hasUnreadTurn } };
}

it.each(["map", "query"] as const)(
  "requires scoped markers and directory ownership (%s)",
  async (shape) => {
    vi.useFakeTimers();
    const f = fixture(shape);
    const connection = {};
    const nodes = { read: {} };
    const watch = createDesktopThreadUnreadWatcher(
      f.owner,
      f.imported,
      () => connection,
      () => nodes,
    );
    const receive = vi.fn<(value: DesktopThreadUnreadSnapshot) => void>();
    cleanups.push(watch(["read"], receive, sshHost));
    f.change({ local: [], [sshHost]: ["read"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(receive).toHaveBeenLastCalledWith({ read: null });
    expect(f.received.at(-1)?.read).toBe(false);

    f.entries.set("local:read", sidebarEntry(sshHost, true));
    f.change({ local: [] });
    expect(receive).toHaveBeenLastCalledWith({ read: null });
    f.change({ local: [], [sshHost]: ["read"] });
    expect(receive).toHaveBeenLastCalledWith({ read: true });
    expect(f.received.at(-1)?.read).toBe(false);

    f.switchAccount();
    expect(receive).toHaveBeenLastCalledWith({ read: null });
    // A replacement entry in the very same legacy Map is valid with new native markers.
    f.entries.set("local:read", sidebarEntry(sshHost, false));
    f.change({ local: [], [sshHost]: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(receive).toHaveBeenLastCalledWith({ read: false });
  },
);

it("rejects an unseen old-account snapshot across an inactive unread subscription", async () => {
  vi.useFakeTimers();
  const f = fixture("query");
  const connection = {};
  const nodes = { read: {} };
  const watch = createDesktopThreadUnreadWatcher(
    f.owner,
    f.imported,
    () => connection,
    () => nodes,
  );
  const receive = vi.fn<(value: DesktopThreadUnreadSnapshot) => void>();
  f.entries.set("local:read", sidebarEntry(sshHost, true));
  f.change({ [sshHost]: ["read"] });
  const stop = watch(["read"], receive, sshHost);
  cleanups.push(stop);
  await vi.advanceTimersByTimeAsync(0);
  expect(receive).toHaveBeenLastCalledWith({ read: true });
  stop();

  f.change({ [sshHost]: ["read", "another"] });
  f.switchAccount();
  f.entries.set("local:read", sidebarEntry(sshHost, false));
  f.reprojectCatalog();
  receive.mockClear();
  cleanups.push(watch(["read"], receive, sshHost));
  await vi.advanceTimersByTimeAsync(0);
  expect(receive.mock.calls).toEqual([[{ read: null }]]);
  f.change({ [sshHost]: [] });
  expect(receive).toHaveBeenLastCalledWith({ read: false });
});

it("invalidates a retired native host before its key and markers are replaced", async () => {
  vi.useFakeTimers();
  const f = fixture("query");
  const connection = {};
  const nodes = { read: {} };
  const watch = createDesktopThreadUnreadWatcher(
    f.owner,
    f.imported,
    () => connection,
    () => nodes,
  );
  const receive = vi.fn<(value: DesktopThreadUnreadSnapshot) => void>();
  f.entries.set("local:read", sidebarEntry(sshHost, true));
  f.change({ [sshHost]: ["read"] });
  cleanups.push(watch(["read"], receive, sshHost));
  await vi.advanceTimersByTimeAsync(0);
  expect(receive).toHaveBeenLastCalledWith({ read: true });

  f.changeConfiguredHost("ssh-config-two");
  expect(receive).toHaveBeenLastCalledWith({ read: null });
  await vi.advanceTimersByTimeAsync(0);
  // The connection and thread ID can stay the same while the app's config has changed.
  expect(receive).toHaveBeenLastCalledWith({ read: null });
  f.change({ [sshHost]: [] }, "first-account", "ssh-config-two");
  await vi.advanceTimersByTimeAsync(0);
  expect(receive).toHaveBeenLastCalledWith({ read: false });
});

it("discards late route verification and restores same-config markers when the new tree arrives", async () => {
  vi.useFakeTimers();
  const f = fixture("query");
  let connection: object | null = {};
  let nodeConnection = connection;
  let nodes: Record<string, unknown> = { read: {} };
  const watch = createDesktopThreadUnreadWatcher(
    f.owner,
    f.imported,
    () => connection,
    (_host, current) => (current === nodeConnection ? nodes : undefined),
  );
  const receive = vi.fn<(value: DesktopThreadUnreadSnapshot) => void>();
  f.entries.set("local:read", sidebarEntry(sshHost, true));
  f.change({ [sshHost]: ["read"] });
  cleanups.push(watch(["read"], receive, sshHost));
  await vi.advanceTimersByTimeAsync(0);
  expect(receive).toHaveBeenLastCalledWith({ read: true });

  connection = {};
  let complete!: (keys: Record<string, string>) => void;
  f.getExecutionHostKeys.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  await vi.advanceTimersByTimeAsync(1000);
  expect(receive).toHaveBeenLastCalledWith({ read: null });

  connection = {};
  nodeConnection = connection;
  nodes = { sibling: {} };
  complete({ [sshHost]: "ssh-config-one" });
  await vi.advanceTimersByTimeAsync(1000);
  f.reprojectCatalog();
  expect(receive).toHaveBeenLastCalledWith({ read: null });
  nodes = { read: {} };
  await vi.advanceTimersByTimeAsync(1000);
  expect(receive).toHaveBeenLastCalledWith({ read: true });

  connection = null;
  await vi.advanceTimersByTimeAsync(1000);
  expect(receive).toHaveBeenLastCalledWith({ read: null });
});

it("does not use unscoped native markers for SSH", async () => {
  const f = fixture();
  f.state.isHostBacked = () => false;
  const connection = {};
  const nodes = { read: {} };
  const watch = createDesktopThreadUnreadWatcher(
    f.owner,
    f.imported,
    () => connection,
    () => nodes,
  );
  const receive = vi.fn<(value: DesktopThreadUnreadSnapshot) => void>();
  f.entries.set("local:read", sidebarEntry(sshHost, true));
  f.change({ local: [], [sshHost]: ["read"] });
  cleanups.push(watch(["read"], receive, sshHost));
  await new Promise((resolve) => setTimeout(resolve));
  expect(receive.mock.calls).toEqual([[{ read: null }]]);
  expect(f.getExecutionHostKeys).not.toHaveBeenCalled();
});

it("keeps an independent SSH tree watch for unread markers across reconnect and account switch", async () => {
  vi.useFakeTimers();
  const f = fixture("query");
  function route() {
    let send: ((value: ThreadTreeSnapshot) => void) | undefined;
    const stop = vi.fn();
    return {
      watchThreadTree: vi.fn((cb: (value: ThreadTreeSnapshot) => void) => {
        send = cb;
        return stop;
      }),
      publish: () =>
        send?.(
          threadTreeSnapshotSchema.parse({
            revision: 1,
            truncated: false,
            parents: {},
            nodes: { read: { harnessId: "codex", status: "idle", archived: false } },
          }),
        ),
      stop,
    };
  }
  const first = route();
  let connection = first;
  const trees = createSshTreeWatches(() => connection);
  cleanups.push(() => trees.dispose());
  const watch = createDesktopThreadUnreadWatcher(
    f.owner,
    f.imported,
    () => connection,
    trees.nodesFor,
    trees.subscribe,
  );
  f.entries.set("local:read", sidebarEntry(sshHost, true));
  f.change({ [sshHost]: ["read"] });
  const receive = vi.fn();
  const stop = watch(["read"], receive, sshHost);
  cleanups.push(stop);
  await vi.advanceTimersByTimeAsync(0);
  expect(first.watchThreadTree).toHaveBeenCalledOnce();
  first.publish();
  await vi.advanceTimersByTimeAsync(0);
  expect(receive).toHaveBeenLastCalledWith({ read: true });
  const unrelated = trees.subscribe(sshHost, () => {});
  unrelated();
  expect(first.stop).not.toHaveBeenCalled();

  connection = route();
  await vi.advanceTimersByTimeAsync(1000);
  expect(first.stop).toHaveBeenCalledOnce();
  expect(receive).toHaveBeenLastCalledWith({ read: null });
  first.publish();
  expect(receive).toHaveBeenLastCalledWith({ read: null });

  f.switchAccount();
  connection.publish();
  await vi.advanceTimersByTimeAsync(0);
  expect(receive).toHaveBeenLastCalledWith({ read: null });
  f.change({ [sshHost]: [] });
  expect(receive).toHaveBeenLastCalledWith({ read: false });
  stop();
  expect(connection.stop).toHaveBeenCalledOnce();
});
