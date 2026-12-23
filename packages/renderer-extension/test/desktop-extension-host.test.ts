// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  harnessIdSchema,
  hostThreadIdSchema,
  type DesktopExtensionApiV1,
  type GroupRoom,
  type ThreadGroupsSnapshot,
  type ThreadTreeSnapshot,
} from "@codexhost/shared-contracts";
import {
  createDesktopExtensionHost,
  type DesktopExtensionEntry,
} from "../src/desktop-extension-host.js";
import {
  createDesktopGroupsRelay,
  createDesktopTreeRelay,
  openLocalExtensionThread,
  createDesktopExtensionApi,
  type DesktopExtensionBridge,
  type DesktopExtensionRuntimeApiV1,
} from "../src/desktop-extension-api.js";

it("validates manual parent changes and rejects use after extension unload", async () => {
  const requests: string[][] = [];
  const resources = createDesktopExtensionApi(
    "tree",
    {
      ready: () => true,
      sidebar: { rows: () => [], observe: () => () => {} },
      watchTree: () => () => {},
      async attachThread(child, parent) {
        requests.push([child, parent]);
        return { attached: true, parentThreadId: parent, previousParentThreadId: null };
      },
      describe: () => undefined,
      openThread: async () => {},
    },
    () => {},
  );
  const attach = resources.api.threads.attach!;
  await expect(attach("a", "a")).rejects.toThrow();
  await expect(attach("a", "b")).resolves.toEqual({
    attached: true,
    parentThreadId: "b",
    previousParentThreadId: null,
  });
  resources.reclaim();
  await expect(attach("a", "c")).rejects.toThrow();
  expect(requests).toEqual([["a", "b"]]);
});

it("validates unread subscriptions and reclaims them without delivering after unload", () => {
  let receive: ((value: Readonly<Record<string, boolean | null>>) => void) | undefined;
  const stop = vi.fn();
  const watchUnread = vi.fn((_ids: readonly string[], listener: NonNullable<typeof receive>) => {
    receive = listener;
    return stop;
  });
  const resources = createDesktopExtensionApi(
    "unread-test",
    {
      ready: () => true,
      sidebar: { rows: () => [], observe: () => () => {} },
      watchTree: () => () => {},
      watchUnread,
      describe: () => undefined,
      openThread: async () => {},
    },
    () => {},
  );
  const callback = vi.fn();
  resources.api.threads.watchUnread!(["child", "child"], callback);
  expect(watchUnread.mock.calls[0]?.[0]).toEqual(["child"]);
  expect(() => resources.api.threads.watchUnread!([""], callback)).toThrow(
    "Invalid Desktop unread",
  );
  receive?.({ child: true });
  expect(callback).toHaveBeenLastCalledWith({ child: true });
  expect(Object.isFrozen(callback.mock.calls[0]?.[0])).toBe(true);
  resources.reclaim();
  expect(stop).toHaveBeenCalledOnce();
  receive?.({ child: false });
  expect(callback).toHaveBeenCalledOnce();

  watchUnread.mockImplementation((_ids, listener) => {
    listener({ child: null });
    return stop;
  });
  const early = createDesktopExtensionApi(
    "early-unload",
    {
      ready: () => true,
      sidebar: { rows: () => [], observe: () => () => {} },
      watchTree: () => () => {},
      watchUnread,
      describe: () => undefined,
      openThread: async () => {},
    },
    () => {},
  );
  expect(() => early.api.threads.watchUnread!(["child"], () => early.reclaim())).toThrow(
    "unloading",
  );
  expect(stop).toHaveBeenCalledTimes(2);
});

const fixtures: Array<ReturnType<typeof createDesktopExtensionHost>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const host of fixtures.splice(0)) await host.disposeAll();
  document.body.replaceChildren();
});

function setup() {
  const host = createDesktopExtensionHost(document);
  fixtures.push(host);
  const listen = new Set<() => void>();
  let snapshot: ((tree: ThreadTreeSnapshot) => void) | undefined;
  const stopWatch = vi.fn();
  const watch = vi.fn((receive: (tree: ThreadTreeSnapshot) => void) => {
    snapshot = receive;
    return stopWatch;
  });
  const tree = createDesktopTreeRelay(watch);
  const row = document.createElement("div");
  document.body.append(row);
  let nextThreadId = "local-thread";
  const handle = {
    element: row,
    hostId: () => "local",
    threadId: () => nextThreadId,
    draftId: () => null,
    isConnected: () => row.isConnected,
  };
  const readAsset = vi.fn(async (_id: string, relativePath: string) => ({
    mimeType: "image/png",
    dataUrl: `data:image/png;base64,${relativePath}`,
  }));
  let storedSettings: Record<string, Record<string, unknown>> = {};
  const getSettings = vi.fn(async (id: string) => storedSettings[id] ?? {});
  const setSettings = vi.fn(async (id: string, values: Record<string, unknown>) => {
    const next = { ...values };
    storedSettings = { ...storedSettings, [id]: next };
    return next;
  });
  const invokeBackend = vi.fn(async (id: string, method: string, params?: unknown) => ({
    id,
    method,
    params,
  }));
  const bridge: DesktopExtensionBridge = {
    ready: () => true,
    sidebar: {
      rows: () => [handle],
      observe(callback) {
        listen.add(callback);
        return () => listen.delete(callback);
      },
    },
    watchTree: tree.subscribe,
    describe: () => undefined,
    openThread: vi.fn(),
    readAsset,
    getSettings,
    setSettings,
    invokeBackend,
  };
  host.bind(bridge);
  return {
    host,
    row,
    watch,
    stopWatch,
    readAsset,
    getSettings,
    setSettings,
    invokeBackend,
    update() {
      nextThreadId += "-next";
      for (const callback of listen) callback();
    },
    emit(tree: ThreadTreeSnapshot) {
      snapshot?.(tree);
    },
  };
}

function entry(
  id: string,
  hash: string,
  activate: Parameters<
    Parameters<NonNullable<DesktopExtensionEntry["defineScript"]>>[0]
  >[0]["activate"],
): DesktopExtensionEntry {
  return { id, hash, slots: [], defineScript: (define) => define({ activate }) };
}

it("keeps unchanged hashes in place and cleans the old instance before activating an update", async () => {
  const { host } = setup();
  const calls: string[] = [];
  const first = entry("a", "old", () => {
    calls.push("old");
    return () => {
      calls.push("cleanup");
    };
  });
  await host.reconcile([first]);
  await host.reconcile([{ id: "a", hash: "old", slots: [] }]);
  await host.reconcile([
    entry("a", "new", () => {
      calls.push("new");
    }),
  ]);
  expect(calls).toEqual(["old", "cleanup", "new"]);
});

it("removes registered mounts and marks without cooperative cleanup", async () => {
  const { host, row } = setup();
  const badge = document.createElement("span");
  let api: DesktopExtensionApiV1 | undefined;
  await host.reconcile([
    entry("tree", "hash", (value) => {
      api = value;
      value.dom.mark(row, "hidden");
      value.dom.mount(badge, row);
    }),
  ]);
  expect(row.hasAttribute("data-cx-tree-hidden")).toBe(true);
  expect(badge.isConnected).toBe(true);
  await host.reconcile([]);
  expect(row.hasAttribute("data-cx-tree-hidden")).toBe(false);
  expect(badge.isConnected).toBe(false);
  expect(api?.signal.aborted).toBe(true);
  await expect(api?.navigate.openThread("local-thread")).rejects.toThrow();
});

it("forces reclamation after a timed-out cleanup and records the diagnostic", async () => {
  vi.useFakeTimers();
  const { host, row } = setup();
  const node = document.createElement("i");
  await host.reconcile([
    entry("tree", "hash", (api) => {
      api.dom.mount(node, row);
      return () => new Promise<void>(() => undefined);
    }),
  ]);
  const disabled = host.reconcile([]);
  await vi.advanceTimersByTimeAsync(1_001);
  await disabled;
  expect(node.isConnected).toBe(false);
  expect(host.status().tree).toMatchObject({ state: "disabled", error: "Cleanup timed out" });
});

it("shares one Host watch and discards later deliveries after unmount", async () => {
  const { host, watch, stopWatch, emit } = setup();
  const receiveA = vi.fn();
  const receiveB = vi.fn();
  const a = entry("a", "hash", (api) => {
    api.threads.watchTree(receiveA);
  });
  const b = entry("b", "hash", (api) => {
    api.threads.watchTree(receiveB);
  });
  await host.reconcile([a, b]);
  const child = hostThreadIdSchema.parse("child");
  const parent = hostThreadIdSchema.parse("parent");
  const codex = harnessIdSchema.parse("codex");
  const snapshot: ThreadTreeSnapshot = {
    revision: 10,
    parents: { [child]: parent },
    delegations: { [child]: { createdAtMs: 1_764_300_000_000 } },
    nodes: {
      [child]: { harnessId: codex, status: "idle", archived: false },
      [parent]: { harnessId: codex, status: "idle", archived: false },
    },
    truncated: false,
  };
  emit(snapshot);
  await host.reconcile([b]);
  emit({ ...snapshot, revision: 11 });
  expect(receiveA.mock.calls).toEqual([[snapshot]]);
  expect(receiveB).toHaveBeenCalledTimes(2);
  expect(receiveB.mock.calls[0]?.[0]).toEqual(snapshot);
  expect(receiveB.mock.calls[0]?.[0]).not.toBe(snapshot);
  expect(watch).toHaveBeenCalledOnce();
  expect(stopWatch).not.toHaveBeenCalled();
  await host.reconcile([]);
  emit({ ...snapshot, revision: 12 });
  expect(receiveB).toHaveBeenCalledTimes(2);
  expect(stopWatch).toHaveBeenCalledOnce();
});

it("quarantines one persistently failing callback and preserves unrelated extensions", async () => {
  const { host, update, row } = setup();
  const node = document.createElement("i");
  const good = vi.fn();
  await host.reconcile([
    entry("bad", "bad-hash", (api) => {
      api.dom.mount(node, row);
      api.sidebar.observeRows(() => {
        throw new Error("bad sidebar callback");
      });
    }),
    entry("good", "good-hash", (api) => {
      api.sidebar.observeRows(good);
    }),
  ]);
  for (let i = 0; i < 5; i++) update();
  await vi.waitFor(() => expect(node.isConnected).toBe(false));
  expect(host.status()).toMatchObject({
    bad: { state: "failed", error: "bad sidebar callback" },
    good: { state: "running" },
  });
  expect(good).toHaveBeenCalledTimes(6);
});

it("does not activate a competing extension that reaches the registry", async () => {
  const { host } = setup();
  const first = vi.fn();
  const second = vi.fn();
  await host.reconcile([
    { ...entry("first", "hash", first), slots: ["sidebar.thread-layout"] },
    {
      ...entry("second", "hash", second),
      slots: ["sidebar.thread-layout", "sidebar.thread-badge"],
    },
  ]);
  expect(first).toHaveBeenCalledOnce();
  expect(second).not.toHaveBeenCalled();
  expect(host.status().second).toMatchObject({ state: "conflict", conflictWith: "first" });
});

it("blocks remote and unknown Thread navigation", async () => {
  const navigate = vi.fn();
  const exists = vi.fn(async (id) => id !== "unknown");
  const signal = new AbortController().signal;
  const row = {
    element: document.createElement("div"),
    hostId: () => "remote",
    threadId: () => "remote-id",
    draftId: () => null,
    isConnected: () => true,
  };
  await expect(
    openLocalExtensionThread("remote-id", signal, [row], exists, navigate),
  ).rejects.toThrow("Unknown local");
  await expect(
    openLocalExtensionThread("unknown", signal, [row], exists, navigate),
  ).rejects.toThrow("Unknown local");
  expect(navigate).not.toHaveBeenCalled();
  await openLocalExtensionThread("delegated-child", signal, [], exists, navigate);
  expect(navigate).toHaveBeenCalledWith("delegated-child", signal);

  const existsRoute = vi.fn(async (id: string) =>
    id === "side-chat" ? { exists: true, attachedToThreadId: "source-main" } : { exists: true },
  );
  await openLocalExtensionThread("side-chat", signal, [], existsRoute, navigate);
  expect(navigate).toHaveBeenLastCalledWith("side-chat", signal, {
    attachedToThreadId: "source-main",
  });

  const controller = new AbortController();
  const abortingExists = vi.fn(async () => {
    controller.abort(new Error("navigation aborted"));
    return { exists: true };
  });
  await expect(
    openLocalExtensionThread("late-abort", controller.signal, [], abortingExists, navigate),
  ).rejects.toThrow("navigation aborted");
});

it("exposes assets, storage (with onChange fan-out & cleanup), backend invoke, and single-page settings registration", async () => {
  const { host, readAsset, getSettings, setSettings, invokeBackend } = setup();
  const pageEvents = vi.fn();
  const stopListeningPages = host.subscribeSettingsPages(pageEvents);
  const storageEventsA = vi.fn();
  const storageEventsB = vi.fn();
  let runtimeApi: DesktopExtensionRuntimeApiV1 | undefined;

  await host.reconcile([
    {
      ...entry("aurora", "hash-1", (api) => {
        const ext = api as DesktopExtensionRuntimeApiV1;
        runtimeApi = ext;
        ext.storage.onChange(storageEventsA);
        ext.storage.onChange(storageEventsB);
        // Repeated registerPage replaces the previous registration (at most 1 page per extension).
        ext.settings.registerPage({
          title: { en: "Old Title", "zh-CN": "旧标题" },
          mount: () => undefined,
        });
        ext.settings.registerPage({
          title: { en: "Aurora Theme", "zh-CN": "极光主题" },
          icon: "appearance" as never,
          mount: () => undefined,
        });
      }),
      slots: ["appearance.theme"],
    },
  ]);

  expect(host.getRegisteredSettingsPages()).toHaveLength(1);
  expect(host.getRegisteredSettingsPages()[0]).toMatchObject({
    extensionId: "aurora",
    kind: "custom",
    title: { en: "Aurora Theme", "zh-CN": "极光主题" },
  });
  expect(pageEvents).toHaveBeenCalled();

  if (!runtimeApi) throw new Error("Expected runtime API to be captured during activation");

  await expect(runtimeApi.assets.readDataUrl("wallpapers/bg.png")).resolves.toEqual({
    mimeType: "image/png",
    dataUrl: "data:image/png;base64,wallpapers/bg.png",
  });
  expect(readAsset).toHaveBeenCalledWith("aurora", "wallpapers/bg.png");

  await expect(runtimeApi.storage.get()).resolves.toEqual({});
  expect(getSettings).toHaveBeenCalledWith("aurora");

  await expect(runtimeApi.storage.set({ opacity: 0.8 })).resolves.toEqual({ opacity: 0.8 });
  expect(setSettings).toHaveBeenCalledWith("aurora", { opacity: 0.8 });
  expect(storageEventsA).toHaveBeenCalledWith({ opacity: 0.8 });
  expect(storageEventsB).toHaveBeenCalledWith({ opacity: 0.8 });

  await expect(runtimeApi.backend.invoke("theme.scan", { dir: "wallpapers" })).resolves.toEqual({
    id: "aurora",
    method: "theme.scan",
    params: { dir: "wallpapers" },
  });
  expect(invokeBackend).toHaveBeenCalledWith("aurora", "theme.scan", { dir: "wallpapers" });

  // Disabling the extension automatically unregisters its settings page and cleans up storage listeners.
  pageEvents.mockClear();
  storageEventsA.mockClear();
  await host.reconcile([]);
  expect(host.getRegisteredSettingsPages()).toEqual([]);
  expect(pageEvents).toHaveBeenCalled();

  host.notifyStorageChange("aurora", { opacity: 0.5 });
  expect(storageEventsA).not.toHaveBeenCalled();
  await expect(runtimeApi.storage.get()).rejects.toThrow();

  stopListeningPages();
});

function createGroupRoomFixture(
  roomId: string,
  title: string,
  members: Array<{
    memberId: string;
    threadId: string;
    displayName: string;
    status?: "active" | "muted" | "removed";
    showInSidebar?: boolean;
    hostId?: string;
    formerThreadIds?: string[];
  }>,
  leaderMemberId?: string,
): GroupRoom {
  const ts = "2026-02-01T00:00:00.000Z";
  return {
    roomId,
    title,
    defaultCwd: "/repo",
    unmentionedPolicy: "none",
    ...(leaderMemberId !== undefined ? { leaderMemberId } : {}),
    allowAgentMentions: true,
    maxAgentHops: 10,
    lastSeq: 0,
    rosterVersion: 1,
    memoryVersion: 0,
    humanEpoch: 1,
    relayPaused: false,
    pinned: false,
    createdAt: ts,
    updatedAt: ts,
    members: members.map((m, idx) => ({
      memberId: m.memberId,
      threadId: m.threadId,
      ...(m.hostId !== undefined ? { hostId: m.hostId } : {}),
      ...(m.formerThreadIds !== undefined ? { formerThreadIds: m.formerThreadIds } : {}),
      harnessId: "codex",
      handle: `member-${idx}`,
      displayName: m.displayName,
      status: m.status ?? "active",
      ...(m.showInSidebar !== undefined ? { showInSidebar: m.showInSidebar } : {}),
      joinedAtSeq: 0,
      lastDeliveredSeq: 0,
      lastRosterVersion: 1,
      lastMemoryVersion: 0,
      createdAt: ts,
    })),
  };
}

it("watches groups on demand, clones snapshots, delivers live updates, isolates errors, and tears down cleanly", async () => {
  const host = createDesktopExtensionHost(document);
  fixtures.push(host);
  let rooms: GroupRoom[] = [
    createGroupRoomFixture(
      "11111111-1111-4111-8111-111111111111",
      "Room A",
      [
        {
          memberId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          threadId: "t-1",
          displayName: "Alpha",
          showInSidebar: false,
        },
        {
          memberId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          threadId: "t-1",
          hostId: "peer-remote",
          displayName: "Remote Shadow",
        },
      ],
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    ),
    createGroupRoomFixture("22222222-2222-4222-8222-222222222222", "Room B", [
      {
        memberId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        threadId: "t-1",
        displayName: "Beta",
        status: "muted",
      },
    ]),
  ];
  const changeListeners = new Set<() => void>();
  const stopChanged = vi.fn();
  const listGroups = vi.fn(async () => ({ rooms }));
  const subscribeGroupsChanged = vi.fn((listener: () => void) => {
    changeListeners.add(listener);
    return () => {
      changeListeners.delete(listener);
      stopChanged();
    };
  });
  const relay = createDesktopGroupsRelay(() => ({
    listGroups,
    subscribeGroupsChanged,
  }));

  host.bind({
    ready: () => true,
    sidebar: { rows: () => [], observe: () => () => {} },
    watchTree: () => () => {},
    watchGroups: relay.subscribe,
    describe: () => undefined,
    openThread: vi.fn(),
  });

  // No subscriptions yet -> zero RPC calls or change listeners.
  expect(listGroups).not.toHaveBeenCalled();
  expect(subscribeGroupsChanged).not.toHaveBeenCalled();

  const receivedA: ThreadGroupsSnapshot[] = [];
  const receivedB: ThreadGroupsSnapshot[] = [];
  let stopExtA: (() => void) | undefined;

  await host.reconcile([
    entry("ext-a", "h1", (api) => {
      stopExtA = api.threads.watchGroups?.((snapshot) => {
        receivedA.push(snapshot);
        // Mutate the extension's snapshot copy to verify host/sibling isolation.
        const mutable = snapshot.groups["11111111-1111-4111-8111-111111111111"] as {
          title: string;
        };
        mutable.title = "Mutated By A";
      });
    }),
    entry("ext-b", "h1", (api) => {
      api.threads.watchGroups?.((snapshot) => {
        receivedB.push(snapshot);
      });
    }),
    entry("ext-bad", "h1", (api) => {
      api.threads.watchGroups?.(() => {
        throw new Error("bad group callback");
      });
    }),
  ]);

  await vi.waitFor(() => {
    expect(receivedA).toHaveLength(1);
    expect(receivedB).toHaveLength(1);
  });
  // Shared single RPC + single Host notification listener across all 3 extensions.
  expect(listGroups).toHaveBeenCalledTimes(1);
  expect(subscribeGroupsChanged).toHaveBeenCalledTimes(1);
  expect(receivedB[0]?.groups["11111111-1111-4111-8111-111111111111"]?.title).toBe("Room A");
  expect(receivedB[0]?.memberships["t-1"]).toEqual([
    {
      roomId: "11111111-1111-4111-8111-111111111111",
      memberId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      displayName: "Alpha",
      status: "active",
      showInSidebar: false,
      isLeader: true,
    },
    {
      roomId: "22222222-2222-4222-8222-222222222222",
      memberId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      displayName: "Beta",
      status: "muted",
      isLeader: false,
    },
  ]);

  // Explicit unsubscribe stops ext-a deliveries without dropping ext-b's host subscription.
  stopExtA?.();
  expect(stopChanged).not.toHaveBeenCalled();

  rooms = [
    ...rooms,
    createGroupRoomFixture("33333333-3333-4333-8333-333333333333", "Room C", [
      {
        memberId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        threadId: "t-2",
        displayName: "Gamma",
      },
    ]),
  ];
  for (const listener of [...changeListeners]) listener();

  await vi.waitFor(() => expect(receivedB).toHaveLength(2));
  expect(receivedA).toHaveLength(1);
  expect(receivedB[1]?.memberships["t-2"]).toEqual([
    {
      roomId: "33333333-3333-4333-8333-333333333333",
      memberId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      displayName: "Gamma",
      status: "active",
      isLeader: false,
    },
  ]);

  // Unloading all extensions unsubscribes from Host groups/changed and suppresses further updates.
  await host.reconcile([]);
  expect(stopChanged).toHaveBeenCalledOnce();
  expect(changeListeners.size).toBe(0);

  // Reconnecting with no subscribers remains dormant.
  relay.reconnect();
  expect(listGroups).toHaveBeenCalledTimes(2);
});

it("groups relay syncClient rebinds when local Host client identity changes and stays dormant without subscribers", async () => {
  const createClient = (roomId: string, title: string, threadId: string) => {
    const token = {};
    const listeners = new Set<() => void>();
    const stop = vi.fn();
    const listGroups = vi.fn(async () => ({
      rooms: [
        createGroupRoomFixture(roomId, title, [
          {
            memberId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            threadId,
            displayName: title,
          },
        ]),
      ],
    }));
    const subscribeGroupsChanged = vi.fn((listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        stop();
      };
    });
    return {
      token,
      listeners,
      stop,
      listGroups,
      subscribeGroupsChanged,
      asGroupsClient: () => ({
        identity: token,
        listGroups,
        subscribeGroupsChanged,
      }),
    };
  };

  let activeClient: ReturnType<typeof createClient> | null = null;
  const getClient = vi.fn(() => activeClient?.asGroupsClient() ?? null);
  const relay = createDesktopGroupsRelay(getClient);

  // Dormant when no subscribers exist.
  relay.syncClient();
  expect(getClient).not.toHaveBeenCalled();

  const received: ThreadGroupsSnapshot[] = [];
  const unsubscribe = relay.subscribe((snapshot) => {
    received.push(snapshot);
  });

  // Transitions from null -> clientA when local client becomes available.
  const clientA = createClient("11111111-1111-4111-8111-111111111111", "Room A", "t-a");
  activeClient = clientA;
  relay.syncClient();
  await vi.waitFor(() => expect(received).toHaveLength(1));
  expect(received[0]?.groups["11111111-1111-4111-8111-111111111111"]?.title).toBe("Room A");

  // Same client identity is a no-op (no unsubscribe or duplicate RPC).
  relay.syncClient();
  expect(clientA.stop).not.toHaveBeenCalled();
  expect(clientA.listGroups).toHaveBeenCalledTimes(1);

  // Route replacement switches identity -> releases clientA, binds clientB, refreshes snapshot.
  const clientB = createClient("22222222-2222-4222-8222-222222222222", "Room B", "t-b");
  activeClient = clientB;
  relay.syncClient();
  expect(clientA.stop).toHaveBeenCalledOnce();
  expect(clientA.listeners.size).toBe(0);
  await vi.waitFor(() => expect(received).toHaveLength(2));
  expect(received[1]?.groups["22222222-2222-4222-8222-222222222222"]?.title).toBe("Room B");
  expect(clientB.listGroups).toHaveBeenCalledTimes(1);

  unsubscribe();
  expect(clientB.stop).toHaveBeenCalledOnce();
  relay.syncClient();
  expect(clientB.listGroups).toHaveBeenCalledTimes(1);
});
