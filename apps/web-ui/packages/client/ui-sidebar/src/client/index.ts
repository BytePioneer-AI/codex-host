/** Registers the sidebar shell and global panel navigation. */
import type {} from "@deepseek-ai/dsh-client-product-analytics/client";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import { createSnapshotStore, type ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import { resolveSlotLabel } from "@deepseek-ai/dsh-client-ui-slots";
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from "@deepseek-ai/dsh-client-locale/client";
// Type-only: pulls the SlotRegistry service merge (ctx.slots).
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
// Type-only: pulls the Session root standard-props merge.
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
// Type-only: pulls the `settings.general.item` slot declaration.
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type { NavigationHistoryState } from "@deepseek-ai/dsh-client-ui-workspace/client";
import type {
  SidebarNavigationEntry,
  SidebarPanelMetadata,
  SidebarRootInjected,
} from "./contract/slots.ts";
import { HeaderLeadingControls } from "./HeaderLeadingControls.tsx";
import { createNavigationVisibilityStore } from "./NavigationVisibility.tsx";
import {
  NavigationVisibilityRow,
  type NavigationVisibilityRowInjected,
} from "./NavigationVisibilityRow.tsx";
import { SidebarRoot } from "./SidebarRoot.tsx";
import { type SidebarKey, loaders as localeLoaders } from "./locales.ts";

export type {
  SidebarBrandMarkOwnerProps,
  SidebarBrandNameOwnerProps,
  SidebarFooterActionOwnerProps,
  SidebarNavigationEntry,
  SidebarPanelIconOwnerProps,
  SidebarPanelMetadata,
  SidebarPrimaryActionOwnerProps,
  SidebarRootComponentProps,
  SidebarRootInjected,
  SidebarSectionOwnerProps,
  SidebarSettingsOwnerProps,
} from "./contract/slots.ts";
export type { SidebarKey } from "./locales.ts";

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    /** Sidebar controls and global panel copy. */
    sidebar: SidebarKey;
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = "sidebar";

interface WorkspaceNavigation {
  startSession(workspaceId?: Parameters<SidebarRootInjected["startSession"]>[0]): void;
  readonly navigationHistory?: ObservableSnapshot<NavigationHistoryState>;
  readonly groupRooms: SidebarRootInjected["hooks"]["groupRooms"];
  goBack?(): void;
  goForward?(): void;
}

/** Services required by the sidebar plugin. */
export const inject = ["slots", "layout", "uiWorkspace", "locale", "shortcuts"];

/** Registers the sidebar shell and its service callbacks.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  const workspaceNavigation = ctx.get("uiWorkspace") as unknown as WorkspaceNavigation;
  ctx.effect(() => ctx.locale.registerLazy(NS, localeLoaders), "ui-sidebar: dictionaries");
  // Both navigation lists mirror their slot registrations as id/order/label
  // snapshots: panel rows render from it, and the visibility menu lists both.
  const mirrorEntries = <T extends SidebarNavigationEntry>(
    slot: "sidebar.panellist" | "sidebar.primary.action",
  ) => {
    const store = createSnapshotStore<readonly T[]>([]);
    const sync = (): void => {
      const next = ctx.slots
        .entriesOfSlot(slot)
        .map(({ options }) => {
          // The list registration requires an id; StoredEntry erases the slot kind.
          const id = options.id as string;
          return { id, order: options.order ?? 0, label: resolveSlotLabel(options.label) ?? id };
        })
        // Panel ids are MainPanelId brands at registration; the store only re-labels them.
        .sort((a, b) => a.order - b.order) as unknown as readonly T[];
      const previous = store.getSnapshot();
      if (
        previous.length === next.length &&
        previous.every((entry, index) => {
          const candidate = next[index] as T;
          return (
            entry.id === candidate.id &&
            entry.order === candidate.order &&
            entry.label === candidate.label
          );
        })
      )
        return;
      store.set(next);
    };
    ctx.effect(() => ctx.slots.subscribe(slot, sync), `ui-sidebar: ${slot} entries`);
    ctx.effect(() => ctx.locale.subscribe(sync), `ui-sidebar: ${slot} labels`);
    return { store, sync };
  };
  const panels = mirrorEntries<SidebarPanelMetadata>("sidebar.panellist");
  const primaryActions = mirrorEntries<SidebarNavigationEntry>("sidebar.primary.action");
  const visibility = createNavigationVisibilityStore();
  const navigationHistory =
    workspaceNavigation.navigationHistory ??
    createSnapshotStore<NavigationHistoryState>({ canGoBack: false, canGoForward: false });
  ctx.effect(() => {
    const onStorage = (event: StorageEvent): void => {
      visibility.syncFromStorage(event.key);
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
    };
  }, "ui-sidebar: navigation visibility storage sync");

  const injectProps = (): SidebarRootInjected => ({
    // The shell's New Session button rides the Workspace UI's shared action
    // (current Session Workspace, then recent Workspace).
    startSession: (workspaceId) => {
      workspaceNavigation.startSession(workspaceId);
    },
    toggleSidebar: () => {
      ctx.layout.toggleSidebar();
    },
    selectPanel: (id) => {
      if (id === "plugins" || id === "schedules")
        ctx
          .get("productAnalytics")
          ?.track("sidebar_menu_click", { menu_name: id === "plugins" ? "plugin" : "cron" });
      ctx.layout.selectPanel(id);
    },
    toggleHiddenEntry: visibility.toggle,
    goBack: () => {
      workspaceNavigation.goBack?.();
    },
    goForward: () => {
      workspaceNavigation.goForward?.();
    },
    hooks: {
      panels: panels.store,
      primaryActions: primaryActions.store,
      hiddenEntries: visibility.store,
      entryOrder: visibility.order,
      shortcuts: ctx.shortcuts.catalog,
      navigationHistory,
      groupRooms: workspaceNavigation.groupRooms,
    },
  });
  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "sidebar.navigation-visibility",
        order: 27,
        locale: NS,
        inject: (): NavigationVisibilityRowInjected => ({
          setEntryOrder: visibility.setOrder,
          setEntryVisible: visibility.setVisible,
          resetEntries: visibility.reset,
          hooks: {
            panels: panels.store,
            primaryActions: primaryActions.store,
            hiddenEntries: visibility.store,
            entryOrder: visibility.order,
          },
        }),
      },
      NavigationVisibilityRow,
    ),
  );
  ctx.slots.inject("sidebar", () =>
    ctx.slots.register(
      {
        name: "sidebar",
        locale: NS,
        children: {
          "sidebar.brand.mark": { kind: "single", scope: "root" },
          "sidebar.brand.name": { kind: "single", scope: "root" },
          "sidebar.toggle.badge": { kind: "single", scope: "root" },
          "sidebar.panellist": { kind: "list", scope: "root" },
          "sidebar.primary.action": { kind: "list", scope: "root" },
          "sidebar.workspaces": { kind: "single", scope: "root" },
          "sidebar.settings": { kind: "single", scope: "root" },
          "sidebar.footer.action": { kind: "list", scope: "root" },
        },
        inject: injectProps,
      },
      SidebarRoot,
    ),
  );
  // macOS desktop hides the collapsed sidebar entirely, so the open/New
  // Session controls move into the frame's window-chrome seat beside the
  // traffic lights; the occupant reuses the shell's injected actions, and
  // the AppFrame mounts the seat only while the column is fully hidden.
  ctx.slots.inject("shell.leading", () =>
    ctx.slots.register(
      {
        name: "shell.leading",
        locale: NS,
        inject: injectProps,
      },
      HeaderLeadingControls,
    ),
  );
  panels.sync();
  primaryActions.sync();
}
