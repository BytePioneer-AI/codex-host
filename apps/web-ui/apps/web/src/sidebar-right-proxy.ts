/**
 * Lightweight Tier-0 eager proxy for `sidebarRight` and `sidebarRightTabs`.
 *
 * Satisfies `@deepseek-ai/dsh-client-ui-chat`'s `inject: ["sidebarRight"]` and
 * early tab/panel registrations on first paint without bundling `ui-sidebar-right`,
 * `ui-dockkit`, `picomatch`, or right-sidebar CSS into `index-*.js`.
 *
 * Hydrates `@deepseek-ai/dsh-client-ui-sidebar-right/client` dynamically inside
 * an isolated Cordis child scope (`ctx.isolate("sidebarRight").isolate("sidebarRightTabs")`)
 * on first open/toggle/ready-subscribe/tab-registration or post-paint hydration,
 * replaying all active registrations and queued calls without tearing down any
 * dependent plugin fiber.
 */
import type { Context } from "@deepseek-ai/cordis";
import { notifySubscribers, type ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { MainPanelId, RightbarFocusPolicy } from "@deepseek-ai/dsh-client-ui-layout/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type {
  FloatRect,
  PaneId,
  SidebarRightCloseHandler,
  SidebarRightGuideBox,
  SidebarRightOpenResourceOptions,
  SidebarRightOpenTab,
  SidebarRightOpenTabOptions,
  SidebarRightTabClaim,
  SidebarRightTabDefinition,
  SidebarRightTarget,
  TabId,
  TabRecord,
} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";

type RealController = Context["sidebarRight"];
type RealTabs = Context["sidebarRightTabs"];
type RealPluginModule = {
  readonly inject?: readonly string[];
  readonly apply: (ctx: Context) => unknown;
};

interface BridgeObservable<T> extends ObservableSnapshot<T> {
  attach(source: ObservableSnapshot<T>): () => void;
  setFallback(value: T): void;
}

interface PendingReg<T> {
  readonly payload: T;
  disposed: boolean;
  realDispose: (() => void) | undefined;
  fallbackUnsub?: (() => void) | undefined;
}

type QueuedAction = (real: RealController, tabs: RealTabs) => void;

const EMPTY_OPEN_TABS: readonly SidebarRightOpenTab[] = Object.freeze([]);
const EMPTY_RECORDS: readonly TabRecord[] = Object.freeze([]);
const EMPTY_DEFS: readonly SidebarRightTabDefinition[] = Object.freeze([]);
const EMPTY_GUIDE: readonly SidebarRightGuideBox[] = Object.freeze([]);
const PROXY_PANE_ID = "__sidebar_right_proxy__" as PaneId;
const REPLAY_TIMEOUT_MS = 5000;

function createBridge<T>(initial: T, onSubscribe?: () => void): BridgeObservable<T> {
  let fallback = initial;
  let source: ObservableSnapshot<T> | undefined;
  const listeners = new Set<() => void>();
  const notify = (): void => notifySubscribers(listeners, "[sidebar-right-proxy]");
  return {
    getSnapshot: () => (source !== undefined ? source.getSnapshot() : fallback),
    subscribe(listener) {
      listeners.add(listener);
      if (source === undefined) onSubscribe?.();
      return () => {
        listeners.delete(listener);
      };
    },
    setFallback(value) {
      if (source !== undefined || Object.is(fallback, value)) return;
      fallback = value;
      notify();
    },
    attach(next) {
      const prev = source !== undefined ? source.getSnapshot() : fallback;
      source = next;
      const unsub = next.subscribe(notify);
      if (!Object.is(prev, next.getSnapshot())) notify();
      return () => {
        unsub();
        if (source === next) source = undefined;
      };
    },
  };
}

function scheduleAfterPaint(task: () => void): () => void {
  if (typeof requestAnimationFrame === "function") {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const raf = requestAnimationFrame(() => {
      timer = setTimeout(task, 0);
    });
    return () => {
      cancelAnimationFrame(raf);
      if (timer !== undefined) clearTimeout(timer);
    };
  }
  const timer = setTimeout(task, 0);
  return () => clearTimeout(timer);
}

/** Required services matching `@deepseek-ai/dsh-client-ui-sidebar-right/client`. */
export const inject = [
  "slots",
  "layout",
  "locale",
  "resources",
  "sessions",
  "uiSession",
  "shortcuts",
];

/** Create a lazy proxy plugin (parameterized loader for unit testing). */
export function createSidebarRightProxyPlugin(loadReal: () => Promise<RealPluginModule>) {
  return {
    name: "sidebar-right-lazy-proxy",
    inject,
    apply(ctx: Context): void {
      let disposed = false;
      let realController: RealController | undefined;
      let realTabs: RealTabs | undefined;
      let loadPromise: Promise<void> | undefined;
      let scheduledCancel: (() => void) | undefined;
      let hasProxyFocusPolicy = false;
      const cleanups: (() => void)[] = [];
      const timers = new Set<ReturnType<typeof setTimeout>>();
      const queue: QueuedAction[] = [];

      const pendingTabs: PendingReg<SidebarRightTabDefinition>[] = [];
      const tabListeners = new Set<() => void>();
      let localTabs: readonly SidebarRightTabDefinition[] = EMPTY_DEFS;

      const panelSessions = new Map<
        MainPanelId,
        PendingReg<{ panelId: MainPanelId; session: ObservableSnapshot<SessionId | undefined> }>
      >();
      const closeHandlers: PendingReg<{ kind: string; handler: SidebarRightCloseHandler }>[] = [];

      const refreshLocalTabs = (): void => {
        const byKind = new Map<string, SidebarRightTabDefinition>();
        for (const item of pendingTabs) {
          if (!item.disposed) byKind.set(item.payload.kind, item.payload);
        }
        localTabs = Object.freeze([...byKind.values()]);
        notifySubscribers(tabListeners, "[sidebar-right-proxy] tabs");
      };

      const ensureLoaded = (): Promise<void> => {
        if (disposed || (realController !== undefined && realTabs !== undefined)) {
          return Promise.resolve();
        }
        if (loadPromise !== undefined) return loadPromise;
        scheduledCancel?.();
        scheduledCancel = undefined;
        loadPromise = (async () => {
          const mod = await loadReal();
          if (disposed) return;
          const isolated = ctx.isolate("sidebarRight").isolate("sidebarRightTabs");
          await isolated.plugin(mod as never, undefined as never).await();
          if (disposed) return;
          const controller = isolated.get("sidebarRight");
          const tabs = isolated.get("sidebarRightTabs");
          if (controller === undefined || tabs === undefined) {
            throw new Error("sidebar-right-proxy: real plugin did not provide sidebarRight faces");
          }
          realController = controller;
          realTabs = tabs;

          for (const item of panelSessions.values()) {
            item.fallbackUnsub?.();
            item.fallbackUnsub = undefined;
            if (!item.disposed) {
              item.realDispose = controller.registerPanelSession(
                item.payload.panelId,
                item.payload.session,
              );
            }
          }
          for (const item of closeHandlers) {
            if (!item.disposed) {
              item.realDispose = controller.registerCloseHandler(
                item.payload.kind,
                item.payload.handler,
              );
            }
          }
          for (const item of pendingTabs) {
            if (!item.disposed) {
              try {
                item.realDispose = tabs.register(item.payload);
              } catch (error: unknown) {
                console.error("[sidebar-right-proxy] tab replay failed:", error);
              }
            }
          }
          cleanups.push(
            tabs.subscribe(() => notifySubscribers(tabListeners, "[sidebar-right-proxy] tabs")),
          );
          notifySubscribers(tabListeners, "[sidebar-right-proxy] tabs");

          stopMountedFallback();
          cleanups.push(
            mounted.attach(controller.mounted),
            ready.attach(controller.ready),
            expanded.attach(controller.expanded),
            activeTab.attach(controller.activeTab),
            activeTabHost.attach(controller.activeTabHost),
            openTabs.attach(controller.openTabs),
          );

          for (const action of queue.splice(0, queue.length)) {
            try {
              action(controller, tabs);
            } catch (error: unknown) {
              console.error("[sidebar-right-proxy] queued call failed:", error);
            }
          }
        })().catch((error: unknown) => {
          loadPromise = undefined;
          console.error("[sidebar-right-proxy] hydrate failed:", error);
        });
        return loadPromise;
      };

      const waitAndRun = (
        predicate: () => boolean,
        sources: readonly { subscribe(listener: () => void): () => void }[],
        run: () => void,
      ): void => {
        if (disposed) return;
        if (predicate()) {
          run();
          return;
        }
        let done = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const unsubs: (() => void)[] = [];
        const finish = (): void => {
          if (done || disposed) return;
          done = true;
          if (timer !== undefined) {
            clearTimeout(timer);
            timers.delete(timer);
          }
          for (const unsub of unsubs) unsub();
          try {
            run();
          } catch (error: unknown) {
            console.error("[sidebar-right-proxy] deferred action failed:", error);
          }
        };
        const check = (): void => {
          if (!done && !disposed && predicate()) finish();
        };
        for (const src of sources) unsubs.push(src.subscribe(check));
        check();
        if (!done) {
          timer = setTimeout(finish, REPLAY_TIMEOUT_MS);
          timers.add(timer);
        }
      };

      const enqueueOpen = (
        sessionId: SessionId | undefined,
        isTabReady: (tabs: RealTabs) => boolean,
        run: (real: RealController) => void,
      ): void => {
        const action: QueuedAction = (real, tabs) => {
          waitAndRun(
            () => {
              const current = real.ready.getSnapshot();
              if (sessionId !== undefined ? current !== sessionId : current === undefined) {
                return false;
              }
              const readyTab = isTabReady(tabs);
              if (!readyTab && !real.isExpanded()) real.toggleExpanded();
              return readyTab;
            },
            [real.ready, tabs],
            () => run(real),
          );
        };
        if (realController !== undefined && realTabs !== undefined) {
          action(realController, realTabs);
          return;
        }
        queue.push(action);
        void ensureLoaded();
      };

      const mounted = createBridge<SessionId | undefined>(undefined);
      const ready = createBridge<SessionId | undefined>(undefined, () => {
        void ensureLoaded();
      });
      const expanded = createBridge<boolean>(false);
      const activeTab = createBridge<TabRecord | undefined>(undefined);
      const activeTabHost = createBridge<"dock" | "float" | undefined>(undefined);
      const openTabs = createBridge<readonly SidebarRightOpenTab[]>(EMPTY_OPEN_TABS);

      const syncFallbackMounted = (): void => {
        if (realController !== undefined) return;
        const activePanelId = ctx.layout.panelInfo.getSnapshot().activePanelId;
        mounted.setFallback(
          activePanelId === null
            ? (ctx.uiSession.adapter.current.getSnapshot().key as SessionId | undefined)
            : panelSessions.get(activePanelId)?.payload.session.getSnapshot(),
        );
      };

      const unsubCurrent = ctx.uiSession.adapter.current.subscribe(syncFallbackMounted);
      const unsubPanel = ctx.layout.panelInfo.subscribe(syncFallbackMounted);
      syncFallbackMounted();
      let fallbackStopped = false;
      const stopMountedFallback = (): void => {
        if (fallbackStopped) return;
        fallbackStopped = true;
        unsubCurrent();
        unsubPanel();
        for (const item of panelSessions.values()) {
          item.fallbackUnsub?.();
          item.fallbackUnsub = undefined;
        }
      };

      const proxyTabs = {
        register(definition: SidebarRightTabDefinition): () => void {
          if (realTabs !== undefined) return realTabs.register(definition);
          const item: PendingReg<SidebarRightTabDefinition> = {
            payload: definition,
            disposed: false,
            realDispose: undefined,
          };
          pendingTabs.push(item);
          refreshLocalTabs();
          if (!disposed && loadPromise === undefined && scheduledCancel === undefined) {
            scheduledCancel = scheduleAfterPaint(() => {
              scheduledCancel = undefined;
              void ensureLoaded();
            });
          }
          return () => {
            if (item.disposed) return;
            item.disposed = true;
            item.realDispose?.();
            item.realDispose = undefined;
            const idx = pendingTabs.indexOf(item);
            if (idx >= 0) pendingTabs.splice(idx, 1);
            if (realTabs === undefined) refreshLocalTabs();
          };
        },
        entries: () => (realTabs !== undefined ? realTabs.entries() : localTabs),
        guide: () => (realTabs !== undefined ? realTabs.guide() : EMPTY_GUIDE),
        get(kind: string): SidebarRightTabDefinition | undefined {
          if (realTabs !== undefined) return realTabs.get(kind);
          for (let i = pendingTabs.length - 1; i >= 0; i -= 1) {
            const item = pendingTabs[i]!;
            if (!item.disposed && item.payload.kind === kind) return item.payload;
          }
          return undefined;
        },
        candidates: (address: string) =>
          realTabs !== undefined ? realTabs.candidates(address) : EMPTY_DEFS,
        claim(address: string, kind?: string): SidebarRightTabClaim {
          if (realTabs !== undefined) return realTabs.claim(address, kind);
          throw new Error(`sidebarRight: no registered tab type claims "${address}"`);
        },
        subscribe(listener: () => void): () => void {
          tabListeners.add(listener);
          return () => {
            tabListeners.delete(listener);
          };
        },
      };

      const proxyController = {
        mounted,
        ready,
        expanded,
        activeTab,
        activeTabHost,
        openTabs,
        get tabDomain() {
          return realController?.tabDomain;
        },
        __ensureLoaded: ensureLoaded,
        registerPanelSession(
          panelId: MainPanelId,
          session: ObservableSnapshot<SessionId | undefined>,
        ): () => void {
          if (realController !== undefined) {
            return realController.registerPanelSession(panelId, session);
          }
          const item: PendingReg<{
            panelId: MainPanelId;
            session: ObservableSnapshot<SessionId | undefined>;
          }> = {
            payload: { panelId, session },
            disposed: false,
            realDispose: undefined,
            fallbackUnsub: session.subscribe(syncFallbackMounted),
          };
          panelSessions.set(panelId, item);
          syncFallbackMounted();
          return () => {
            if (item.disposed) return;
            item.disposed = true;
            item.fallbackUnsub?.();
            item.fallbackUnsub = undefined;
            item.realDispose?.();
            item.realDispose = undefined;
            if (panelSessions.get(panelId) === item) panelSessions.delete(panelId);
            if (realController === undefined) syncFallbackMounted();
          };
        },
        registerCloseHandler(kind: string, handler: SidebarRightCloseHandler): () => void {
          if (realController !== undefined) {
            return realController.registerCloseHandler(kind, handler);
          }
          const item: PendingReg<{ kind: string; handler: SidebarRightCloseHandler }> = {
            payload: { kind, handler },
            disposed: false,
            realDispose: undefined,
          };
          closeHandlers.push(item);
          return () => {
            if (item.disposed) return;
            item.disposed = true;
            item.realDispose?.();
            item.realDispose = undefined;
            const idx = closeHandlers.indexOf(item);
            if (idx >= 0) closeHandlers.splice(idx, 1);
          };
        },
        tabsIn: (sessionId: SessionId) =>
          realController !== undefined ? realController.tabsIn(sessionId) : EMPTY_RECORDS,
        openResource(address: string, options?: SidebarRightOpenResourceOptions): void {
          if (realController !== undefined) {
            realController.openResource(address, options);
            return;
          }
          enqueueOpen(
            undefined,
            (tabs) =>
              options?.kind !== undefined
                ? tabs.get(options.kind) !== undefined
                : tabs.candidates(address).length > 0,
            (real) => real.openResource(address, options),
          );
        },
        openTab<K extends string>(kind: K, options?: SidebarRightOpenTabOptions<K>): void {
          if (realController !== undefined) {
            realController.openTab(kind, options);
            return;
          }
          enqueueOpen(
            undefined,
            (tabs) => tabs.get(kind) !== undefined,
            (real) => real.openTab(kind, options),
          );
        },
        openResourceIn(
          sessionId: SessionId,
          address: string,
          options?: SidebarRightOpenResourceOptions,
        ): void {
          if (realController !== undefined) {
            realController.openResourceIn(sessionId, address, options);
            return;
          }
          enqueueOpen(
            sessionId,
            (tabs) =>
              options?.kind !== undefined
                ? tabs.get(options.kind) !== undefined
                : tabs.candidates(address).length > 0,
            (real) => real.openResourceIn(sessionId, address, options),
          );
        },
        openTabIn<K extends string>(
          sessionId: SessionId,
          kind: K,
          options?: SidebarRightOpenTabOptions<K>,
        ): void {
          if (realController !== undefined) {
            realController.openTabIn(sessionId, kind, options);
            return;
          }
          enqueueOpen(
            sessionId,
            (tabs) => tabs.get(kind) !== undefined,
            (real) => real.openTabIn(sessionId, kind, options),
          );
        },
        close: (tabId: TabId) => realController?.close(tabId),
        closeIn: (sessionId: SessionId, tabId: TabId) => realController?.closeIn(sessionId, tabId),
        closeTabsOfKind: (kind: string) => realController?.closeTabsOfKind(kind),
        active: () => realController?.active(),
        isExpanded: () => realController?.isExpanded() ?? false,
        toggleExpanded(): void {
          if (realController !== undefined) {
            realController.toggleExpanded();
            return;
          }
          enqueueOpen(
            undefined,
            () => true,
            (real) => real.toggleExpanded(),
          );
        },
        focus: (tabId: TabId) => realController?.focus(tabId),
        focusedTarget: (element?: Element | null) => realController?.focusedTarget(element),
        commandTarget(element?: Element | null): SidebarRightTarget | undefined {
          if (realController !== undefined) return realController.commandTarget(element);
          const sessionId = mounted.getSnapshot();
          if (sessionId === undefined) return undefined;
          return {
            sessionId,
            paneId: PROXY_PANE_ID,
            host: "dock",
            tabId: undefined,
            occurrence: undefined,
            navigationRevision: undefined,
          };
        },
        openTabFromTarget(kind: string, target: SidebarRightTarget): void {
          if (realController !== undefined && target.paneId !== PROXY_PANE_ID) {
            realController.openTabFromTarget(kind, target);
            return;
          }
          enqueueOpen(
            target.sessionId,
            (tabs) => tabs.get(kind) !== undefined,
            (real) => {
              if (target.paneId === PROXY_PANE_ID) real.openTabIn(target.sessionId, kind);
              else real.openTabFromTarget(kind, target);
            },
          );
        },
        canCloseTarget: (target: SidebarRightTarget) =>
          realController?.canCloseTarget(target) ?? false,
        closeTarget: (target: SidebarRightTarget) =>
          realController?.closeTarget(target) ?? ("unavailable" as const),
        isTargetCurrent: (target: SidebarRightTarget) =>
          realController?.isTargetCurrent(target) ?? false,
        splitBlock: (target: SidebarRightTarget) =>
          realController !== undefined ? realController.splitBlock(target) : ("collapsed" as const),
        toggleFullscreen: (target: SidebarRightTarget) => realController?.toggleFullscreen(target),
        split(paneId?: PaneId): PaneId | undefined {
          if (realController !== undefined) return realController.split(paneId);
          void ensureLoaded();
          return undefined;
        },
        float: (tabId: TabId, rect?: FloatRect) => realController?.float(tabId, rect),
        dock: (paneId: PaneId) => realController?.dock(paneId),
        setRightbarFocus(policy: RightbarFocusPolicy | null): void {
          if (realController !== undefined) {
            hasProxyFocusPolicy = false;
            realController.setRightbarFocus(policy);
            return;
          }
          hasProxyFocusPolicy = policy !== null;
          ctx.layout.setRightbarFocus(policy);
        },
        _undo: () => realController?._undo(),
        _redo: () => realController?._redo(),
      } satisfies Omit<RealController, "tabDomain"> & {
        readonly tabDomain: RealController["tabDomain"] | undefined;
        readonly __ensureLoaded: () => Promise<void>;
      };

      const disposeRegistry = ctx.reflect.provide("sidebarRightTabs", proxyTabs);
      const disposeService = ctx.reflect.provide("sidebarRight", proxyController);

      ctx.effect(
        () => () => {
          disposed = true;
          scheduledCancel?.();
          scheduledCancel = undefined;
          stopMountedFallback();
          if (hasProxyFocusPolicy && realController === undefined) {
            hasProxyFocusPolicy = false;
            ctx.layout.setRightbarFocus(null);
          }
          for (const timer of timers) clearTimeout(timer);
          timers.clear();
          for (const cleanup of cleanups.splice(0, cleanups.length)) cleanup();
          queue.length = 0;
          void disposeService();
          void disposeRegistry();
        },
        "sidebar-right-proxy: lifecycle",
      );
    },
  };
}

const defaultProxyPlugin = createSidebarRightProxyPlugin(
  () => import("@deepseek-ai/dsh-client-ui-sidebar-right/client"),
);

export const name = defaultProxyPlugin.name;
export const apply = defaultProxyPlugin.apply;

/** Deferred hydrator plugin run after first paint in `BUILTIN_PLUGINS.deferredChrome`. */
export const sidebarRightHydratePlugin = {
  name: "sidebar-right-lazy-hydrator",
  inject: ["sidebarRight"] as const,
  async apply(ctx: Context): Promise<void> {
    const proxy = ctx.get("sidebarRight") as { __ensureLoaded?: () => Promise<void> } | undefined;
    await proxy?.__ensureLoaded?.();
  },
};
