/** Single Group Chat row shared by the Group Chats section, Pinned, and Recent sidebar lists. */
import { memo, useCallback, useState, useSyncExternalStore, type ReactNode } from "react";
import clsx from "clsx";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { HostObservable, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconPinFillRegular,
  IconPinOutlineRegular,
  IconTrashOutlineRegular,
  Menu,
  MenuItemButton,
  StateDot,
  type StateDotState,
  usePhoneSidebar,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  resolveGroupRoomMode,
  resolveRemotePeerColor,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import type { GroupStore } from "./store.ts";
import { deriveRoomActivity, formatGroupRelativeTime } from "./derive.ts";
import { GroupAvatarStack } from "./GroupAvatarStack.tsx";
import css from "./GroupSidebar.module.css";

export interface GroupSidebarRowFace {
  readonly groupStore: GroupStore;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly sessionStatus: HostObservable<SessionStatusSnapshot>;
  readonly groupPanelId: string;
}

export interface GroupSidebarRowViewProps
  extends GroupSidebarRowFace, PropsLocale<"codexhostGroups"> {
  readonly room: GroupRoom;
  readonly rowKey: string;
  readonly placement: "section" | "pinned" | "recent";
  readonly showHost?: boolean | undefined;
  readonly selected: boolean;
}

export const GroupSidebarRowView = memo(function GroupSidebarRowView({
  room,
  rowKey,
  placement,
  showHost = true,
  selected,
  groupStore,
  sessionsList,
  sessionStatus,
  t,
}: GroupSidebarRowViewProps): ReactNode {
  const phoneSidebar = usePhoneSidebar();
  const [menuOpen, setMenuOpen] = useState(false);

  const subscribeSessionsList = useCallback(
    (fn: () => void) => sessionsList.subscribe(fn),
    [sessionsList],
  );
  const getSessionsList = useCallback(() => sessionsList.getSnapshot(), [sessionsList]);
  const subscribeSessionStatus = useCallback(
    (fn: () => void) => sessionStatus.subscribe(fn),
    [sessionStatus],
  );
  const getSessionStatus = useCallback(() => sessionStatus.getSnapshot(), [sessionStatus]);
  const subscribeStore = useCallback(
    (fn: () => void) => groupStore.store.subscribe(fn),
    [groupStore],
  );
  const getLastReadSeq = useCallback(
    () => groupStore.store.getSnapshot().lastReadSeqByRoom[room.roomId],
    [groupStore, room.roomId],
  );

  const list = useSyncExternalStore(subscribeSessionsList, getSessionsList);
  const statuses = useSyncExternalStore(subscribeSessionStatus, getSessionStatus);
  const lastReadSeq = useSyncExternalStore(subscribeStore, getLastReadSeq);

  const activity = deriveRoomActivity(room, list, statuses);
  const hasUnread = !selected && lastReadSeq !== undefined && room.lastSeq > lastReadSeq;
  const timeText =
    placement === "recent" ? formatGroupRelativeTime(room.updatedAt, Date.now(), t) : null;
  const statusIndicator: { state: StateDotState; label: string } | null =
    activity.needsYouCount > 0
      ? {
          state: "warning",
          label: t("row.needsYou", { count: String(activity.needsYouCount) }),
        }
      : activity.runningCount > 0
        ? {
            state: "ongoing",
            label: t("row.running", { count: String(activity.runningCount) }),
          }
        : hasUnread
          ? {
              state: "done",
              label: t("row.unread"),
            }
          : null;

  const openRoom = (): void => {
    phoneSidebar?.close();
    groupStore.openRoom(room.roomId);
  };

  const togglePin = (): void => {
    setMenuOpen(false);
    void groupStore
      .updateRoom({ roomId: room.roomId, pinned: !room.pinned })
      .catch(() => undefined);
  };

  return (
    <div
      role="treeitem"
      tabIndex={-1}
      data-row-key={rowKey}
      data-group-room-id={room.roomId}
      aria-selected={selected}
      className={clsx(css.row, selected && css.selected, menuOpen && css.menuOpen)}
      onClick={openRoom}
      onContextMenu={(event) => {
        event.preventDefault();
        setMenuOpen(true);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openRoom();
        }
      }}
    >
      <span className={css.avatarSlot}>
        <GroupAvatarStack members={room.members} size="xs" />
      </span>
      {resolveGroupRoomMode(room) === "workbench" && (
        <span
          className={css.workbenchIcon}
          data-group-workbench-badge=""
          title={t("row.workbenchBadge")}
          aria-label={t("row.workbenchBadge")}
        >
          <svg width={12} height={12} viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect
              x="2"
              y="2"
              width="5"
              height="5"
              rx="1.2"
              stroke="currentColor"
              strokeWidth="1.4"
            />
            <rect
              x="9"
              y="2"
              width="5"
              height="5"
              rx="1.2"
              stroke="currentColor"
              strokeWidth="1.4"
            />
            <rect
              x="2"
              y="9"
              width="5"
              height="5"
              rx="1.2"
              stroke="currentColor"
              strokeWidth="1.4"
            />
            <rect
              x="9"
              y="9"
              width="5"
              height="5"
              rx="1.2"
              stroke="currentColor"
              strokeWidth="1.4"
            />
          </svg>
        </span>
      )}
      <span
        className={css.title}
        title={room.remote ? `${room.title} · ${room.remote.displayName}` : room.title}
      >
        {room.title}
      </span>
      {showHost && room.remote !== undefined && (
        <span
          className={css.remoteHostBadge}
          data-color={resolveRemotePeerColor(room.remote.hostId, room.remote.color)}
          title={room.remote.displayName}
        >
          <span className={css.remoteHostDot} aria-hidden="true" />
          <span className={css.remoteHostName}>{room.remote.displayName}</span>
        </span>
      )}
      <span
        className={css.trailing}
        onClick={(event) => {
          event.stopPropagation();
        }}
      >
        {statusIndicator !== null ? (
          <span
            className={clsx(css.metaCluster, css.statusCluster)}
            data-group-status={statusIndicator.state}
            title={statusIndicator.label}
            aria-label={statusIndicator.label}
          >
            <StateDot
              state={statusIndicator.state}
              size={statusIndicator.state === "ongoing" ? 16 : undefined}
            />
          </span>
        ) : (
          <span className={css.metaCluster}>
            <span className={css.memberCount}>{timeText ?? String(activity.activeCount)}</span>
          </span>
        )}
        <Menu
          open={menuOpen}
          onClose={() => setMenuOpen(false)}
          align="end"
          dense
          portal
          anchor={
            <button
              type="button"
              className={css.menuTrigger}
              aria-label={t("row.more", { title: room.title })}
              aria-expanded={menuOpen}
              onClick={(event) => {
                event.stopPropagation();
                setMenuOpen((prev) => !prev);
              }}
            >
              <IconEllipsisOutlineRegular size={14} />
            </button>
          }
        >
          <MenuItemButton
            icon={
              room.pinned ? <IconPinFillRegular size={14} /> : <IconPinOutlineRegular size={14} />
            }
            onSelect={togglePin}
          >
            {room.pinned ? t("row.unpin") : t("row.pin")}
          </MenuItemButton>
          <MenuItemButton
            icon={<IconEditOutlineRegular size={14} />}
            onSelect={() => {
              setMenuOpen(false);
              groupStore.openRenameModal(room.roomId);
            }}
          >
            {t("row.rename")}
          </MenuItemButton>
          <MenuItemButton
            separatorBefore
            danger
            icon={<IconTrashOutlineRegular size={14} />}
            onSelect={() => {
              setMenuOpen(false);
              groupStore.openDeleteModal(room.roomId);
            }}
          >
            {t("row.delete")}
          </MenuItemButton>
        </Menu>
      </span>
    </div>
  );
});

/** Slot entry rendered inside Pinned and interleaved inside Recent. */
export const GroupSidebarRowSlot = memo(function GroupSidebarRowSlot({
  roomId,
  rowKey,
  placement,
  showHost = true,
  groupStore,
  sessionsList,
  sessionStatus,
  groupPanelId,
  usePanelInfo,
  t,
}: PropsRuntime<"sidebar.workspaces.groups.row"> &
  GroupSidebarRowFace &
  PropsLocale<"codexhostGroups">): ReactNode {
  const subscribeSidebarMeta = useCallback(
    (fn: () => void) => groupStore.sidebarMeta.subscribe(fn),
    [groupStore],
  );
  const getSidebarMeta = useCallback(() => groupStore.sidebarMeta.getSnapshot(), [groupStore]);
  const meta = useSyncExternalStore(subscribeSidebarMeta, getSidebarMeta, getSidebarMeta);
  const activePanelId = usePanelInfo((info) => info.activePanelId);
  const room = meta.rooms.find((item) => item.roomId === roomId);
  if (room === undefined) return null;
  const selected = activePanelId === groupPanelId && meta.activeRoomId === roomId;
  return (
    <GroupSidebarRowView
      room={room}
      rowKey={rowKey}
      placement={placement}
      showHost={showHost}
      selected={selected}
      groupStore={groupStore}
      sessionsList={sessionsList}
      sessionStatus={sessionStatus}
      groupPanelId={groupPanelId}
      t={t}
    />
  );
});
