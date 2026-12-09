import {
  readRendererAppScope,
  type RendererAppScope,
} from "@codexhost/desktop-control/renderer-bindings";
import type { ThreadTreeSnapshot } from "@codexhost/shared-contracts";
import { loadCodexNativeModule, loadCodexNativeServices } from "./codex-native-services.js";
import {
  isNativeSidebarUnread,
  isNativeThreadReadState,
  type NativeSidebarUnread,
  type NativeThreadReadState,
} from "./codex-thread-unread.js";
import {
  HARNESS_PREFERENCES_UPDATED_EVENT,
  rendererLastConfirmedHarnessPreferences,
} from "./renderer-harness-preferences.js";

const BADGE_MESSAGE_TYPE = "electron-set-badge-count";
const MESSAGE_FROM_VIEW_EVENT = "codex-message-from-view";
const MAX_VISITED_FIBERS = 50_000;
const MAX_HOOKS_PER_FIBER = 150;
const STARTUP_RETRY_DELAYS_MS = [150, 300, 600, 1200, 2400, 4800] as const;

export interface NativeMessageBus {
  handlers: Map<string, unknown> | Record<string, unknown>;
  dispatchHostMessage(message: unknown): void;
  dispatchMessage(type: string, payload?: Record<string, unknown>): unknown;
}

interface SidebarThreadKeysSnapshot {
  readonly allSidebarThreadKeys: readonly string[];
  readonly pinnedThreadKeys: readonly string[];
  readonly unpinnedThreadKeys: readonly string[];
}

interface AutomationUnreadSnapshot {
  readonly automationThreadIds: ReadonlySet<string>;
  readonly unreadAutomationThreadIds: ReadonlySet<string>;
  readonly automationDisplayNames: ReadonlyMap<string, string>;
  readonly unreadRunCount: number;
}

interface WorkVisibilitySnapshot {
  readonly localThreadsAllowed: boolean;
  readonly cloudThreadsAllowed: boolean;
}

export interface DesktopBadgeBindings {
  readonly messageBus: NativeMessageBus | null;
  readonly readState: NativeThreadReadState | null;
  readonly sidebarUnread: NativeSidebarUnread | null;
  readonly sidebarKeysSelector: unknown;
  readonly automationUnreadSelector: unknown;
  readonly productModeSelector: unknown;
  readonly productMode: "codex" | "work" | null;
  readonly workVisibilityFamily: unknown;
  readonly workLocalThreadsAllowed: boolean | null;
  readonly mountedBadgeCount: number | null;
}

export interface DesktopAppBadgeExclusionOptions {
  readonly watchTree: (receive: (snapshot: ThreadTreeSnapshot) => void) => () => void;
  readonly readExcludePreference?: () => boolean;
  readonly importModule?: (url: string) => Promise<Record<string, unknown>>;
}

export interface DesktopAppBadgeExclusionHandle {
  /** Drops cached child IDs when the local Host disconnects so stale exclusions never linger. */
  clearTree(): void;
  dispose(): void;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

const isValidBadgeCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

function hasNavigationRouteHandler(handlers: unknown): boolean {
  if (handlers instanceof Map) return handlers.has("navigate-to-route");
  if (!record(handlers)) return false;
  return (
    Object.hasOwn(handlers, "navigate-to-route") &&
    Reflect.get(handlers, "navigate-to-route") != null
  );
}

/** Codex Desktop's renderer-to-host message bus (`electron-set-badge-count` passes through here). */
export function isNativeMessageBus(value: unknown): value is NativeMessageBus {
  if (!record(value)) return false;
  return (
    hasNavigationRouteHandler(value.handlers) &&
    typeof value.dispatchHostMessage === "function" &&
    typeof value.dispatchMessage === "function"
  );
}

function hasCachedBinding(scope: RendererAppScope, selector: unknown): boolean {
  if (!record(selector) || selector.cache !== "cached" || typeof selector.resolve !== "function") {
    return false;
  }
  const cachedBindings = Reflect.get(scope.node, "cachedBindings");
  if (!record(cachedBindings) || typeof cachedBindings.has !== "function") return false;
  try {
    return (
      (cachedBindings.has as (key: unknown) => boolean).call(cachedBindings, selector) === true
    );
  } catch {
    return false;
  }
}

function readCachedSelector(scope: RendererAppScope, selector: unknown): unknown {
  if (!hasCachedBinding(scope, selector)) return undefined;
  try {
    return scope.get(selector);
  } catch {
    return undefined;
  }
}

function isSidebarThreadKeysSnapshot(value: unknown): value is SidebarThreadKeysSnapshot {
  if (!record(value) || Object.keys(value).length !== 3) return false;
  return (
    isStringArray(value.allSidebarThreadKeys) &&
    isStringArray(value.pinnedThreadKeys) &&
    isStringArray(value.unpinnedThreadKeys)
  );
}

function isAutomationUnreadSnapshot(value: unknown): value is AutomationUnreadSnapshot {
  if (!record(value) || Object.keys(value).length !== 4) return false;
  return (
    value.automationThreadIds instanceof Set &&
    value.unreadAutomationThreadIds instanceof Set &&
    value.automationDisplayNames instanceof Map &&
    typeof value.unreadRunCount === "number"
  );
}

function isWorkVisibilitySnapshot(value: unknown): value is WorkVisibilitySnapshot {
  if (!record(value) || Object.keys(value).length !== 2) return false;
  return (
    typeof value.localThreadsAllowed === "boolean" && typeof value.cloudThreadsAllowed === "boolean"
  );
}

function isSidebarProductModeHelper(value: unknown): boolean {
  if (typeof value !== "function" || value.length !== 3) return false;
  try {
    const source = Function.prototype.toString.call(value);
    return source.includes("sidebarProductMode") && source.includes("sidebarProductModeAccountKey");
  } catch {
    return false;
  }
}

/**
 * Matches Desktop's already-mounted sidebar keys selector (`N42N.bd`) via `cachedBindings.has`
 * (a `WeakMap` in Desktop), so `scope.get` never mounts uninstantiated selectors.
 */
export function isSidebarThreadKeysSelectorForScope(
  scope: RendererAppScope,
  value: unknown,
): value is object {
  return isSidebarThreadKeysSnapshot(readCachedSelector(scope, value));
}

/** Matches Desktop's already-mounted automation unread selector (`btvb.P`). */
export function isAutomationUnreadSelectorForScope(
  scope: RendererAppScope,
  value: unknown,
): value is object {
  return isAutomationUnreadSnapshot(readCachedSelector(scope, value));
}

/** Matches Desktop's active product-mode selector (`"codex"` | `"work"`) from its co-exported helper module. */
export function matchProductModeSelectorFromExports(
  scope: RendererAppScope,
  values: readonly unknown[],
): object | null {
  if (!values.some(isSidebarProductModeHelper)) return null;
  let matched: object | null = null;
  for (const value of values) {
    const current = readCachedSelector(scope, value);
    if (current !== "codex" && current !== "work") continue;
    if (matched !== null && matched !== value) return null;
    matched = value as object;
  }
  return matched;
}

/**
 * Finds Desktop's unique `readable-family` keyed by `"codex"` / `"work"` that reports
 * `{ localThreadsAllowed, cloudThreadsAllowed }`. Only already-mounted keys are read.
 */
export function findWorkVisibilityFamily(scope: RendererAppScope): unknown {
  const familyBindings = scope.node.familyBindings;
  if (!(familyBindings instanceof Map)) return null;
  const matches = new Set<unknown>();
  for (const [family, members] of familyBindings.entries()) {
    if (!record(family) || family.kind !== "readable-family") continue;
    if (!(members instanceof Map)) continue;
    const mountedKey = members.has("work") ? "work" : members.has("codex") ? "codex" : null;
    if (!mountedKey) continue;
    let value: unknown;
    try {
      value = scope.get(family, mountedKey);
    } catch {
      continue;
    }
    if (!isWorkVisibilitySnapshot(value)) continue;
    matches.add(family);
    if (matches.size > 1) return null;
  }
  return matches.size === 1 ? [...matches][0] : null;
}

function readBadgeCountFromFiber(fiber: Record<string, unknown>): number | null {
  if (typeof fiber.type !== "function") return null;
  let source: string;
  try {
    source = Function.prototype.toString.call(fiber.type);
  } catch {
    return null;
  }
  if (!source.includes(BADGE_MESSAGE_TYPE)) return null;
  let hook: unknown = fiber.memoizedState;
  for (let index = 0; record(hook) && index < MAX_HOOKS_PER_FIBER; index += 1) {
    const state = hook.memoizedState;
    if (
      record(state) &&
      typeof state.create === "function" &&
      Array.isArray(state.deps) &&
      state.deps.length === 1 &&
      isValidBadgeCount(state.deps[0])
    ) {
      try {
        if (Function.prototype.toString.call(state.create).includes(BADGE_MESSAGE_TYPE)) {
          return state.deps[0];
        }
      } catch {
        // Ignore unreadable effect callbacks.
      }
    }
    hook = hook.next;
  }
  return null;
}

/**
 * Reads Desktop's last-dispatched badge count from the committed React root fiber when
 * codexhost attaches after Desktop already emitted its initial `electron-set-badge-count`.
 */
export function readMountedDesktopBadgeCount(doc: Document): number | null {
  const container = doc.getElementById("root");
  if (!record(container)) return null;
  const containerKey = Object.getOwnPropertyNames(container).find((name) =>
    name.startsWith("__reactContainer$"),
  );
  const first = containerKey ? Reflect.get(container, containerKey) : null;
  if (!record(first)) return null;
  // The container marker can point at the previous commit's alternate HostRoot fiber.
  const committed =
    record(first.stateNode) && record(first.stateNode.current) ? first.stateNode.current : first;

  const stack: Record<string, unknown>[] = [committed];
  const seen = new Set<unknown>();
  let matched: number | null = null;
  while (stack.length && seen.size < MAX_VISITED_FIBERS) {
    const fiber = stack.pop()!;
    if (seen.has(fiber)) continue;
    seen.add(fiber);
    const count = readBadgeCountFromFiber(fiber);
    if (count !== null) {
      if (matched !== null && matched !== count) return null;
      matched = count;
    }
    if (record(fiber.sibling)) stack.push(fiber.sibling);
    if (record(fiber.child)) stack.push(fiber.child);
  }
  return matched;
}

function readMountedWorkVisibility(
  scope: RendererAppScope,
  workVisibilityFamily: unknown,
): WorkVisibilitySnapshot | null {
  if (!workVisibilityFamily) return null;
  const members = scope.node.familyBindings?.get(workVisibilityFamily);
  if (!(members instanceof Map) || !members.has("work")) return null;
  try {
    const value = scope.get(workVisibilityFamily, "work");
    return isWorkVisibilitySnapshot(value) ? value : null;
  } catch {
    return null;
  }
}

/** Read-only discovery snapshot used by tooling probes to verify live Desktop compatibility. */
export async function inspectDesktopBadgeBindings(
  ownerWindow: Window,
  importModule?: (url: string) => Promise<Record<string, unknown>>,
): Promise<DesktopBadgeBindings> {
  const scope = readRendererAppScope(ownerWindow.document);
  const [
    messageBus,
    readState,
    sidebarUnread,
    sidebarKeysSelector,
    automationUnreadSelector,
    productModeSelector,
  ] = await Promise.all([
    loadCodexNativeServices(ownerWindow, isNativeMessageBus, importModule).catch(() => null),
    loadCodexNativeServices(ownerWindow, isNativeThreadReadState, importModule).catch(() => null),
    loadCodexNativeServices(ownerWindow, isNativeSidebarUnread, importModule).catch(() => null),
    scope
      ? loadCodexNativeServices(
          ownerWindow,
          (value): value is object => isSidebarThreadKeysSelectorForScope(scope, value),
          importModule,
        ).catch(() => null)
      : Promise.resolve(null),
    scope
      ? loadCodexNativeServices(
          ownerWindow,
          (value): value is object => isAutomationUnreadSelectorForScope(scope, value),
          importModule,
        ).catch(() => null)
      : Promise.resolve(null),
    scope
      ? loadCodexNativeModule(
          ownerWindow,
          (values) => matchProductModeSelectorFromExports(scope, values),
          importModule,
        ).catch(() => null)
      : Promise.resolve(null),
  ]);
  const rawProductMode =
    scope && productModeSelector ? readCachedSelector(scope, productModeSelector) : undefined;
  const productMode =
    rawProductMode === "codex" || rawProductMode === "work" ? rawProductMode : null;
  const workVisibilityFamily = scope ? findWorkVisibilityFamily(scope) : null;
  const workVisibility = scope ? readMountedWorkVisibility(scope, workVisibilityFamily) : null;
  return {
    messageBus,
    readState,
    sidebarUnread,
    sidebarKeysSelector,
    automationUnreadSelector,
    productModeSelector,
    productMode,
    workVisibilityFamily,
    workLocalThreadsAllowed: workVisibility ? workVisibility.localThreadsAllowed : null,
    mountedBadgeCount: readMountedDesktopBadgeCount(ownerWindow.document),
  };
}

function delegatedChildIds(snapshot: ThreadTreeSnapshot): Set<string> {
  const children = new Set<string>();
  for (const [childId, parentId] of Object.entries(snapshot.parents)) {
    if (childId && parentId && childId !== parentId) children.add(childId);
  }
  return children;
}

/**
 * Excludes unread delegated sub-conversations from Codex Desktop's OS app icon badge
 * (`electron-set-badge-count`) without mutating Desktop's persisted unread state, so
 * sidebar unread markers remain intact and toggling the preference takes effect immediately.
 */
export function installDesktopAppBadgeExclusion(
  ownerWindow: Window,
  options: DesktopAppBadgeExclusionOptions,
): DesktopAppBadgeExclusionHandle {
  const readPreference =
    options.readExcludePreference ??
    (() => {
      const snapshot = rendererLastConfirmedHarnessPreferences("local");
      return snapshot ? (snapshot.values.excludeSubConversationsFromBadge ?? true) : false;
    });

  let disposed = false;
  let excludeEnabled = readPreference();
  let desktopBadgeCount: number | null = null;
  let lastSentBadgeCount: number | null = null;
  let excludedChildUnreadCount = 0;
  let reconciling = false;

  let childIds = new Set<string>();
  let stopTree: (() => void) | null = null;
  let stopState: (() => void) | null = null;
  let stopScope: (() => void) | null = null;
  let scopeRevision = 0;
  let busRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let unreadRetryTimer: ReturnType<typeof setTimeout> | undefined;

  let wrappedBus: NativeMessageBus | null = null;
  let originalDispatchMessage: NativeMessageBus["dispatchMessage"] | null = null;
  let wrappedDispatchMessage: NativeMessageBus["dispatchMessage"] | null = null;
  let busLoading: Promise<NativeMessageBus | null> | undefined;

  let nativeReadState: NativeThreadReadState | null = null;
  let nativeSidebarUnread: NativeSidebarUnread | null = null;
  let nativeSidebarKeysSelector: unknown = null;
  let nativeAutomationUnreadSelector: unknown = null;
  let nativeProductModeSelector: unknown = null;
  let unreadDiscoveryInFlight: Promise<void> | undefined;

  const clearBusRetry = () => {
    if (busRetryTimer !== undefined) {
      clearTimeout(busRetryTimer);
      busRetryTimer = undefined;
    }
  };
  const clearUnreadRetry = () => {
    if (unreadRetryTimer !== undefined) {
      clearTimeout(unreadRetryTimer);
      unreadRetryTimer = undefined;
    }
  };

  const computeEffectiveCount = (rawCount: number): number =>
    excludeEnabled ? Math.max(0, rawCount - excludedChildUnreadCount) : rawCount;

  const sendBadgeCount = (count: number) => {
    lastSentBadgeCount = count;
    if (wrappedBus && originalDispatchMessage) {
      reconciling = true;
      try {
        originalDispatchMessage.call(wrappedBus, BADGE_MESSAGE_TYPE, { count });
      } catch {
        // Ignore bridge send failures during window teardown.
      } finally {
        reconciling = false;
      }
      return;
    }
    const bridge = Reflect.get(ownerWindow, "electronBridge");
    const send = record(bridge) ? Reflect.get(bridge, "sendMessageFromView") : null;
    if (typeof send === "function") {
      try {
        void Promise.resolve(
          (send as (message: unknown) => unknown).call(bridge, {
            type: BADGE_MESSAGE_TYPE,
            count,
          }),
        ).catch(() => {});
      } catch {
        // Ignore bridge send failures during window teardown.
      }
    }
  };

  const hydrateDesktopBadgeCount = () => {
    if (desktopBadgeCount !== null) return;
    const mounted = readMountedDesktopBadgeCount(ownerWindow.document);
    if (mounted !== null) {
      desktopBadgeCount = mounted;
      lastSentBadgeCount = mounted;
    }
  };

  const reconcileBadge = () => {
    if (disposed) return;
    hydrateDesktopBadgeCount();
    if (desktopBadgeCount === null) return;
    const next = computeEffectiveCount(desktopBadgeCount);
    if (next === lastSentBadgeCount) return;
    sendBadgeCount(next);
  };

  const setExcludedCount = (next: number) => {
    if (excludedChildUnreadCount === next) return;
    excludedChildUnreadCount = next;
    reconcileBadge();
  };

  const stopUnreadWatch = () => {
    scopeRevision += 1;
    clearUnreadRetry();
    stopScope?.();
    stopScope = null;
    stopState?.();
    stopState = null;
  };

  const hasAllUnreadBindings = () =>
    Boolean(
      nativeReadState &&
      nativeSidebarUnread &&
      nativeSidebarKeysSelector &&
      nativeAutomationUnreadSelector &&
      nativeProductModeSelector,
    );

  const attachUnreadWatch = (attempt = 0) => {
    stopUnreadWatch();
    if (disposed || !excludeEnabled || childIds.size === 0) {
      setExcludedCount(0);
      return;
    }
    if (!hasAllUnreadBindings()) {
      ensureUnreadBindings(attempt);
      return;
    }
    const state = nativeReadState!;
    const unread = nativeSidebarUnread!;
    const sidebarKeysSelector = nativeSidebarKeysSelector!;
    const automationUnreadSelector = nativeAutomationUnreadSelector!;
    const productModeSelector = nativeProductModeSelector!;

    const refresh = (scopeAttempt = 0) => {
      clearUnreadRetry();
      const current = ++scopeRevision;
      stopScope?.();
      stopScope = null;
      if (disposed || !excludeEnabled || childIds.size === 0) {
        setExcludedCount(0);
        return;
      }
      const scope = readRendererAppScope(ownerWindow.document);
      if (!scope) {
        setExcludedCount(0);
        const delay = STARTUP_RETRY_DELAYS_MS[scopeAttempt];
        if (!disposed && delay !== undefined) {
          unreadRetryTimer = setTimeout(() => {
            unreadRetryTimer = undefined;
            if (!disposed && current === scopeRevision) refresh(scopeAttempt + 1);
          }, delay);
        }
        return;
      }
      try {
        const ready = () => {
          const saved = state.read();
          return state.isReady() && record(saved) && Array.isArray(saved.local);
        };
        if (!ready()) {
          setExcludedCount(0);
          return;
        }
        let workVisibilityFamily: unknown = null;
        const identity = state.identityKey();
        const closeScope = scope.watch(({ get }) => {
          if (disposed || current !== scopeRevision) return;
          try {
            if (!ready() || identity !== state.identityKey()) {
              setExcludedCount(0);
              return;
            }
            const productMode = get(productModeSelector);
            if (productMode !== "codex" && productMode !== "work") {
              setExcludedCount(0);
              return;
            }
            if (productMode === "work") {
              workVisibilityFamily ??= findWorkVisibilityFamily(scope);
              if (!workVisibilityFamily) {
                setExcludedCount(0);
                return;
              }
              const visibility = get(workVisibilityFamily, "work");
              if (
                !isWorkVisibilitySnapshot(visibility) ||
                visibility.localThreadsAllowed !== true
              ) {
                setExcludedCount(0);
                return;
              }
            }
            const sidebar = get(sidebarKeysSelector);
            const automations = get(automationUnreadSelector);
            if (!isSidebarThreadKeysSnapshot(sidebar) || !isAutomationUnreadSnapshot(automations)) {
              setExcludedCount(0);
              return;
            }
            const visibleKeys = new Set(sidebar.allSidebarThreadKeys);
            const pinnedKeys = new Set(sidebar.pinnedThreadKeys);
            let excluded = 0;
            for (const id of childIds) {
              const key = `local:${id}`;
              if (
                !visibleKeys.has(key) ||
                pinnedKeys.has(key) ||
                automations.unreadAutomationThreadIds.has(id)
              ) {
                continue;
              }
              if (unread(get, key) === true) excluded += 1;
            }
            setExcludedCount(excluded);
          } catch {
            setExcludedCount(0);
          }
        });
        if (disposed || current !== scopeRevision) closeScope();
        else stopScope = closeScope;
      } catch {
        setExcludedCount(0);
      }
    };

    try {
      stopState = state.subscribe({ type: "snapshot", listener: () => refresh(0) });
      refresh(0);
    } catch {
      stopUnreadWatch();
      setExcludedCount(0);
    }
  };

  const ensureUnreadBindings = (attempt: number) => {
    if (disposed || !excludeEnabled || childIds.size === 0) return;
    if (hasAllUnreadBindings()) {
      if (!stopState && !stopScope) attachUnreadWatch(0);
      return;
    }
    clearUnreadRetry();
    unreadDiscoveryInFlight ??= (async () => {
      const scope = readRendererAppScope(ownerWindow.document);
      const [readState, sidebarUnread, sidebarKeys, automationUnread, productMode] =
        await Promise.all([
          nativeReadState
            ? Promise.resolve(nativeReadState)
            : loadCodexNativeServices(
                ownerWindow,
                isNativeThreadReadState,
                options.importModule,
              ).catch(() => null),
          nativeSidebarUnread
            ? Promise.resolve(nativeSidebarUnread)
            : loadCodexNativeServices(
                ownerWindow,
                isNativeSidebarUnread,
                options.importModule,
              ).catch(() => null),
          nativeSidebarKeysSelector
            ? Promise.resolve(nativeSidebarKeysSelector)
            : scope
              ? loadCodexNativeServices(
                  ownerWindow,
                  (value): value is object => isSidebarThreadKeysSelectorForScope(scope, value),
                  options.importModule,
                ).catch(() => null)
              : Promise.resolve(null),
          nativeAutomationUnreadSelector
            ? Promise.resolve(nativeAutomationUnreadSelector)
            : scope
              ? loadCodexNativeServices(
                  ownerWindow,
                  (value): value is object => isAutomationUnreadSelectorForScope(scope, value),
                  options.importModule,
                ).catch(() => null)
              : Promise.resolve(null),
          nativeProductModeSelector
            ? Promise.resolve(nativeProductModeSelector)
            : scope
              ? loadCodexNativeModule(
                  ownerWindow,
                  (values) => matchProductModeSelectorFromExports(scope, values),
                  options.importModule,
                ).catch(() => null)
              : Promise.resolve(null),
        ]);
      if (readState) nativeReadState = readState;
      if (sidebarUnread) nativeSidebarUnread = sidebarUnread;
      if (sidebarKeys) nativeSidebarKeysSelector = sidebarKeys;
      if (automationUnread) nativeAutomationUnreadSelector = automationUnread;
      if (productMode) nativeProductModeSelector = productMode;
    })().finally(() => {
      unreadDiscoveryInFlight = undefined;
    });

    void unreadDiscoveryInFlight.then(() => {
      if (disposed || !excludeEnabled || childIds.size === 0) return;
      if (hasAllUnreadBindings()) {
        attachUnreadWatch(0);
        reconcileBadge();
        return;
      }
      setExcludedCount(0);
      const delay = STARTUP_RETRY_DELAYS_MS[attempt];
      if (delay !== undefined) {
        unreadRetryTimer = setTimeout(() => {
          unreadRetryTimer = undefined;
          ensureUnreadBindings(attempt + 1);
        }, delay);
      }
    });
  };

  const attachMessageBus = (bus: NativeMessageBus) => {
    if (wrappedBus === bus || disposed) return;
    const original = bus.dispatchMessage;
    const wrapped: NativeMessageBus["dispatchMessage"] = (type, payload) => {
      if (disposed) return original.call(bus, type, payload);
      if (type === BADGE_MESSAGE_TYPE && record(payload) && isValidBadgeCount(payload.count)) {
        desktopBadgeCount = payload.count;
        const next = computeEffectiveCount(payload.count);
        lastSentBadgeCount = next;
        reconciling = true;
        try {
          return original.call(bus, type, { ...payload, count: next });
        } finally {
          reconciling = false;
        }
      }
      return original.call(bus, type, payload);
    };
    try {
      bus.dispatchMessage = wrapped;
      wrappedBus = bus;
      originalDispatchMessage = original;
      wrappedDispatchMessage = wrapped;
    } catch {
      // Fall back to `codex-message-from-view` + `electronBridge.sendMessageFromView`.
    }
  };

  const discoverMessageBus = (attempt: number) => {
    if (disposed || wrappedBus) return;
    clearBusRetry();
    busLoading ??= loadCodexNativeServices(
      ownerWindow,
      isNativeMessageBus,
      options.importModule,
    ).then(
      (bus) => {
        if (!bus) busLoading = undefined;
        return bus;
      },
      () => {
        busLoading = undefined;
        return null;
      },
    );
    void busLoading.then((bus) => {
      if (disposed) return;
      if (bus) {
        attachMessageBus(bus);
        reconcileBadge();
        return;
      }
      const delay = STARTUP_RETRY_DELAYS_MS[attempt];
      if (delay !== undefined) {
        busRetryTimer = setTimeout(() => {
          busRetryTimer = undefined;
          discoverMessageBus(attempt + 1);
        }, delay);
      }
    });
  };

  const startTreeSubscription = () => {
    if (stopTree || disposed || !excludeEnabled) return;
    try {
      stopTree = options.watchTree((snapshot) => {
        if (disposed) return;
        const nextIds = delegatedChildIds(snapshot);
        const unchanged =
          nextIds.size === childIds.size && [...nextIds].every((id) => childIds.has(id));
        if (unchanged) return;
        childIds = nextIds;
        if (childIds.size === 0) {
          stopUnreadWatch();
          setExcludedCount(0);
          return;
        }
        if (hasAllUnreadBindings()) attachUnreadWatch(0);
        else ensureUnreadBindings(0);
      });
    } catch {
      stopTree = null;
    }
  };

  const stopTreeSubscription = () => {
    stopTree?.();
    stopTree = null;
    childIds = new Set<string>();
  };

  const onMessageFromView = (event: Event) => {
    if (disposed || reconciling) return;
    const detail = (event as CustomEvent).detail;
    if (!record(detail) || detail.type !== BADGE_MESSAGE_TYPE || !isValidBadgeCount(detail.count)) {
      return;
    }
    desktopBadgeCount = detail.count;
    lastSentBadgeCount = detail.count;
    reconcileBadge();
  };

  const onPreferencesUpdated = (event: Event) => {
    if (disposed) return;
    const detail = (event as CustomEvent<{ hostId?: string }>).detail;
    if (detail?.hostId && detail.hostId !== "local") return;
    const next = readPreference();
    if (next === excludeEnabled) return;
    excludeEnabled = next;
    if (excludeEnabled) {
      startTreeSubscription();
      if (!wrappedBus) discoverMessageBus(0);
      if (childIds.size > 0) {
        if (hasAllUnreadBindings()) attachUnreadWatch(0);
        else ensureUnreadBindings(0);
      }
    } else {
      stopUnreadWatch();
      stopTreeSubscription();
      excludedChildUnreadCount = 0;
    }
    reconcileBadge();
  };

  ownerWindow.addEventListener(MESSAGE_FROM_VIEW_EVENT, onMessageFromView);
  ownerWindow.addEventListener(HARNESS_PREFERENCES_UPDATED_EVENT, onPreferencesUpdated);

  if (excludeEnabled) startTreeSubscription();
  discoverMessageBus(0);

  return {
    clearTree() {
      if (disposed || childIds.size === 0) return;
      childIds = new Set<string>();
      stopUnreadWatch();
      setExcludedCount(0);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearBusRetry();
      stopUnreadWatch();
      stopTreeSubscription();
      ownerWindow.removeEventListener(MESSAGE_FROM_VIEW_EVENT, onMessageFromView);
      ownerWindow.removeEventListener(HARNESS_PREFERENCES_UPDATED_EVENT, onPreferencesUpdated);
      const bus = wrappedBus;
      const original = originalDispatchMessage;
      if (bus && original && bus.dispatchMessage === wrappedDispatchMessage) {
        try {
          bus.dispatchMessage = original;
        } catch {
          // Ignore non-writable cleanup failure.
        }
      }
      if (desktopBadgeCount !== null && lastSentBadgeCount !== desktopBadgeCount) {
        sendBadgeCount(desktopBadgeCount);
      }
      wrappedBus = null;
      originalDispatchMessage = null;
      wrappedDispatchMessage = null;
    },
  };
}
