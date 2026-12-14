/** Single Group Chat row shared by the Group Chats section, Pinned, and Recent sidebar lists. */
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import clsx from "clsx";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { HostObservable, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconNewChatOutlineRegular,
  IconPlusOutlineRegular,
  IconChevronDownOutlineRegular,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconPinFillRegular,
  IconPinOutlineRegular,
  IconTrashOutlineRegular,
  Menu,
  MenuItemButton,
  StateDot,
  Tooltip,
  type StateDotState,
  usePhoneSidebar,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { GroupStore } from "./store.ts";
import {
  deriveRoomActivity,
  formatGroupRelativeTime,
  isRemoteGroupPeerOffline,
  roomRemoteHostSummaries,
  visibleRoomMembers,
} from "./derive.ts";
import { GroupAvatarStack, MemberAvatar } from "./GroupAvatarStack.tsx";
import { DesktopGroupMemberRows } from "../desktop-surfaces/DesktopGroupMemberRows.tsx";
import css from "./GroupSidebar.module.css";

export interface GroupSidebarRowFace {
  readonly groupStore: GroupStore;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly sessionStatus: HostObservable<SessionStatusSnapshot>;
  readonly workspacesList?: HostObservable<WorkspaceSnapshot> | undefined;
  readonly loadSessionSummary?: ((id: SessionId) => Promise<unknown>) | undefined;
  readonly startGroupConversation?: ((room: GroupRoom) => void) | undefined;
  readonly groupPanelId: string;
}

export interface GroupSidebarRowViewProps
  extends GroupSidebarRowFace, PropsLocale<"codexhostGroups"> {
  readonly room: GroupRoom;
  readonly rowKey: string;
  readonly placement: "section" | "project" | "pinned" | "recent";
  readonly showHost?: boolean | undefined;
  readonly selected: boolean;
  readonly memberExpand?:
    | {
        readonly expanded: boolean;
        /** `false` keeps the row focusable while reserving the toggle's space. */
        readonly hasMembers: boolean;
        readonly onToggle: () => void;
      }
    | undefined;
}

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_WORKSPACES: Pick<WorkspaceSnapshot, "items"> = { items: [] };

/** Remember per-row expansion across panel switches so opening a sub-conversation keeps it open. */
const persistedMemberExpansion = new Map<string, boolean>();
const memberExpansionListeners = new Set<() => void>();

function subscribeMemberExpansion(listener: () => void): () => void {
  memberExpansionListeners.add(listener);
  return () => {
    memberExpansionListeners.delete(listener);
  };
}

function notifyMemberExpansion(): void {
  for (const listener of memberExpansionListeners) listener();
}

function setPersistedMemberExpansion(key: string, expanded: boolean): void {
  if (persistedMemberExpansion.get(key) === expanded) return;
  persistedMemberExpansion.set(key, expanded);
  notifyMemberExpansion();
}

/** Keep a room's sidebar rows expanded, e.g. right after starting a conversation inside it. */
export function expandGroupRowInSidebar(roomId: string): void {
  let changed = false;
  for (const key of [`section:${roomId}`, `project:${roomId}`, `pinned:${roomId}`]) {
    if (persistedMemberExpansion.get(key) !== true) {
      persistedMemberExpansion.set(key, true);
      changed = true;
    }
  }
  if (changed) notifyMemberExpansion();
}

/** Clear cached row expansion (for unit tests). */
export function resetGroupRowExpansionForTest(): void {
  if (persistedMemberExpansion.size === 0) return;
  persistedMemberExpansion.clear();
  notifyMemberExpansion();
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
  workspacesList,
  loadSessionSummary,
  startGroupConversation,
  t,
}: GroupSidebarRowViewProps): ReactNode {
  const phoneSidebar = usePhoneSidebar();
  const [menuOpen, setMenuOpen] = useState(false);
  const [contextPoint, setContextPoint] = useState<DOMRect | null>(null);
  const expandKey = `${placement}:${room.roomId}`;
  const getMemberExpansion = useCallback(
    () => persistedMemberExpansion.get(expandKey),
    [expandKey],
  );
  const persistedExpanded = useSyncExternalStore(
    subscribeMemberExpansion,
    getMemberExpansion,
    getMemberExpansion,
  );
  const members = visibleRoomMembers(room);
  // Desktop drives expansion through `memberExpand`; the Web sidebar keeps it locally so
  // `expandGroupRowInSidebar` can open a row right after a conversation starts in it.
  const expanded = memberExpand
    ? memberExpand.expanded && memberExpand.hasMembers
    : members.length > 0 && persistedExpanded === true;
  const setMembersExpanded = useCallback(
    (next: boolean) => {
      setPersistedMemberExpansion(expandKey, next);
      memberExpand?.onToggle();
    },
    [expandKey, memberExpand],
  );
  const requestedSummaries = useRef(new Set<string>());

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

  const subscribeWorkspaces = useCallback(
    (fn: () => void) => (workspacesList ? workspacesList.subscribe(fn) : NOOP_SUBSCRIBE()),
    [workspacesList],
  );
  const getWorkspaces = useCallback(
    () => (workspacesList ? workspacesList.getSnapshot() : EMPTY_WORKSPACES),
    [workspacesList],
  );

  const list = useSyncExternalStore(subscribeSessionsList, getSessionsList);
  const statuses = useSyncExternalStore(subscribeSessionStatus, getSessionStatus);
  const workspaces = useSyncExternalStore(subscribeWorkspaces, getWorkspaces, getWorkspaces);
  const lastReadSeq = useSyncExternalStore(subscribeStore, getLastReadSeq);

  const activity = deriveRoomActivity(room, list, statuses);
  const mixedRemoteHosts = roomRemoteHostSummaries(room, workspacesList ? workspaces : undefined);
  const remotePeerOffline =
    room.remote !== undefined &&
    isRemoteGroupPeerOffline(room, workspacesList ? workspaces : undefined);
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

  useEffect(() => {
    if (!expanded || typeof loadSessionSummary !== "function") return;
    for (const member of members) {
      const id = SessionId(member.threadId);
      if (list.byId[id] || requestedSummaries.current.has(id)) continue;
      requestedSummaries.current.add(id);
      void loadSessionSummary(id).catch(() => {
        requestedSummaries.current.delete(id);
      });
    }
  }, [expanded, list, loadSessionSummary, members]);

  const openRoom = (): void => {
    phoneSidebar?.close();
    groupStore.openRoom(room.roomId);
  };

  const toggleExpand = (event: React.SyntheticEvent): void => {
    event.stopPropagation();
    setMembersExpanded(!expanded);
  };

  const togglePin = (): void => {
    setMenuOpen(false);
    void groupStore
      .updateRoom({ roomId: room.roomId, pinned: !room.pinned })
      .catch(() => undefined);
  };

  return (
    <>
      <div
        role="treeitem"
        tabIndex={0}
        data-row-key={rowKey}
        data-group-room-id={room.roomId}
        aria-selected={selected}
        aria-expanded={members.length > 0 ? expanded : undefined}
        className={clsx(
          css.row,
          placement === "project" && css.rowProject,
          selected && css.selected,
          menuOpen && css.menuOpen,
        )}
        onClick={openRoom}
        onContextMenu={(event) => {
          event.preventDefault();
          setContextPoint(new DOMRect(event.clientX, event.clientY, 0, 0));
          setMenuOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openRoom();
          }
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            setContextPoint(null);
            setMenuOpen(true);
          } else if (
            members.length > 0 &&
            (event.key === "ArrowLeft" || event.key === "ArrowRight")
          ) {
            event.preventDefault();
            event.stopPropagation();
            if ((event.key === "ArrowLeft") === expanded) toggleExpand(event);
          }
        }}
      >
        {members.length === 0 && <span className={css.expandPlaceholder} aria-hidden="true" />}
        {members.length > 0 && (
          <button
            type="button"
            className={css.expandButton}
            data-group-expand={room.roomId}
            aria-label={t(expanded ? "row.hideMembers" : "row.showMembers", {
              title: room.title,
            })}
            aria-expanded={expanded}
            onClick={toggleExpand}
          >
            <IconChevronDownOutlineRegular
              size={11}
              className={clsx(css.chevron, !expanded && css.chevronCollapsed)}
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
          {startGroupConversation !== undefined && (
            <Tooltip
              label={t("row.newSessionAria", { title: room.title })}
              side="bottom"
              align="end"
              delayMs={400}
            >
              <button
                type="button"
                className={css.menuTrigger}
                aria-label={t("row.newSessionAria", { title: room.title })}
                disabled={remotePeerOffline}
                data-group-new-session={room.roomId}
                onClick={(event) => {
                  event.stopPropagation();
                  if (remotePeerOffline) return;
                  phoneSidebar?.close();
                  startGroupConversation(room);
                }}
              >
                <IconNewChatOutlineRegular size={14} />
              </button>
            </Tooltip>
          )}
          <Menu
            open={menuOpen}
            onClose={() => setMenuOpen(false)}
            getAnchorRect={contextPoint === null ? undefined : () => contextPoint}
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
                  setContextPoint(null);
                  setMenuOpen((prev) => !prev);
                }}
              >
                <IconEllipsisOutlineRegular size={14} />
              </button>
            }
          >
            {startGroupConversation !== undefined && (
              <MenuItemButton
                icon={<IconNewChatOutlineRegular size={14} />}
                disabled={remotePeerOffline}
                onSelect={() => {
                  setMenuOpen(false);
                  if (remotePeerOffline) return;
                  phoneSidebar?.close();
                  startGroupConversation(room);
                }}
              >
                {t("row.newSession")}
              </MenuItemButton>
            )}
            <MenuItemButton
              icon={<IconPlusOutlineRegular size={14} />}
              disabled={remotePeerOffline}
              onSelect={() => {
                setMenuOpen(false);
                if (remotePeerOffline) return;
                phoneSidebar?.close();
                groupStore.openAddMemberModal(room.roomId);
              }}
            >
              {t("row.addMember")}
            </MenuItemButton>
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
      {members.length > 0 && expanded && (
        <DesktopGroupMemberRows
          room={room}
          members={members}
          groupStore={groupStore}
          sessionsList={sessionsList}
          sessionStatus={sessionStatus}
          selectedThreadId={openThread}
          onCollapse={() => setMembersExpanded(false)}
          t={t}
        />
      )}
    </>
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
  workspacesList,
  loadSessionSummary,
  startGroupConversation,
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
      workspacesList={workspacesList}
      loadSessionSummary={loadSessionSummary}
      startGroupConversation={startGroupConversation}
      groupPanelId={groupPanelId}
      t={t}
    />
  );
});
