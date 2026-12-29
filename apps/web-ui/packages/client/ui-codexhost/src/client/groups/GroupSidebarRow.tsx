/** Single Group Chat row shared by the Group Chats section, Pinned, and Recent sidebar lists. */
import { memo, useCallback, useState, useSyncExternalStore, type ReactNode } from "react";
import clsx from "clsx";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { HostObservable, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { SidebarGroupMemberExpand } from "@deepseek-ai/dsh-client-ui-workspace/client";
import {
  IconChevronDownOutlineRegular,
  IconCopyOutlineRegular,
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
  resolveRemotePeerColor,
  type RemotePeerColor,
} from "@codexhost/shared-contracts/remote-peers";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { GroupStore } from "./store.ts";
import {
  canCopyGroupConfiguration,
  deriveRoomActivity,
  formatGroupRelativeTime,
  roomRemoteHostSummaries,
} from "./derive.ts";
import { GroupAvatarStack } from "./GroupAvatarStack.tsx";
import {
  openCreateModalFromRoom,
  openTemplateSaveFromRoom,
} from "./group-room-template-actions.ts";
import css from "./GroupSidebar.module.css";

export interface GroupSidebarRowFace {
  readonly groupStore: GroupStore;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly sessionStatus: HostObservable<SessionStatusSnapshot>;
  readonly groupPanelId: string;
}

interface GroupRemoteGlobeSpec {
  readonly color: RemotePeerColor;
  readonly state: string;
  readonly label: string;
  readonly hostCount: number;
}

function resolveGroupRemoteGlobe(
  room: GroupRoom,
  mixedRemoteHosts: ReturnType<typeof roomRemoteHostSummaries>,
): GroupRemoteGlobeSpec | null {
  if (room.remote !== undefined) {
    return {
      color: resolveRemotePeerColor(room.remote.hostId, room.remote.color),
      state: room.remote.state ?? "connected",
      label: room.remote.displayName,
      hostCount: 1,
    };
  }
  if (mixedRemoteHosts.length === 1) {
    const host = mixedRemoteHosts[0]!;
    const state = host.online
      ? (host.state ?? "connected")
      : host.state !== undefined && host.state !== "connected"
        ? host.state
        : "offline";
    return {
      color: resolveRemotePeerColor(host.hostId!, host.color),
      state,
      label: host.displayName,
      hostCount: 1,
    };
  }
  if (mixedRemoteHosts.length > 1) {
    return {
      color: "slate",
      state: mixedRemoteHosts.every((host) => !host.online) ? "offline" : "connected",
      label: mixedRemoteHosts.map((host) => host.displayName).join(", "),
      hostCount: mixedRemoteHosts.length,
    };
  }
  return null;
}

export interface GroupSidebarRowViewProps
  extends GroupSidebarRowFace, PropsLocale<"codexhostGroups"> {
  readonly room: GroupRoom;
  readonly rowKey: string;
  readonly placement: "section" | "pinned" | "recent";
  readonly showHost?: boolean | undefined;
  readonly selected: boolean;
  readonly memberExpand?: SidebarGroupMemberExpand | undefined;
}

export const GroupSidebarRowView = memo(function GroupSidebarRowView({
  room,
  rowKey,
  placement,
  showHost = true,
  selected,
  memberExpand,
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
  const mixedRemoteHosts = roomRemoteHostSummaries(room);
  const remoteGlobe = showHost ? resolveGroupRemoteGlobe(room, mixedRemoteHosts) : null;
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

  const toggleExpand = (event: React.SyntheticEvent): void => {
    event.stopPropagation();
    if (memberExpand?.hasMembers) memberExpand.onToggle();
  };

  const togglePin = (): void => {
    setMenuOpen(false);
    void groupStore
      .updateRoom({ roomId: room.roomId, pinned: !room.pinned })
      .catch(() => undefined);
  };

  const canExpand = memberExpand?.hasMembers === true;
  const expanded = canExpand && memberExpand.expanded;

  return (
    <div
      role="treeitem"
      tabIndex={memberExpand && !memberExpand.roving ? 0 : -1}
      data-row-key={rowKey}
      data-group-room-id={room.roomId}
      aria-selected={selected}
      aria-expanded={canExpand ? expanded : undefined}
      className={clsx(css.row, selected && css.selected, menuOpen && css.menuOpen)}
      onClick={openRoom}
      onContextMenu={(event) => {
        event.preventDefault();
        setMenuOpen(true);
      }}
      onKeyDown={(event) => {
        if (
          event.target !== event.currentTarget ||
          event.nativeEvent.isComposing ||
          event.altKey ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey
        )
          return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openRoom();
        }
        if (memberExpand?.hasMembers && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
          const extensionToggle = event.currentTarget.querySelector<HTMLButtonElement>(
            `.${css.avatarSlot} > [data-cx-web-ext-mount] button[aria-expanded]`,
          );
          if (extensionToggle) {
            const extensionExpanded = extensionToggle.getAttribute("aria-expanded") === "true";
            // Only the host's expanded tree participates in workspace focus navigation.
            if (
              memberExpand.roving &&
              memberExpand.expanded &&
              extensionExpanded &&
              event.key === "ArrowRight"
            ) {
              const members = event.currentTarget.nextElementSibling;
              if (members?.querySelector("[data-row-key]")) {
                return;
              }
            }
            event.preventDefault();
            if ((event.key === "ArrowLeft") === extensionExpanded) extensionToggle.click();
            return;
          }
          if (memberExpand.roving && event.key === "ArrowRight" && memberExpand.expanded) return;
          event.preventDefault();
          event.stopPropagation();
          if ((event.key === "ArrowLeft") === memberExpand.expanded) toggleExpand(event);
        }
      }}
    >
      <span className={css.avatarSlot} title={remoteGlobe?.label}>
        <GroupAvatarStack
          members={room.members}
          avatar={room.avatar}
          hostId={room.remote?.hostId}
          size="xs"
        />
        {remoteGlobe !== null && (
          <span
            className={css.remoteHostGlobe}
            data-group-remote-globe=""
            data-color={remoteGlobe.color}
            data-state={remoteGlobe.state}
            data-group-remote-hosts={
              remoteGlobe.hostCount > 1 ? String(remoteGlobe.hostCount) : undefined
            }
            aria-hidden="true"
          >
            {/* ui-style-allow: matches 12x12 RemoteFolderGlobe micro-globe in ui-workspace/Rows.tsx */}
            <svg viewBox="0 0 12 12" width="10" height="10" fill="none">
              <circle cx="6" cy="6" r="4.6" stroke="currentColor" strokeWidth="1.2" />
              <ellipse cx="6" cy="6" rx="2.1" ry="4.6" stroke="currentColor" strokeWidth="1.05" />
              <path d="M1.6 6h8.8" stroke="currentColor" strokeWidth="1.05" />
            </svg>
          </span>
        )}
      </span>
      <span
        className={css.title}
        title={
          room.remote
            ? `${room.title} · ${room.remote.displayName}`
            : mixedRemoteHosts.length > 0
              ? `${room.title} · ${mixedRemoteHosts.map((h) => h.displayName).join(", ")}`
              : room.title
        }
      >
        {room.title}
      </span>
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
        <span className={css.rowActions} data-row-actions="">
          {canExpand && (
            <button
              type="button"
              className={css.expandTrigger}
              data-group-expand={room.roomId}
              data-thread-icon-toggle=""
              tabIndex={memberExpand.roving ? -1 : 0}
              aria-label={t(expanded ? "row.hideMembers" : "row.showMembers", {
                title: room.title,
              })}
              aria-expanded={expanded}
              onClick={toggleExpand}
            >
              <IconChevronDownOutlineRegular
                size={12}
                className={clsx(css.expandChevron, !expanded && css.expandChevronCollapsed)}
              />
            </button>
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
            {canCopyGroupConfiguration(room) && (
              <>
                <MenuItemButton
                  icon={<IconCopyOutlineRegular size={14} />}
                  onSelect={() => {
                    setMenuOpen(false);
                    void openCreateModalFromRoom(groupStore, room.roomId).then((result) => {
                      if (result.opened && result.memoryFailed)
                        groupStore.showNotice(t("template.memoryReadFailed"));
                      if (result.opened && result.configFailed)
                        groupStore.showNotice(t("template.memberConfigReadFailed"));
                    });
                  }}
                >
                  {t("row.copyConfiguration")}
                </MenuItemButton>
                <MenuItemButton
                  icon={<IconCopyOutlineRegular size={14} />}
                  onSelect={() => {
                    setMenuOpen(false);
                    void openTemplateSaveFromRoom(groupStore, room.roomId).then((result) => {
                      if (result.opened && result.memoryFailed)
                        groupStore.showNotice(t("template.memoryReadFailed"));
                      if (result.opened && result.configFailed)
                        groupStore.showNotice(t("template.memberConfigReadFailed"));
                    });
                  }}
                >
                  {t("row.saveAsTemplate")}
                </MenuItemButton>
              </>
            )}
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
      </span>
    </div>
  );
});

/** Slot entry rendered inside Pinned and interleaved inside Recent. */
export const GroupSidebarRowSlot = memo(function GroupSidebarRowSlot({
  roomId,
  memberExpand,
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
      memberExpand={memberExpand}
      groupStore={groupStore}
      sessionsList={sessionsList}
      sessionStatus={sessionStatus}
      groupPanelId={groupPanelId}
      t={t}
    />
  );
});
