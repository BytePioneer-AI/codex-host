// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { ThreadTreeSnapshot } from "@codexhost/shared-contracts";
import {
  findWorkVisibilityFamily,
  inspectDesktopBadgeBindings,
  installDesktopAppBadgeExclusion,
  isAutomationUnreadSelectorForScope,
  isNativeMessageBus,
  isSidebarThreadKeysSelectorForScope,
  matchProductModeSelectorFromExports,
  readMountedDesktopBadgeCount,
} from "../src/codex-app-badge.js";
import {
  HARNESS_PREFERENCES_UPDATED_EVENT,
  installRendererHarnessPreferenceSync,
} from "../src/renderer-harness-preferences.js";
import type { RendererModelClient } from "../src/renderer-model-client.js";
import { createDesktopTreeRelay } from "../src/desktop-extension-api.js";
import {
  installCurrentRendererAdapter,
  LOCAL_HOST_CLIENT_CHANGED_EVENT,
} from "../src/versioned-renderer-adapter.js";
import { createAppearanceSettingsPage } from "../src/settings/appearance-page.js";
import { RendererSettingsPageScope } from "../src/settings/core.js";
import { rendererSettingsMessages } from "../src/settings/localization.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  document.body.replaceChildren();
  vi.useRealTimers();
});

interface FixtureOptions {
  readonly initialBadgeCount?: number | null;
  readonly staleAlternateBadgeCount?: number | null;
  readonly unreadLocalIds?: readonly string[];
  readonly allSidebarThreadKeys?: readonly string[];
  readonly pinnedThreadKeys?: readonly string[];
  readonly unreadAutomationThreadIds?: readonly string[];
  readonly productMode?: "codex" | "work";
  readonly workLocalThreadsAllowed?: boolean;
  readonly mountWorkVisibilityMember?: boolean;
  readonly exposeBus?: boolean;
  readonly exposeSidebarKeys?: boolean;
  readonly exposeAutomationUnread?: boolean;
  readonly exposeProductMode?: boolean;
  readonly readExcludePreference?: () => boolean;
  readonly useDefaultPreferenceReader?: boolean;
}

function createBadgeFixture(options: FixtureOptions = {}) {
  let ready = true;
  let identity = "account-1";
  let snapshot: Record<string, string[]> = {
    local: [...(options.unreadLocalIds ?? ["parent-1", "child-1", "archived-child"])],
  };
  let allSidebarThreadKeys = [
    ...(options.allSidebarThreadKeys ?? ["local:parent-1", "local:child-1"]),
  ];
  let pinnedThreadKeys = [...(options.pinnedThreadKeys ?? [])];
  let unreadAutomationThreadIds = new Set(options.unreadAutomationThreadIds ?? []);
  let productMode: "codex" | "work" = options.productMode ?? "codex";
  let workLocalThreadsAllowed = options.workLocalThreadsAllowed ?? true;

  const stateListeners = new Set<() => void>();
  const scopeListeners = new Set<() => void>();
  const treeListeners = new Set<(tree: ThreadTreeSnapshot) => void>();
  const sentMessages: Array<Record<string, unknown>> = [];

  const state = {
    identityKey: () => identity,
    isReady: () => ready,
    read: () => (ready ? snapshot : undefined),
    isUnread: (host: string, id: string) => snapshot[host]?.includes(id) ?? false,
    subscribe({ listener }: { listener(): void }) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
  };

  const catalog = Symbol("native-sidebar-catalog");
  const markers = Symbol("native-markers");
  const live = Symbol("native-live-sidebar-unread");
  const sidebarKeysSelector = { cache: "cached" as const, resolve() {} };
  const automationUnreadSelector = { cache: "cached" as const, resolve() {} };
  const productModeSelector = { cache: "cached" as const, resolve() {} };
  const unrelatedSelector = { cache: "cached" as const, resolve() {} };
  const unmountedSelector = { cache: "cached" as const, resolve() {} };
  const workVisibilityFamily = { kind: "readable-family" as const };

  // Desktop 26.1201 stores cachedBindings in a WeakMap (non-iterable).
  const cachedBindings = new WeakMap<object, unknown>();
  cachedBindings.set(unrelatedSelector, Symbol("unrelated-atom"));
  if (options.exposeSidebarKeys !== false) {
    cachedBindings.set(sidebarKeysSelector, Symbol("sidebar-keys-atom"));
  }
  if (options.exposeAutomationUnread !== false) {
    cachedBindings.set(automationUnreadSelector, Symbol("automation-unread-atom"));
  }
  if (options.exposeProductMode !== false) {
    cachedBindings.set(productModeSelector, Symbol("product-mode-atom"));
  }

  const workFamilyMembers = new Map<unknown, { value?: unknown }>([["codex", {}]]);
  if (options.mountWorkVisibilityMember !== false) {
    workFamilyMembers.set("work", {});
  }
  const familyBindings = new Map<unknown, Map<unknown, { value?: unknown }>>([
    [workVisibilityFamily, workFamilyMembers],
  ]);

  const buildEntries = () =>
    new Map(
      allSidebarThreadKeys
        .filter((key) => key.startsWith("local:"))
        .map((key) => {
          const id = key.slice("local:".length);
          return [key, { summary: { conversationId: id, hostId: "local", hasUnreadTurn: false } }];
        }),
    );

  const sidebarKeysValue = () => ({
    allSidebarThreadKeys: [...allSidebarThreadKeys],
    pinnedThreadKeys: [...pinnedThreadKeys],
    unpinnedThreadKeys: allSidebarThreadKeys.filter((key) => !pinnedThreadKeys.includes(key)),
  });

  const automationUnreadValue = () => ({
    automationThreadIds: new Set(unreadAutomationThreadIds),
    unreadAutomationThreadIds: new Set(unreadAutomationThreadIds),
    automationDisplayNames: new Map<string, string>(),
    unreadRunCount: unreadAutomationThreadIds.size,
  });

  const get = (key: unknown, arg?: string) => {
    if (key === catalog) return { byKey: buildEntries() };
    if (key === markers) {
      return new Map(Object.entries(snapshot).map(([host, ids]) => [host, new Set(ids)]));
    }
    if (key === live) return snapshot.local?.includes(arg?.replace(/^local:/u, "") ?? "") ?? false;
    if (key === sidebarKeysSelector) return sidebarKeysValue();
    if (key === automationUnreadSelector) return automationUnreadValue();
    if (key === productModeSelector) return productMode;
    if (key === unrelatedSelector) return { count: 42 };
    if (key === unmountedSelector) throw new Error("Unmounted selector must never be read");
    if (key === workVisibilityFamily) {
      return {
        localThreadsAllowed: arg === "codex" ? true : workLocalThreadsAllowed,
        cloudThreadsAllowed: true,
      };
    }
    throw new Error("Unknown dependency");
  };

  interface NativeGet {
    (key: typeof catalog): { byKey: ReturnType<typeof buildEntries> };
    (key: typeof markers): Map<string, Set<string>>;
    (key: typeof live, id: string): boolean;
  }

  function nativeUnread(e: NativeGet, t: string, n = e(catalog).byKey.get(t) ?? null) {
    return n != null
      ? (e(markers)?.get(n.summary.hostId)?.has(n.summary.conversationId) ??
          n.summary.hasUnreadTurn)
      : e(live, t);
  }

  function sidebarProductModeHelper(
    scopeArg: { get(selector: unknown): unknown },
    accountKey: string | null,
    navState: Record<string, unknown>,
  ) {
    return accountKey != null
      ? {
          ...navState,
          sidebarProductMode: navState.sidebarProductMode ?? scopeArg.get(productModeSelector),
          sidebarProductModeAccountKey: navState.sidebarProductModeAccountKey ?? accountKey,
        }
      : navState;
  }

  const scope = {
    node: { parent: null, familyBindings, cachedBindings },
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

  const makeBadgeRootFiber = (count: number) => {
    function DesktopBadgeSync() {
      return "electron-set-badge-count";
    }
    const effectCreate = () => {
      void "electron-set-badge-count";
    };
    return {
      child: {
        type: DesktopBadgeSync,
        memoizedState: {
          memoizedState: [count],
          next: {
            memoizedState: {
              create: effectCreate,
              deps: [count],
            },
            next: null,
          },
        },
        sibling: null,
        child: null,
      },
      sibling: null,
    };
  };

  const root = document.createElement("div");
  root.id = "root";
  const main = document.createElement("main");
  Object.defineProperty(main, "__reactFiber$native", {
    value: { memoizedState: { memoizedState: { current: scope }, next: null } },
    configurable: true,
  });

  if (options.initialBadgeCount !== undefined && options.initialBadgeCount !== null) {
    const committedRoot = makeBadgeRootFiber(options.initialBadgeCount);
    const fiberRoot = { current: committedRoot };
    const containerFiber =
      options.staleAlternateBadgeCount !== undefined && options.staleAlternateBadgeCount !== null
        ? { ...makeBadgeRootFiber(options.staleAlternateBadgeCount), stateNode: fiberRoot }
        : { ...committedRoot, stateNode: fiberRoot };
    Object.defineProperty(root, "__reactContainer$native", {
      value: containerFiber,
      configurable: true,
    });
  }

  root.append(main);
  document.body.append(root);

  const eventTarget = new EventTarget();
  const bus = {
    handlers: { "navigate-to-route": new Set() },
    dispatchHostMessage() {},
    dispatchMessage(type: string, payload?: Record<string, unknown>) {
      const message = { ...(payload ?? {}), type };
      sentMessages.push(message);
      eventTarget.dispatchEvent(new CustomEvent("codex-message-from-view", { detail: message }));
    },
  };

  const electronBridge = {
    sendMessageFromView(message: Record<string, unknown>) {
      sentMessages.push(message);
      return Promise.resolve();
    },
  };

  const ownerWindow = {
    document,
    location: { href: "app://-/index.html" },
    electronBridge,
    __codexhostLoadedModulesV1: {
      documentUrl: "app://-/index.html",
      complete: true,
      urls: ["app://-/assets/loaded.js"],
    },
    addEventListener: eventTarget.addEventListener.bind(eventTarget),
    removeEventListener: eventTarget.removeEventListener.bind(eventTarget),
    dispatchEvent: eventTarget.dispatchEvent.bind(eventTarget),
  } as unknown as Window;

  const moduleExports = {
    ...(options.exposeBus === false ? {} : { bus }),
    state,
    nativeUnread,
    sidebarKeysSelector,
    automationUnreadSelector,
    productModeSelector,
    sidebarProductModeHelper,
    unrelatedSelector,
    unmountedSelector,
  };
  const importModule = async () => moduleExports;

  const handle = installDesktopAppBadgeExclusion(ownerWindow, {
    watchTree(receive) {
      treeListeners.add(receive);
      return () => treeListeners.delete(receive);
    },
    ...(options.useDefaultPreferenceReader
      ? {}
      : { readExcludePreference: options.readExcludePreference ?? (() => true) }),
    importModule,
  });
  cleanups.push(() => handle.dispose());

  return {
    ownerWindow,
    bus,
    scope,
    sentMessages,
    handle,
    moduleExports,
    importModule,
    emitTree(parents: Record<string, string>, handoffs?: ThreadTreeSnapshot["handoffs"]) {
      const tree: ThreadTreeSnapshot = {
        parents,
        ...(handoffs ? { handoffs } : {}),
        truncated: false,
      };
      for (const listener of treeListeners) listener(tree);
    },
    setUnreadLocal(ids: readonly string[]) {
      snapshot = { local: [...ids] };
      for (const listener of stateListeners) listener();
      for (const listener of scopeListeners) listener();
    },
    setSidebarKeys(all: readonly string[], pinned: readonly string[] = []) {
      allSidebarThreadKeys = [...all];
      pinnedThreadKeys = [...pinned];
      for (const listener of scopeListeners) listener();
    },
    setProductMode(nextMode: "codex" | "work", nextLocalAllowed = workLocalThreadsAllowed) {
      productMode = nextMode;
      workLocalThreadsAllowed = nextLocalAllowed;
      for (const listener of scopeListeners) listener();
    },
    setUnreadAutomations(ids: readonly string[]) {
      unreadAutomationThreadIds = new Set(ids);
      for (const listener of scopeListeners) listener();
    },
  };
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

it("excludes unpinned sidebar-visible unread delegated children while keeping archived, pinned, automation, and handed-off threads", async () => {
  const f = createBadgeFixture({
    unreadLocalIds: [
      "parent-1",
      "child-1",
      "archived-child",
      "pinned-child",
      "automation-child",
      "handoff-target",
    ],
    allSidebarThreadKeys: [
      "local:parent-1",
      "local:child-1",
      "local:pinned-child",
      "local:automation-child",
      "local:handoff-target",
    ],
    pinnedThreadKeys: ["local:pinned-child"],
    unreadAutomationThreadIds: ["automation-child"],
  });
  await flushMicrotasks();

  f.emitTree(
    {
      "child-1": "parent-1",
      "archived-child": "parent-1",
      "pinned-child": "parent-1",
      "automation-child": "parent-1",
    },
    {
      "handoff-target": { sourceThreadId: "parent-1", createdAtMs: 1000 },
    },
  );
  await flushMicrotasks();

  // Desktop counts parent-1, child-1, pinned-child, handoff-target (4) + 1 automation run = 5.
  // Only child-1 is an unpinned, non-automation, sidebar-visible delegated child -> adjusted badge = 4.
  f.bus.dispatchMessage("electron-set-badge-count", { count: 5 });
  expect(f.sentMessages.at(-1)).toEqual({ type: "electron-set-badge-count", count: 4 });

  // Non-badge messages pass through unchanged.
  f.bus.dispatchMessage("open-in-browser", { url: "https://example.com" });
  expect(f.sentMessages.at(-1)).toEqual({ type: "open-in-browser", url: "https://example.com" });

  // Pinning child-1 promotes it back into the badge count immediately.
  f.setSidebarKeys(
    [
      "local:parent-1",
      "local:child-1",
      "local:pinned-child",
      "local:automation-child",
      "local:handoff-target",
    ],
    ["local:pinned-child", "local:child-1"],
  );
  expect(f.sentMessages.at(-1)).toEqual({ type: "electron-set-badge-count", count: 5 });

  // Unpinning and clearing tree on local Host disconnect restores the native badge.
  f.setSidebarKeys(
    [
      "local:parent-1",
      "local:child-1",
      "local:pinned-child",
      "local:automation-child",
      "local:handoff-target",
    ],
    ["local:pinned-child"],
  );
  expect(f.sentMessages.at(-1)).toEqual({ type: "electron-set-badge-count", count: 4 });

  f.handle.clearTree();
  expect(f.sentMessages.at(-1)).toEqual({ type: "electron-set-badge-count", count: 5 });
});

it("does not subtract local delegated children when Work mode disables local threads", async () => {
  const f = createBadgeFixture({
    productMode: "work",
    workLocalThreadsAllowed: false,
    unreadLocalIds: ["child-1"],
    allSidebarThreadKeys: ["local:child-1"],
    unreadAutomationThreadIds: ["auto-1"],
  });
  await flushMicrotasks();

  f.emitTree({ "child-1": "parent-1" });
  await flushMicrotasks();

  // Desktop reports 1 (the unread automation) because Work mode excludes local threads.
  f.bus.dispatchMessage("electron-set-badge-count", { count: 1 });
  expect(f.sentMessages.at(-1)).toEqual({ type: "electron-set-badge-count", count: 1 });

  // When Work mode allows local threads (Desktop now reports 2), child-1 is excluded back to 1.
  f.setProductMode("work", true);
  f.bus.dispatchMessage("electron-set-badge-count", { count: 2 });
  expect(f.sentMessages.at(-1)).toEqual({ type: "electron-set-badge-count", count: 1 });
});

it("reads the committed React root fiber (ignoring stale alternates) and toggles cleanly", async () => {
  let exclude = true;
  const f = createBadgeFixture({
    initialBadgeCount: 3,
    staleAlternateBadgeCount: 2,
    unreadLocalIds: ["parent-1", "parent-2", "child-1"],
    allSidebarThreadKeys: ["local:parent-1", "local:parent-2", "local:child-1"],
    readExcludePreference: () => exclude,
  });
  await flushMicrotasks();

  expect(readMountedDesktopBadgeCount(document)).toBe(3);
  expect(isNativeMessageBus(f.bus)).toBe(true);
  expect(isSidebarThreadKeysSelectorForScope(f.scope, f.moduleExports.sidebarKeysSelector)).toBe(
    true,
  );
  expect(
    isAutomationUnreadSelectorForScope(f.scope, f.moduleExports.automationUnreadSelector),
  ).toBe(true);
  expect(matchProductModeSelectorFromExports(f.scope, Object.values(f.moduleExports))).toBe(
    f.moduleExports.productModeSelector,
  );
  expect(findWorkVisibilityFamily(f.scope)).not.toBeNull();

  // Late-attach reconciliation starts from committed 3 -> adjusted 2.
  f.emitTree({ "child-1": "parent-1" });
  await flushMicrotasks();
  expect(f.sentMessages).toEqual([{ type: "electron-set-badge-count", count: 2 }]);

  // Turning exclusion OFF immediately restores Desktop's committed raw badge count (3).
  exclude = false;
  f.ownerWindow.dispatchEvent(
    new CustomEvent(HARNESS_PREFERENCES_UPDATED_EVENT, { detail: { hostId: "local" } }),
  );
  expect(f.sentMessages.at(-1)).toEqual({ type: "electron-set-badge-count", count: 3 });

  // Turning exclusion back ON re-subscribes and re-applies exclusion (2).
  exclude = true;
  f.ownerWindow.dispatchEvent(
    new CustomEvent(HARNESS_PREFERENCES_UPDATED_EVENT, { detail: { hostId: "local" } }),
  );
  f.emitTree({ "child-1": "parent-1" });
  await flushMicrotasks();
  expect(f.sentMessages.at(-1)).toEqual({ type: "electron-set-badge-count", count: 2 });

  // Even if another consumer stacks a wrapper on dispatchMessage before dispose(), our disposed wrapper passes through.
  const wrappedByUs = f.bus.dispatchMessage;
  f.bus.dispatchMessage = (type, payload) => wrappedByUs(type, payload);
  f.handle.dispose();
  expect(f.sentMessages.at(-1)).toEqual({ type: "electron-set-badge-count", count: 3 });

  f.bus.dispatchMessage("electron-set-badge-count", { count: 4 });
  expect(f.sentMessages.at(-1)).toEqual({ type: "electron-set-badge-count", count: 4 });
});

it("falls back to codex-message-from-view and electronBridge when the native message bus is unavailable", async () => {
  const f = createBadgeFixture({
    exposeBus: false,
    unreadLocalIds: ["parent-1", "child-1"],
    allSidebarThreadKeys: ["local:parent-1", "local:child-1"],
  });
  await flushMicrotasks();

  f.emitTree({ "child-1": "parent-1" });
  await flushMicrotasks();

  f.ownerWindow.dispatchEvent(
    new CustomEvent("codex-message-from-view", {
      detail: { type: "electron-set-badge-count", count: 2 },
    }),
  );
  expect(f.sentMessages).toEqual([{ type: "electron-set-badge-count", count: 1 }]);
});

it.each([
  { name: "sidebarKeys", options: { exposeSidebarKeys: false } },
  { name: "automationUnread", options: { exposeAutomationUnread: false } },
  { name: "productMode", options: { exposeProductMode: false } },
])("fails safe with zero subtraction when $name binding is unavailable", async ({ options }) => {
  const f = createBadgeFixture({
    ...options,
    unreadLocalIds: ["parent-1", "child-1"],
    allSidebarThreadKeys: ["local:parent-1", "local:child-1"],
  });
  await flushMicrotasks();

  f.emitTree({ "child-1": "parent-1" });
  await flushMicrotasks();

  f.bus.dispatchMessage("electron-set-badge-count", { count: 2 });
  expect(f.sentMessages.at(-1)).toEqual({ type: "electron-set-badge-count", count: 2 });
});

it("keeps unloaded preferences disabled, defaults omitted confirmed fields to enabled, and retains saved false across unavailable reconnects", async () => {
  const patched: unknown[] = [];
  const prefSync = installRendererHarnessPreferenceSync(window);
  cleanups.push(() => prefSync.dispose());

  const f = createBadgeFixture({
    unreadLocalIds: ["parent-1", "child-1"],
    allSidebarThreadKeys: ["local:parent-1", "local:child-1"],
    useDefaultPreferenceReader: true,
  });
  const forwardPrefs = (event: Event) => {
    f.ownerWindow.dispatchEvent(
      new CustomEvent(HARNESS_PREFERENCES_UPDATED_EVENT, {
        detail: (event as CustomEvent).detail,
      }),
    );
  };
  window.addEventListener(HARNESS_PREFERENCES_UPDATED_EVENT, forwardPrefs);
  cleanups.push(() => window.removeEventListener(HARNESS_PREFERENCES_UPDATED_EVENT, forwardPrefs));

  const mountSwitch = () => {
    const host = document.createElement("div");
    document.body.append(host);
    const page = createAppearanceSettingsPage(rendererSettingsMessages("en"));
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: host,
      signal: scope.signal,
      runLatest: scope.runLatest.bind(scope),
    });
    if (typeof cleanup === "function") cleanups.push(cleanup);
    cleanups.push(() => scope.dispose());
    const badgeSwitch = [...host.querySelectorAll<HTMLInputElement>('input[role="switch"]')].find(
      (input) => input.id.includes("exclude-sub-conversations-from-badge"),
    );
    expect(badgeSwitch).toBeDefined();
    return badgeSwitch!;
  };

  let resolveInitialSnapshot!: (value: unknown) => void;
  const initialSnapshotPromise = new Promise((resolve) => {
    resolveInitialSnapshot = resolve;
  });
  let revision = 1;
  let exclude: boolean | undefined;
  const fakeClient = {
    getHarnessPreferences: vi.fn(async () => {
      if (revision === 1) return await initialSnapshotPromise;
      return {
        scope: "external",
        revision,
        values: {
          favorites: {},
          ...(exclude === undefined ? {} : { excludeSubConversationsFromBadge: exclude }),
        },
      };
    }),
    patchHarnessPreferences: vi.fn(async (input: { operations: unknown[] }) => {
      patched.push(...input.operations);
      const op = input.operations[0] as { kind: string; exclude?: boolean };
      if (op.kind === "subConversationBadge" && typeof op.exclude === "boolean") {
        exclude = op.exclude;
      }
      revision += 1;
      return {
        scope: "external",
        revision,
        values: { favorites: {}, excludeSubConversationsFromBadge: exclude },
      };
    }),
    subscribeHarnessPreferences: vi.fn(() => () => {}),
  } as unknown as RendererModelClient;

  // Before the initial snapshot resolves, neither Settings nor badge exclusion assumes enabled.
  prefSync.connect("local", fakeClient);
  const badgeSwitch = mountSwitch();
  await flushMicrotasks();
  expect(badgeSwitch.checked).toBe(false);
  f.bus.dispatchMessage("electron-set-badge-count", { count: 2 });
  expect(f.sentMessages.at(-1)).toEqual({ type: "electron-set-badge-count", count: 2 });

  // Once confirmed with the field omitted, both default to enabled and exclude child-1.
  resolveInitialSnapshot({
    scope: "external",
    revision: 1,
    values: { favorites: {} },
  });
  await flushMicrotasks();
  f.emitTree({ "child-1": "parent-1" });
  await flushMicrotasks();
  expect(badgeSwitch.checked).toBe(true);
  expect(f.sentMessages.at(-1)).toEqual({ type: "electron-set-badge-count", count: 1 });

  // Turning off persists false and restores raw badge count.
  badgeSwitch.checked = false;
  badgeSwitch.dispatchEvent(new Event("change"));
  await flushMicrotasks();
  expect(patched).toEqual([{ kind: "subConversationBadge", exclude: false }]);
  expect(f.sentMessages.at(-1)).toEqual({ type: "electron-set-badge-count", count: 2 });

  // Replacing the local client with a failing/unavailable client retains saved false everywhere.
  const failingClient = {
    getHarnessPreferences: vi.fn(async () => {
      throw new Error("Host unavailable");
    }),
    patchHarnessPreferences: vi.fn(async () => {
      throw new Error("Host unavailable");
    }),
    subscribeHarnessPreferences: vi.fn(() => () => {}),
  } as unknown as RendererModelClient;
  prefSync.connect("local", failingClient);
  await flushMicrotasks();

  expect(badgeSwitch.checked).toBe(false);
  expect(mountSwitch().checked).toBe(false);
  f.emitTree({ "child-1": "parent-1" });
  f.bus.dispatchMessage("electron-set-badge-count", { count: 2 });
  await flushMicrotasks();
  expect(f.sentMessages.at(-1)).toEqual({ type: "electron-set-badge-count", count: 2 });
});

it("inspectDesktopBadgeBindings verifies mounted work visibility member and accepts localThreadsAllowed false", async () => {
  const unmountedWork = createBadgeFixture({
    productMode: "work",
    mountWorkVisibilityMember: false,
    initialBadgeCount: 2,
  });
  const unmountedResult = await inspectDesktopBadgeBindings(
    unmountedWork.ownerWindow,
    unmountedWork.importModule,
  );
  expect(unmountedResult.productMode).toBe("work");
  expect(unmountedResult.workVisibilityFamily).not.toBeNull();
  expect(unmountedResult.workLocalThreadsAllowed).toBeNull();

  unmountedWork.handle.dispose();
  document.body.innerHTML = "";

  const mountedWork = createBadgeFixture({
    productMode: "work",
    mountWorkVisibilityMember: true,
    workLocalThreadsAllowed: false,
    initialBadgeCount: 2,
  });
  const mountedResult = await inspectDesktopBadgeBindings(
    mountedWork.ownerWindow,
    mountedWork.importModule,
  );
  expect(mountedResult.productMode).toBe("work");
  expect(mountedResult.workLocalThreadsAllowed).toBe(false);
});

it("emits local-host-client-changed and reconnects tree watch when local Host drops and returns under a remote Composer", async () => {
  const makeRoute = (hostId: string, requests: string[]) => ({
    hostId,
    manager: {
      sendRequest: vi.fn(async (method: string) => {
        requests.push(method);
        if (method === "codexhost/thread/tree/watch") {
          return {
            subscriptionId: `${hostId}-sub-${requests.length}`,
            snapshot: {
              revision: 1,
              parents: { "child-reconnected": "parent-1" },
              nodes: {
                "parent-1": { harnessId: "codex", status: "idle", archived: false },
                "child-reconnected": { harnessId: "codex", status: "idle", archived: false },
              },
              truncated: false,
            },
          };
        }
        return {};
      }),
      addNotificationCallback: vi.fn(() => () => {}),
    },
    policy: {
      scopedCreation: true,
      select: vi.fn(() => false),
    },
  });

  const remoteRequests: string[] = [];
  const localRequests1: string[] = [];
  const localRequests2: string[] = [];
  const remoteRoute = makeRoute("remote-1", remoteRequests);
  let activeLocalRoute: ReturnType<typeof makeRoute> | null = makeRoute("local", localRequests1);

  const routing = {
    knownHostIds: () => (activeLocalRoute ? ["local", "remote-1"] : ["remote-1"]),
    hostIdForComposer: () => "remote-1",
    forComposer: () => remoteRoute,
    forHost: (hostId: string) => (hostId === "local" ? activeLocalRoute : remoteRoute),
    dispose() {},
  };
  Object.defineProperty(window, "__codexhostHostRoutingV1", {
    configurable: true,
    value: routing,
  });
  cleanups.push(() => {
    delete (window as unknown as Record<string, unknown>).__codexhostHostRoutingV1;
  });

  const adapter = installCurrentRendererAdapter();
  cleanups.push(() => adapter.dispose());

  let lastLocal = adapter.modelControl.clientForHost?.("local") ?? null;
  let clearCount = 0;
  const receivedTrees: ThreadTreeSnapshot[] = [];
  const treeRelay = createDesktopTreeRelay(
    (cb) => adapter.modelControl.clientForHost?.("local")?.watchThreadTree?.(cb) ?? (() => {}),
  );
  const stopSub = treeRelay.subscribe((tree) => receivedTrees.push(tree));
  cleanups.push(stopSub);

  const onLocalChanged = () => {
    const next = adapter.modelControl.clientForHost?.("local") ?? null;
    if (next === lastLocal) return;
    lastLocal = next;
    clearCount += 1;
    treeRelay.reconnect();
  };
  window.addEventListener(LOCAL_HOST_CLIENT_CHANGED_EVENT, onLocalChanged);
  cleanups.push(() => window.removeEventListener(LOCAL_HOST_CLIENT_CHANGED_EVENT, onLocalChanged));

  await flushMicrotasks();
  expect(localRequests1).toContain("codexhost/thread/tree/watch");

  // Local Host disconnects while the remote Composer stays active (adapter stays ready).
  activeLocalRoute = null;
  adapter.modelControl.currentHostId?.();
  await flushMicrotasks();
  expect(clearCount).toBe(1);

  // Local Host returns with a replacement manager while the remote Composer is still active.
  activeLocalRoute = makeRoute("local", localRequests2);
  adapter.modelControl.currentHostId?.();
  await flushMicrotasks();
  expect(clearCount).toBe(2);
  expect(localRequests2).toContain("codexhost/thread/tree/watch");
  expect(receivedTrees.at(-1)?.parents).toEqual({ "child-reconnected": "parent-1" });

  // Direct A -> B replacement (no intermediate null disconnect) must install B once and leave zero leaked listeners.
  const localRequests3: string[] = [];
  let activeCallbacks = 0;
  const routeB = {
    hostId: "local",
    manager: {
      sendRequest: vi.fn(async (method: string) => {
        localRequests3.push(method);
        if (method === "codexhost/thread/tree/watch") {
          return {
            subscriptionId: `local-b-sub-${localRequests3.length}`,
            snapshot: {
              revision: 2,
              parents: { "child-direct-b": "parent-1" },
              nodes: {
                "parent-1": { harnessId: "codex", status: "idle", archived: false },
                "child-direct-b": { harnessId: "codex", status: "idle", archived: false },
              },
              truncated: false,
            },
          };
        }
        return {};
      }),
      addNotificationCallback: vi.fn(() => {
        activeCallbacks += 1;
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          activeCallbacks -= 1;
        };
      }),
    },
    policy: {
      scopedCreation: true,
      select: vi.fn(() => false),
    },
  };
  let directEvents = 0;
  const countDirect = () => {
    directEvents += 1;
  };
  window.addEventListener(LOCAL_HOST_CLIENT_CHANGED_EVENT, countDirect);
  cleanups.push(() => window.removeEventListener(LOCAL_HOST_CLIENT_CHANGED_EVENT, countDirect));

  activeLocalRoute = routeB;
  adapter.modelControl.currentHostId?.();
  await flushMicrotasks();

  expect(directEvents).toBe(1);
  expect(clearCount).toBe(3);
  expect(localRequests3.filter((method) => method === "codexhost/thread/tree/watch")).toHaveLength(
    1,
  );
  expect(receivedTrees.at(-1)?.parents).toEqual({ "child-direct-b": "parent-1" });

  stopSub();
  adapter.dispose();
  expect(activeCallbacks).toBe(0);
});
