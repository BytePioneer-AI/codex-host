import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { WebExtensionSidebarItem } from "@codexhost/shared-contracts";
import {
  IconPluginPinwheelOutlineRegular,
  MenuItemButton,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { SessionMenuItemProps } from "../contract/slots.ts";

export interface SidebarMenuAction {
  readonly id: string;
  readonly label: string;
  readonly kind: WebExtensionSidebarItem["kind"] | undefined;
  run(item: WebExtensionSidebarItem): void;
}

function menusFor(actions: readonly SidebarMenuAction[]) {
  const items = actions.map((action) => ({
    ...action,
    icon: <IconPluginPinwheelOutlineRegular />,
  }));
  const forKind = (kind: WebExtensionSidebarItem["kind"]) =>
    items.filter((item) => item.kind === undefined || item.kind === kind);
  return {
    thread: forKind("thread"),
    group: forKind("group"),
    project: forKind("project"),
    section: forKind("section"),
  };
}

const SidebarActionsContext = createContext(menusFor([]));

export function SidebarActionsProvider({
  actions,
  children,
}: {
  actions: readonly SidebarMenuAction[];
  children: ReactNode;
}) {
  const menus = useMemo(() => menusFor(actions), [actions]);
  return <SidebarActionsContext.Provider value={menus}>{children}</SidebarActionsContext.Provider>;
}

export function useSidebarMenuActions(kind: WebExtensionSidebarItem["kind"]) {
  return useContext(SidebarActionsContext)[kind];
}

export function ThreadSidebarActions({
  sessionId,
  displayTitle,
  useMenuOpenState,
}: SessionMenuItemProps) {
  const [open, setOpen] = useMenuOpenState();
  return open ? (
    <SidebarActionButtons
      item={{ kind: "thread", id: sessionId, title: displayTitle }}
      close={() => setOpen(false)}
    />
  ) : null;
}

/** Thread and group menus use children; project and section menus consume the same actions as items. */
export function SidebarActionButtons({
  item,
  close,
}: {
  item: WebExtensionSidebarItem;
  close: () => void;
}) {
  return useSidebarMenuActions(item.kind).map((action) => (
    <MenuItemButton
      key={action.id}
      icon={action.icon}
      onSelect={() => {
        close();
        action.run(item);
      }}
    >
      {action.label}
    </MenuItemButton>
  ));
}
