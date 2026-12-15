/** Single Group Chat row shared by the Group Chats section, Pinned, and Recent sidebar lists. */
import { memo, useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import clsx from "clsx";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { HostObservable, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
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
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { GroupStore } from "./store.ts";
import {
  canCopyGroupConfiguration,
  deriveRoomActivity,
  formatGroupRelativeTime,
  roomRemoteHostSummaries,
} from "./derive.ts";
import { GroupAvatarStack } from "./GroupAvatarStack.tsx";
import { GroupSidebarMemberRows } from "./GroupSidebarMemberRows.tsx";
import { deriveSidebarGroupMembers } from "./group-members.ts";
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
  readonly memberExpand?:
    | {
        readonly expanded: boolean;
        /** `false` keeps the row focusable while reserving the toggle's space. */
        readonly hasMembers: boolean;
        readonly roving?: boolean;
        readonly onToggle: () => void;
      }
    | undefined;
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

  return (
    <div
      role="treeitem"
      tabIndex={memberExpand && !memberExpand.roving ? 0 : -1}
      data-row-key={rowKey}
      data-group-room-id={room.roomId}
      aria-selected={selected}
      aria-expanded={memberExpand?.hasMembers ? memberExpand.expanded : undefined}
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
              if (
                members?.getAttribute("data-group-members-of") === room.roomId &&
                members.querySelector("[data-row-key]")
              ) {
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
      {memberExpand && !memberExpand.hasMembers && (
        <span className={css.expandPlaceholder} aria-hidden="true" />
      )}
      {memberExpand?.hasMembers && (
        <button
          type="button"
          className={css.expandButton}
          data-group-expand={room.roomId}
          tabIndex={memberExpand.roving ? -1 : 0}
          aria-label={t(memberExpand.expanded ? "row.hideMembers" : "row.showMembers", {
            title: room.title,
          })}
          aria-expanded={memberExpand.expanded}
          onClick={toggleExpand}
        >
          <IconChevronDownOutlineRegular
            size={11}
            className={clsx(css.chevron, !memberExpand.expanded && css.chevronCollapsed)}
          />
        </button>
      )}
      <span className={css.avatarSlot}>
        <GroupAvatarStack members={room.members} size="xs" />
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
      {showHost && room.remote === undefined && mixedRemoteHosts.length === 1 && (
        <span
          className={css.remoteHostBadge}
          data-color={resolveRemotePeerColor(
            mixedRemoteHosts[0]!.hostId!,
            mixedRemoteHosts[0]!.color,
          )}
          data-group-sidebar-mixed-hosts="1"
          title={mixedRemoteHosts[0]!.displayName}
        >
          <span className={css.remoteHostDot} aria-hidden="true" />
          <span className={css.remoteHostName}>{mixedRemoteHosts[0]!.displayName}</span>
        </span>
      )}
      {showHost && room.remote === undefined && mixedRemoteHosts.length > 1 && (
        <span
          className={css.mixedHostBadge}
          data-group-sidebar-mixed-hosts={String(mixedRemoteHosts.length)}
          title={mixedRemoteHosts.map((h) => h.displayName).join(", ")}
        >
          {mixedRemoteHosts.slice(0, 3).map((host) => (
            <span
              key={host.hostId}
              className={css.mixedHostDot}
              data-color={resolveRemotePeerColor(host.hostId!, host.color)}
              aria-hidden="true"
            />
          ))}
          <span>+{mixedRemoteHosts.length}</span>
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
          {canCopyGroupConfiguration(room) && (
            <MenuItemButton
              icon={<IconCopyOutlineRegular size={14} />}
              onSelect={() => {
                setMenuOpen(false);
                groupStore.openCreateModal(room);
              }}
            >
              {t("row.copyConfiguration")}
            </MenuItemButton>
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
    </div>
  );
});

export const WebGroupSidebarRow = memo(function WebGroupSidebarRow({
  memberTree,
  ...props
}: Omit<GroupSidebarRowViewProps, "memberExpand"> &
  Pick<PropsRuntime<"sidebar.workspaces.groups.row">, "memberTree">): ReactNode {
  const { room, rowKey, groupStore, sessionStatus, sessionsList, t } = props;
  const members = useMemo(() => deriveSidebarGroupMembers(room), [room]);
  const expanded = memberTree.expanded?.[rowKey] ?? false;
  const onToggle = () => memberTree.setExpanded(rowKey, !expanded);
  const hasMembers = members.length > 0;
  return (
    <>
      <GroupSidebarRowView
        {...props}
        memberExpand={{ expanded, hasMembers, onToggle, roving: true }}
      />
      {expanded && hasMembers && (
        <GroupSidebarMemberRows
          room={room}
          rowKey={rowKey}
          members={members}
          groupStore={groupStore}
          sessionsList={sessionsList}
          sessionStatus={sessionStatus}
          selectedThreadId={memberTree.currentId ?? null}
          onCollapse={onToggle}
          t={t}
        />
      )}
    </>
  );
});

/** Slot entry rendered inside Pinned and interleaved inside Recent. */
export const GroupSidebarRowSlot = memo(function GroupSidebarRowSlot({
  roomId,
  memberTree,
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
    <WebGroupSidebarRow
      memberTree={memberTree}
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
