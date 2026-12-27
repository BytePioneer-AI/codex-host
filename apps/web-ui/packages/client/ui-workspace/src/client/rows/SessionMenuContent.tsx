/**
 * Style-A Session context menu: built-in slot entries grouped into plain
 * sections and submenus, with unknown plugin entries kept top-level in order.
 * Every entry still renders through its own `sidebar.workspaces.session.menu.item`
 * registration, so visibility rules, shortcuts, and plugin actions are unchanged.
 */
import { Fragment, useCallback, useState } from "react";
import type { ReactNode } from "react";
import {
  IconCompareSplitOutlineRegular,
  IconCopyOutlineRegular,
  IconFolderOpenRegular,
  MenuSubmenu,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsRenderSlots } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  MenuOpenState,
  SessionMenuOwnerProps,
  WorkspaceBrowserProps,
} from "../contract/slots.ts";
import {
  SESSION_MENU_GROUPS,
  SESSION_MENU_GROUPED_IDS,
  SESSION_MENU_SLOT,
} from "../session-actions/session-menu-groups.ts";

type SessionMenuRenderSlot = PropsRenderSlots<typeof SESSION_MENU_SLOT>["renderSlot"];

/** Props for one Session row's menu body. */
export interface SessionMenuContentProps {
  sessionId: SessionId;
  displayTitle: string;
  threadTreeChild: boolean;
  markChildThreadsRead?: (() => void) | undefined;
  renderSlot: SessionMenuRenderSlot;
  menuOpenState: MenuOpenState;
  t: WorkspaceBrowserProps["t"];
}

const GROUP_ICONS: Partial<Record<(typeof SESSION_MENU_GROUPS)[number]["id"], ReactNode>> = {
  openWith: <IconCompareSplitOutlineRegular />,
  moveTo: <IconFolderOpenRegular />,
  copyReference: <IconCopyOutlineRegular />,
};

/**
 * Render the Session context-menu rows in the style-A layout.
 * @param props.sessionId - Session the row shows.
 * @param props.displayTitle - row display title.
 * @param props.threadTreeChild - whether the row is a thread-tree child.
 * @param props.markChildThreadsRead - mark loaded descendants read callback.
 * @param props.renderSlot - slot renderer for `sidebar.workspaces.session.menu.item`.
 * @param props.menuOpenState - the row menu's open state pair (hook context).
 * @param props.t - the browser root's locale seat.
 * @returns grouped menu rows with plugin extras kept top-level.
 */
export function SessionMenuContent({
  sessionId,
  displayTitle,
  threadTreeChild,
  markChildThreadsRead,
  renderSlot,
  menuOpenState,
  t,
}: SessionMenuContentProps) {
  const owner: SessionMenuOwnerProps = {
    sessionId,
    displayTitle,
    threadTreeChild,
    ...(markChildThreadsRead === undefined ? {} : { markChildThreadsRead }),
  };
  const renderEntry = (id: string) => (
    <Fragment key={id}>
      {renderSlot(SESSION_MENU_SLOT, owner, { hookContext: menuOpenState, only: id })}
    </Fragment>
  );
  const [visibleGroups, setVisibleGroups] = useState<Readonly<Record<string, boolean>>>({});
  const handleGroupVisibility = useCallback((id: string, visible: boolean) => {
    setVisibleGroups((previous) => {
      if ((previous[id] === true) === visible) return previous;
      return { ...previous, [id]: visible };
    });
  }, []);
  // The core/secondary hairline belongs to the first secondary group that has visible rows.
  const leadingSecondaryId =
    SESSION_MENU_GROUPS.find(
      (group) => group.titleKey !== undefined && visibleGroups[group.id] === true,
    )?.id ?? null;
  const renderGroup = (group: (typeof SESSION_MENU_GROUPS)[number]) => {
    const separatorBefore =
      group.titleKey === undefined
        ? group.separatorBefore === true
        : group.id === leadingSecondaryId;
    const children =
      group.id === "copyReference"
        ? [
            <MenuSubmenu
              key="copy-entries"
              inline
              onVisibilityChange={(visible) => {
                handleGroupVisibility("copyEntries", visible);
              }}
            >
              {group.items.slice(0, -1).map(renderEntry)}
            </MenuSubmenu>,
            // The reference row starts its own hairline-separated section inside
            // the group only when another copy row precedes it.
            <MenuSubmenu
              key="reference-draft"
              inline
              separatorBefore={visibleGroups.copyEntries === true}
            >
              {group.items.slice(-1).map(renderEntry)}
            </MenuSubmenu>,
          ]
        : group.items.map(renderEntry);
    if (group.titleKey === undefined) {
      return (
        <MenuSubmenu key={group.id} inline separatorBefore={separatorBefore}>
          {children}
        </MenuSubmenu>
      );
    }
    return (
      <MenuSubmenu
        key={group.id}
        label={t(group.titleKey)}
        icon={GROUP_ICONS[group.id]}
        separatorBefore={separatorBefore}
        onVisibilityChange={(visible) => {
          handleGroupVisibility(group.id, visible);
        }}
      >
        {children}
      </MenuSubmenu>
    );
  };
  const lifecycle = SESSION_MENU_GROUPS[SESSION_MENU_GROUPS.length - 1]!;
  return (
    <>
      {SESSION_MENU_GROUPS.slice(0, -1).map(renderGroup)}
      {renderSlot(SESSION_MENU_SLOT, owner, {
        hookContext: menuOpenState,
        exclude: SESSION_MENU_GROUPED_IDS,
      })}
      {renderGroup(lifecycle)}
    </>
  );
}
