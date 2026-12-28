/**
 * Browser half: fill the frame's right column with the panel, put the expand
 * button in the conversation header, and own the seats a tab type registers
 * into.
 *
 * Two seats share one session-scoped store, which the slot runtime allows
 * because both are session-scoped (a handle may not span scopes). The panel seat
 * in the frame draws the surface normally or fullscreen, retaining the track
 * on wide viewports; the header's corner seat draws the way back in
 * while the panel is hidden. The store is the layout's only source of truth; the docking
 * kit's pure planners compute every change and the store records them, one
 * history entry per intent.
 *
 * The frame is a base package and never injects this one. What it needs —
 * whether the panel is shown and whether it wants a track — arrives through its
 * own `ctx.layout` action face, reported by the seat that knows both facts.
 *
 * Tab types register in two stages: the type itself into `ctx.sidebarRightTabs`,
 * its body into the keyed `sidebar.right.pane.tab` seat under the same kind. The
 * guide registers through those stages unmodified, exactly as a type shipped
 * from another package does — `ui-sidebar-documentpreview` is the live proof.
 */
import type {} from "@deepseek-ai/dsh-client-shortcuts/client";
import { observeSidebarFocus } from "./focus.ts";
import { registerSidebarShortcuts } from "./shortcuts.ts";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-resources/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type { ILayout, MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import type {} from "@deepseek-ai/dsh-client-ui-layout/client";
import { createSnapshotStore, type ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { SplitWorkspaceSummary } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {} from "./contract/slots.ts";
import { GuideBody, type GuideInjected } from "./tabs/guide/GuideBody.tsx";
import { GuideTitle } from "./tabs/guide/GuideTitle.tsx";
import { ExpandButton } from "./shell/ExpandButton.tsx";
import {
  RightbarSeat,
  shouldApplyRightbarPresentation,
  type SidebarRightInjected,
} from "./shell/SidebarRight.tsx";
import { closeWithPaneFocus, openWithPaneFocus } from "./shell/close-focus.ts";
import { RightbarRoot, type RightbarRootInjected } from "./shell/RightbarRoot.tsx";
import { SidebarSessionViews } from "./session-views.ts";
import {
  createSidebarRightController,
  type SidebarRightController,
  type SidebarRightSurfaceStore,
} from "./service.ts";
import {
  EMPTY_SPLIT_WORKSPACE,
  planSplitPaneRightbarToggle,
  SplitSidebarContinuity,
} from "./split-sidebar-model.ts";
import { SidebarRightTabRegistry } from "./tab-registry.ts";
import { createSidebarRightStore } from "./stores.ts";
import { loaders as localeLoaders } from "./locales.ts";
import { GUIDE_ID, guideDefinition } from "./tabs/guide/definition.ts";
import { guideTabInfoFactory, tabInfoFactory } from "./tab-info.ts";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import { defaultSeed } from "./contract/seed.ts";

export type { RightbarFocusPolicy } from "@deepseek-ai/dsh-client-ui-layout/client";
export type { SidebarRightTarget } from "./focus.ts";
export type {
  RightbarSeatProps,
  SidebarRightInjected,
  SidebarRightPresentation,
} from "./shell/SidebarRight.tsx";
export type { GuideBodyProps, GuideInjected } from "./tabs/guide/GuideBody.tsx";
export type { ExpandButtonProps } from "./shell/ExpandButton.tsx";
export type { SidebarRightState, SurfaceState } from "./stores.ts";
export type {
  ISidebarRight,
  SidebarRightOpenResourceOptions,
  SidebarRightOpenTabOptions,
  SidebarRightPlacement,
  SidebarRightCloseHandler,
  SurfaceActions,
} from "./service.ts";
export type {
  SidebarRightGuideBox,
  SidebarRightGuideEntry,
  SidebarRightTabClaim,
  SidebarRightTabDefinition,
  SidebarRightTabPriority,
} from "./tab-registry.ts";
export type {
  SidebarRightTabInfo,
  SidebarRightTabInjected,
  UseSidebarRightTabInfo,
  SidebarRightTabActions,
  SidebarRightTabMenuOwnerProps,
  SidebarRightTabNavigation,
  SidebarRightTabPlacement,
  SidebarRightGuideEntryOwnerProps,
  SidebarRightStripActionOwnerProps,
} from "./contract/slots.ts";
export type {
  SidebarRightNavigationParams,
  SidebarRightResourceParams,
  SidebarRightResourceParamsMap,
  SidebarRightTabParams,
  SidebarRightTabParamsFor,
  SidebarRightTabParamsMap,
} from "./contract/params.ts";
// The layout ids and rectangle the navigation face takes, so a caller needs no import from the kit.
export type { FloatRect, PaneId, TabId, TabRecord } from "@deepseek-ai/dsh-client-ui-dockkit";
export type {
  PinResource,
  SidebarRightNavigator,
  TabOccurrence,
  SidebarRightOccurrenceId,
} from "./tab-domain.ts";
export type { SidebarRightKey } from "./locales.ts";
export type { OpenContentIntent } from "./stores.ts";
export type { SidebarRightOpenTab } from "./tab-inventory.ts";

/** This package's copy namespace. */
const NS = "sidebarRight";

/** Required browser services: the slot registry, the frame's panel actions, copy, and the resource model. */
export const inject = [
  "slots",
  "layout",
  "locale",
  "resources",
  "sessions",
  "uiSession",
  "shortcuts",
];

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Right-Sidebar navigation and presentation face. */
    sidebarRight: SidebarRightController;
    /** Right-Sidebar tab-type registry (stage one of a tab type's registration). */
    sidebarRightTabs: SidebarRightTabRegistry;
  }
}

/**
 * Client plugin body: provide the registry and the navigation face, register the
 * panel seat and the rail seat over one store with their extension children, and
 * register the guide type through the same public two-stage path any other type
 * uses.
 * @param ctx - client root context carrying the slot registry, the frame's face, and copy.
 */
export function apply(ctx: ClientContext): void {
  // The registry and the face it backs are built here, at apply's top level,
  // and never inside an effect. A registry other packages register into cannot
  // have an effect-internal scope as its host: `register()` adds an effect to
  // this fiber, and doing that from another plugin's apply while the effect is
  // still the active scope stalls browser boot with no error at all. The
  // template this follows (ui-conversation's definition registry) is built at
  // its own apply top level for the same reason.
  const t = ctx.locale.bind(NS);
  const tabs = new SidebarRightTabRegistry(ctx);
  const views = new SidebarSessionViews(ctx.sessions);
  const layout: ILayout = ctx.layout;
  const conversationSplitWorkspace =
    createSnapshotStore<SplitWorkspaceSummary>(EMPTY_SPLIT_WORKSPACE);
  // Only expose split panes to the rightbar seat while the conversation fills the
  // main column, so an open single-chat split never forces a panel's rightbar
  // (e.g. Group Chat) into overlay mode.
  const rightbarSplitWorkspace = createSnapshotStore<SplitWorkspaceSummary>(EMPTY_SPLIT_WORKSPACE);
  const syncRightbarSplitWorkspace = (): void => {
    const next =
      layout.panelInfo.getSnapshot().activePanelId === null
        ? conversationSplitWorkspace.getSnapshot()
        : EMPTY_SPLIT_WORKSPACE;
    if (rightbarSplitWorkspace.getSnapshot() !== next) {
      rightbarSplitWorkspace.set(next);
    }
  };
  const surfaceStores = new Map<SessionId, SidebarRightSurfaceStore>();
  const splitContinuity = new SplitSidebarContinuity();
  const focusSplitSession = (sessionId: SessionId): void => {
    ctx.get("conversation")?.focusSplitSession?.(sessionId);
  };

  ctx.inject(["conversation"], (scope) => {
    scope.effect(() => {
      const source = scope.conversation.splitWorkspace;
      if (source === undefined) {
        conversationSplitWorkspace.set(EMPTY_SPLIT_WORKSPACE);
        syncRightbarSplitWorkspace();
        return;
      }
      const syncSplit = (): void => {
        conversationSplitWorkspace.set(source.getSnapshot());
        syncRightbarSplitWorkspace();
      };
      const unsubscribe = source.subscribe(syncSplit);
      syncSplit();
      return () => {
        unsubscribe();
        conversationSplitWorkspace.set(EMPTY_SPLIT_WORKSPACE);
        syncRightbarSplitWorkspace();
      };
    }, "ui-sidebar-right: split workspace observer");
  });

  const panelSessions = new Map<MainPanelId, ObservableSnapshot<SessionId | undefined>>();
  let syncSelection: () => void = () => {};
  // The automatic fullscreen rule as the seats last rendered it: the frame
  // hands them its width as owner props, and every seat reports the same rule.
  let autoFullscreen = false;
  const { controller, adopt, forget, show, measure } = createSidebarRightController(
    tabs,
    (address, signal) => {
      ctx.resources.pin(address, signal);
    },
    {
      autoFullscreen: () => autoFullscreen,
      openWithFocus: (sessionId, open) => {
        openWithPaneFocus(document, sessionId, open);
      },
      closeWithFocus: (sessionId, paneId, close) => {
        closeWithPaneFocus(document, sessionId, paneId, close);
      },
      registerPanelSession: (panelId, session) => {
        panelSessions.set(panelId, session);
        const notifyIfActive = (): void => {
          if (layout.panelInfo.getSnapshot().activePanelId === panelId) {
            syncSelection();
          }
        };
        const unsubscribe = session.subscribe(notifyIfActive);
        notifyIfActive();
        return () => {
          unsubscribe();
          if (panelSessions.get(panelId) === session) panelSessions.delete(panelId);
          notifyIfActive();
        };
      },
      setRightbarFocus: (policy) => {
        layout.setRightbarFocus(policy);
      },
    },
  );
  // The Session on screen: the selected Session while the Conversation fills the
  // main column, or a registered main panel's backing Session (e.g. Group Chat).
  // Both sources notify before React renders their change, so the service names
  // the arriving Session before any component of that commit reads it, and its
  // seat mints the Session's store in the same render.
  ctx.effect(() => {
    const current = ctx.uiSession.adapter.current;
    const applyExpanded = (sessionId: SessionId, expanded: boolean): boolean => {
      const instance = surfaceStores.get(sessionId);
      if (instance === undefined) return false;
      if ((instance.getSnapshot().bySession[sessionId]?.layout.expanded ?? false) !== expanded) {
        instance.actions.setExpanded(sessionId, expanded);
      }
      return true;
    };
    const sync = (): void => {
      syncRightbarSplitWorkspace();
      const activePanelId = layout.panelInfo.getSnapshot().activePanelId;
      const singleSession = current.getSnapshot().key as SessionId | undefined;
      if (activePanelId === null) {
        const isSplit = conversationSplitWorkspace.getSnapshot().panes.length >= 2;
        const isPreviousExpanded = controller.isExpanded();
        splitContinuity.onSessionChange({
          nextSessionId: singleSession,
          isSplit,
          isPreviousExpanded,
          applyExpanded,
        });
        views.select(singleSession);
        show(singleSession);
        return;
      }
      // Leaving the conversation view resets split-pane continuity so a panel's
      // right-sidebar state never leaks into split conversation panes (or vice versa).
      splitContinuity.onSessionChange({
        nextSessionId: undefined,
        isSplit: false,
        isPreviousExpanded: false,
        applyExpanded,
      });
      const panelSession = panelSessions.get(activePanelId)?.getSnapshot();
      if (panelSession !== undefined) {
        try {
          views.select(panelSession);
          show(panelSession);
          return;
        } catch (error) {
          console.error("Right sidebar panel session selection failed:", error);
        }
      }
      views.select(singleSession);
      show(undefined);
    };
    syncSelection = sync;
    const unsubscribeCurrent = current.subscribe(sync);
    const unsubscribePanel = layout.panelInfo.subscribe(sync);
    sync();
    return () => {
      syncSelection = () => {};
      unsubscribeCurrent();
      unsubscribePanel();
      show(undefined);
      views.dispose();
    };
  }, "ui-sidebar-right: on-screen Session and retained views");
  const disposeRegistry = ctx.reflect.provide("sidebarRightTabs", tabs);
  const disposeService = ctx.reflect.provide("sidebarRight", controller);
  // Registered first, so it tears down last: the faces outlive every seat and
  // type that reaches for them. provide()'s disposer settles asynchronously;
  // teardown is synchronous fire-and-forget, matching ui-layout's root entry.
  // Unloading aborts every tab occurrence, which releases every pin.
  ctx.effect(
    () => () => {
      layout.setRightbarFocus(null);
      controller.tabDomain.dispose();
      void disposeService();
      void disposeRegistry();
    },
    "ui-sidebar-right: service faces",
  );

  ctx.effect(() => ctx.locale.registerLazy(NS, localeLoaders), "ui-sidebar-right: dictionaries");
  ctx.effect(
    () =>
      registerSidebarShortcuts(ctx.shortcuts, controller, t, () => {
        void ctx.shortcuts.closeWindow().catch((error: unknown) => {
          console.error("Window close failed", error);
        });
      }),
    "ui-sidebar-right: shortcuts",
  );
  if (typeof document !== "undefined")
    ctx.effect(() => observeSidebarFocus(document), "ui-sidebar-right: focus");

  ctx.effect(() => {
    const handle = createSidebarRightStore(() => defaultSeed(tabs));
    // Each Session Context generation owns one Store. Background tab actions
    // use the latest adoption for that Session.
    const adoptions = new Map<SessionId, () => void>();
    const store: typeof handle = {
      ...handle,
      create: (scopeKey) => {
        const instance = handle.create(scopeKey);
        if (scopeKey !== undefined) {
          const sessionId = scopeKey as SessionId;
          surfaceStores.set(sessionId, instance);
          splitContinuity.onStoreAdopted(sessionId, (expanded) => {
            if (
              (instance.getSnapshot().bySession[sessionId]?.layout.expanded ?? false) !== expanded
            ) {
              instance.actions.setExpanded(sessionId, expanded);
            }
          });
          adoptions.get(sessionId)?.();
          adoptions.set(sessionId, adopt(sessionId, instance));
        }
        return {
          ...instance,
          clearPersisted() {
            instance.clearPersisted();
            if (scopeKey !== undefined) {
              const sessionId = scopeKey as SessionId;
              if (surfaceStores.get(sessionId) === instance) surfaceStores.delete(sessionId);
              forget(sessionId);
            }
          },
        };
      },
    };
    const rightbarShown = createSnapshotStore<boolean>(false);
    const injected: Omit<
      SidebarRightInjected,
      "keyedHooks" | "occurrence" | "closeTab" | "measureRoom"
    > = {
      syncPresentation(presentation) {
        if (!shouldApplyRightbarPresentation(presentation, controller.mounted.getSnapshot())) {
          return;
        }
        const { shown, track, fullscreen } = presentation;
        rightbarShown.set(shown);
        if (shown) layout.openRightbar(track, fullscreen);
        else layout.closeRightbar();
      },
      reportAutoFullscreen: (value) => {
        autoFullscreen = value;
      },
      splitPane: (paneId) => {
        controller.split(paneId);
      },
      toggleFullscreen: () => {
        const target = controller.commandTarget();
        if (target !== undefined) controller.toggleFullscreen(target);
      },
      openTab: (kind, options) => {
        controller.openTab(kind, options);
      },
      isRightbarCurrentlyShown: () => rightbarShown.getSnapshot(),
      hooks: {
        shortcuts: ctx.shortcuts.catalog,
        tabTypes: {
          subscribe: (listener) => tabs.subscribe(listener),
          getSnapshot: () => tabs.entries(),
        },
        splitWorkspace: rightbarSplitWorkspace,
      },
    };

    const disposeTypes = [tabs.register(guideDefinition(t))];
    const disposeSeat = ctx.slots.inject("rightbar", function* () {
      yield ctx.slots.register(
        {
          name: "rightbar",
          children: { "rightbar.session": { kind: "single", scope: "session" } },
          inject: (): RightbarRootInjected => ({
            hooks: { views: views.source, mounted: controller.mounted },
            mountView: (reference) => views.mount(reference),
            isViewAlive: (reference) => views.isAlive(reference),
            setExpandedFromSwipe: (sessionId, expanded) => {
              if (
                controller.commandTarget(null)?.sessionId === sessionId &&
                controller.isExpanded() !== expanded
              )
                controller.toggleExpanded();
            },
          }),
        },
        RightbarRoot,
      );
      yield ctx.slots.register(
        {
          name: "rightbar.session",
          locale: NS,
          children: {
            "sidebar.right.pane.tab": {
              kind: "keyed",
              scope: "session",
              inject: { hooks: { tabInfo: tabInfoFactory } },
            },
            "sidebar.right.pane.tab.title": {
              kind: "keyed",
              scope: "session",
              inject: { hooks: { tabInfo: tabInfoFactory } },
            },
            "sidebar.right.tab.menu.item": { kind: "list", scope: "session" },
            "sidebar.right.strip.action": { kind: "list", scope: "session" },
          },
          store,
          inject: (sessionId): SidebarRightInjected => ({
            ...injected,
            measureRoom: (canSplitPane) => {
              measure(sessionId, canSplitPane);
            },
            closeTab: (tabId) => {
              try {
                controller.closeIn(sessionId, tabId);
              } catch (error) {
                console.error("Sidebar tab close failed:", error);
              }
            },
            keyedHooks: {
              tabNavigation: (key) =>
                controller.tabDomain.occurrence(sessionId, { id: key as TabId }).navigation,
            },
            occurrence: (tab) => controller.tabDomain.occurrence(sessionId, tab),
          }),
        },
        RightbarSeat,
      );
    });
    // The expand button shares the panel's store: it only needs to know whether
    // the panel is expanded, and to ask for it to be. The header's corner seat
    // is its own place, past the utilities, so showing and hiding it moves
    // nothing else in the row.
    const disposeExpand = ctx.slots.inject("conversation.session.header.corner", () =>
      ctx.slots.register(
        {
          name: "conversation.session.header.corner",
          locale: NS,
          store,
          inject: () => ({
            hooks: {
              shortcuts: ctx.shortcuts.catalog,
              splitWorkspace: conversationSplitWorkspace,
              rightbarShown,
            },
            toggleSplitPaneRightbar: (targetSessionId: SessionId) => {
              const plan = planSplitPaneRightbarToggle({
                targetSessionId,
                mountedSessionId: controller.mounted.getSnapshot(),
                rightbarShown: rightbarShown.getSnapshot(),
              });
              if (plan.kind === "collapse") {
                splitContinuity.noteManualExpandedChange(targetSessionId, false);
                if (controller.isExpanded()) controller.toggleExpanded();
                return;
              }
              splitContinuity.noteManualExpandedChange(targetSessionId, true);
              if (plan.kind === "expand-mounted") {
                if (!controller.isExpanded()) controller.toggleExpanded();
                return;
              }
              splitContinuity.requestExpandSession(plan.sessionId);
              focusSplitSession(plan.sessionId);
            },
          }),
        },
        ExpandButton,
      ),
    );
    // Stage two for the guide: it declares the chain child it hosts and reads
    // the registry's entry boxes, which an ordinary type has no reason to do.
    const guideInjected: GuideInjected = {
      hooks: {
        shortcuts: ctx.shortcuts.catalog,
        guideEntries: {
          subscribe: (listener) => tabs.subscribe(listener),
          getSnapshot: () => tabs.guide(),
        },
      },
    };
    const disposeGuide = ctx.slots.inject("sidebar.right.pane.tab", () =>
      ctx.slots.register(
        {
          name: "sidebar.right.pane.tab",
          key: GUIDE_ID,
          children: {
            "sidebar.right.tab.guide.entry": {
              kind: "keyed",
              scope: "session",
              inject: { hooks: { tabInfo: guideTabInfoFactory } },
            },
            "sidebar.right.tab.guide": {
              kind: "chain",
              scope: "session",
              inject: { hooks: { tabInfo: guideTabInfoFactory } },
            },
          },
          inject: () => guideInjected,
        },
        GuideBody,
      ),
    );
    const disposeGuideTitle = ctx.slots.inject("sidebar.right.pane.tab.title", () =>
      ctx.slots.register({ name: "sidebar.right.pane.tab.title", key: GUIDE_ID }, GuideTitle),
    );
    return () => {
      disposeGuideTitle();
      disposeGuide();
      disposeExpand();
      disposeSeat();
      for (const dispose of disposeTypes.reverse()) dispose();
      for (const release of adoptions.values()) release();
      adoptions.clear();
      surfaceStores.clear();
    };
  }, "ui-sidebar-right: seats and shipped tab type");
}
