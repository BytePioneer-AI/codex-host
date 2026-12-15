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
  Button,
  IconChevronDownOutlineRegular,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconNewChatOutlineRegular,
  IconPinFillRegular,
  IconPinOutlineRegular,
  IconPlusOutlineRegular,
  IconTrashOutlineRegular,
  Menu,
  MenuItemButton,
  StateDot,
  Tooltip,
  type StateDotState,
  usePhoneSidebar,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import type { GroupRoom, ThreadHandoffMetadata } from "@codexhost/shared-contracts";
import type { GroupStore } from "./store.ts";
import {
  deriveMemberRuntimeStatus,
  deriveRoomActivity,
  deriveRoomDelegatedThreads,
  formatGroupRelativeTime,
  isRemoteGroupPeerOffline,
  resolveMemberHost,
  roomRemoteHostSummaries,
  visibleRoomMembers,
} from "./derive.ts";
import { GroupAvatarStack, MemberAvatar } from "./GroupAvatarStack.tsx";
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
  /**
   * Desktop drives expansion from outside and renders its own member rows, so the row must not
   * show a second list. Omitted by the Web sidebar, which keeps expansion locally.
   */
  readonly memberExpand?:
    | { readonly expanded: boolean; readonly hasMembers: boolean; readonly onToggle: () => void }
    | undefined;
}

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_WORKSPACES: Pick<WorkspaceSnapshot, "items"> = { items: [] };

/** Remember per-row expansion across panel/conversation switches so clicking a sub-conversation keeps it open. */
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

/** Ensure a Group Chat's sidebar rows stay expanded (e.g. after starting a new conversation inside it). */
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

/** Clear cached sidebar row expansion state (for unit tests). */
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
  const membersExpanded = useSyncExternalStore(
    subscribeMemberExpansion,
    getMemberExpansion,
    getMemberExpansion,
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
  const subscribeWorkspaces = useCallback(
    (fn: () => void) => (workspacesList ? workspacesList.subscribe(fn) : NOOP_SUBSCRIBE()),
    [workspacesList],
  );
  const getWorkspaces = useCallback(
    () => (workspacesList ? workspacesList.getSnapshot() : EMPTY_WORKSPACES),
    [workspacesList],
  );
  const subscribeStore = useCallback(
    (fn: () => void) => groupStore.store.subscribe(fn),
    [groupStore],
  );
  const getLastReadSeq = useCallback(
    () => groupStore.store.getSnapshot().lastReadSeqByRoom[room.roomId],
    [groupStore, room.roomId],
  );
  const getOpenThread = useCallback(() => {
    const state = groupStore.store.getSnapshot();
    return state.returnToGroupRoomId === room.roomId ? (state.returnToGroupThreadId ?? null) : null;
  }, [groupStore, room.roomId]);

  const list = useSyncExternalStore(subscribeSessionsList, getSessionsList);
  const statuses = useSyncExternalStore(subscribeSessionStatus, getSessionStatus);
  const workspaces = useSyncExternalStore(subscribeWorkspaces, getWorkspaces, getWorkspaces);
  const lastReadSeq = useSyncExternalStore(subscribeStore, getLastReadSeq);
  const openThread = useSyncExternalStore(subscribeStore, getOpenThread);
  const activity = deriveRoomActivity(room, list, statuses);
  const members = visibleRoomMembers(room);
  const mixedRemoteHosts = roomRemoteHostSummaries(room, workspacesList ? workspaces : undefined);
  const remotePeerOffline =
    room.remote !== undefined &&
    isRemoteGroupPeerOffline(room, workspacesList ? workspaces : undefined);
  const defaultExpanded =
    (placement === "section" || placement === "project") && (selected || openThread !== null);
  const expanded = memberExpand
    ? memberExpand.expanded && memberExpand.hasMembers
    : members.length > 0 && (membersExpanded ?? defaultExpanded);
  const rendersOwnMemberRows = memberExpand === undefined;
  const setMembersExpanded = useCallback(
    (next: boolean) => {
      setPersistedMemberExpansion(expandKey, next);
      // Desktop owns the expansion state when it passes memberExpand, so the change must be
      // reported back or the Web-only persisted flag moves while the row never does. Only a
      // real change is reported: a set that matches the current state must not toggle it.
      if (memberExpand?.hasMembers === true && next !== expanded) memberExpand.onToggle();
    },
    [expandKey, expanded, memberExpand],
  );
  useEffect(() => {
    if (!expanded || typeof loadSessionSummary !== "function") return;
    for (const member of visibleRoomMembers(room)) {
      const id = SessionId(member.threadId);
      if (list.byId[id] || requestedSummaries.current.has(id)) continue;
      requestedSummaries.current.add(id);
      void loadSessionSummary(id).catch(() => {
        requestedSummaries.current.delete(id);
      });
    }
  }, [expanded, list, loadSessionSummary, room]);
  const delegated = expanded ? deriveRoomDelegatedThreads(room, list, statuses).items : [];
  const handoffSources = new Set<string>();
  if (expanded) {
    for (const member of members) {
      const handoff: ThreadHandoffMetadata | null | undefined =
        list.byId[SessionId(member.threadId)]?.projectionValues?.codexhostHandoff;
      if (handoff && room.remote === undefined) {
        handoffSources.add(handoff.sourceThreadId);
      }
    }
  }
  const isCurrentThread = (id: string): boolean =>
    !selected && (list.byId[SessionId(id)]?.retainedBy.mainView ?? 0) > 0;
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
    // Only the Web sidebar opens the room and its members together; Desktop keeps its own
    // behaviour of just opening the room, so a click never double-toggles there.
    if (rendersOwnMemberRows && members.length > 0) {
      setMembersExpanded(selected ? !expanded : true);
    }
    phoneSidebar?.close();
    groupStore.openRoom(room.roomId);
  };

  const closeMenu = (): void => {
    setMenuOpen(false);
    setContextPoint(null);
  };

  const togglePin = (): void => {
    closeMenu();
    void groupStore
      .updateRoom({ roomId: room.roomId, pinned: !room.pinned })
      .catch(() => undefined);
  };
  const openMemberThread = (threadId: string): void => {
    setMembersExpanded(true);
    phoneSidebar?.close();
    groupStore.jumpToMemberThread(room.roomId, threadId);
  };

  const newSessionTooltip =
    remotePeerOffline && room.remote !== undefined
      ? t("header.newSessionRemoteOffline", { host: room.remote.displayName })
      : t("row.newSession");

  return (
    <>
      <div
        role="treeitem"
        tabIndex={-1}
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
          } else if (event.key === "ArrowRight" && members.length > 0 && !expanded) {
            event.preventDefault();
            setMembersExpanded(true);
          } else if (event.key === "ArrowLeft" && members.length > 0 && expanded) {
            event.preventDefault();
            setMembersExpanded(false);
          } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            setContextPoint(null);
            setMenuOpen(true);
          }
        }}
      >
        {members.length > 0 && (
          <Button
            size="sm"
            className={css.memberDisclosure}
            aria-label={t("row.memberThreads", { title: room.title })}
            aria-expanded={expanded}
            onClick={(event) => {
              event.stopPropagation();
              setMembersExpanded(!expanded);
            }}
          >
            <IconChevronDownOutlineRegular
              size={12}
              className={clsx(css.chevron, !expanded && css.chevronCollapsed)}
            />
          </Button>
        )}
        <span className={css.avatarSlot}>
          <GroupAvatarStack members={room.members} size="xs" maxVisible={2} />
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
        {showHost && room.remote === undefined && mixedRemoteHosts.length > 0 && (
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
            <Tooltip label={newSessionTooltip} side="bottom" align="end" delayMs={400}>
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
            onClose={closeMenu}
            align="end"
            dense
            portal
            autoFocus
            getAnchorRect={contextPoint === null ? undefined : () => contextPoint}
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
                  closeMenu();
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
                closeMenu();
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
                closeMenu();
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
                closeMenu();
                groupStore.openDeleteModal(room.roomId);
              }}
            >
              {t("row.delete")}
            </MenuItemButton>
          </Menu>
        </span>
      </div>
      {expanded && rendersOwnMemberRows && (
        <div
          role="group"
          className={clsx(css.memberThreads, placement === "project" && css.memberThreadsProject)}
          aria-label={t("row.memberThreads", { title: room.title })}
          data-group-member-threads={room.roomId}
        >
          {members.map((member) => {
            const mixedMemberHost =
              room.remote === undefined
                ? resolveMemberHost(member, room, workspacesList ? workspaces : undefined)
                : undefined;
            const visibleMemberHost =
              mixedMemberHost !== undefined && mixedMemberHost.isRemote
                ? mixedMemberHost
                : undefined;
            const tooltipHostLabel = visibleMemberHost?.displayName ?? room.remote?.displayName;
            const summary = list.byId[SessionId(member.threadId)];
            const title = summary?.displayTitle?.trim();
            const agentLabels = [member.displayName, member.roleSnapshot?.name, member.harnessId];
            const name =
              (title && !agentLabels.some((label) => label?.toLowerCase() === title.toLowerCase())
                ? title
                : undefined) ||
              member.displayName ||
              t("row.untitledConversation");
            const runtime = deriveMemberRuntimeStatus(member, list, statuses).status;
            const status = runtime;
            const showConversation =
              room.remote !== undefined ||
              !handoffSources.has(member.threadId) ||
              runtime === "running" ||
              runtime === "needs-you";
            const statusLabel = t(`member.status.${status}`);
            const memberSelected = isCurrentThread(member.threadId);
            return (
              <div key={member.memberId}>
                {showConversation && (
                  <div
                    role="treeitem"
                    tabIndex={-1}
                    data-row-key={`${rowKey}:member:${member.memberId}`}
                    data-group-parent-row={rowKey}
                    aria-selected={memberSelected}
                    aria-current={memberSelected ? "page" : undefined}
                    className={clsx(css.memberThread, memberSelected && css.memberThreadSelected)}
                    title={[name, member.displayName, tooltipHostLabel, statusLabel]
                      .filter(Boolean)
                      .join(" · ")}
                    data-group-member-thread={member.threadId}
                    onClick={() => openMemberThread(member.threadId)}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        openMemberThread(member.threadId);
                      }
                    }}
                  >
                    <MemberAvatar member={member} size={16} />
                    <span className={css.title}>{name}</span>
                    {visibleMemberHost !== undefined && (
                      <span
                        className={css.memberThreadHost}
                        data-color={resolveRemotePeerColor(
                          visibleMemberHost.hostId!,
                          visibleMemberHost.color,
                        )}
                        title={visibleMemberHost.displayName}
                      >
                        <span className={css.memberThreadHostDot} aria-hidden="true" />
                        <span className={css.remoteHostName}>{visibleMemberHost.displayName}</span>
                      </span>
                    )}
                    {status !== "idle" && (
                      <StateDot
                        state={
                          status === "running"
                            ? "ongoing"
                            : status === "needs-you"
                              ? "warning"
                              : "idle"
                        }
                        aria-label={statusLabel}
                      />
                    )}
                  </div>
                )}
                {delegated
                  .filter((item) => item.memberId === member.memberId)
                  .map((item) => {
                    const delegatedSelected = isCurrentThread(item.threadId);
                    return (
                      <div
                        key={item.threadId}
                        role="treeitem"
                        tabIndex={-1}
                        data-row-key={`${rowKey}:delegated:${item.threadId}`}
                        data-group-parent-row={rowKey}
                        aria-selected={delegatedSelected}
                        aria-current={delegatedSelected ? "page" : undefined}
                        className={clsx(
                          css.memberThread,
                          css.delegatedMemberThread,
                          delegatedSelected && css.memberThreadSelected,
                        )}
                        title={[item.title, tooltipHostLabel].filter(Boolean).join(" · ")}
                        data-group-delegated-thread={item.threadId}
                        onClick={() => openMemberThread(item.threadId)}
                        onKeyDown={(event) => {
                          if (event.target !== event.currentTarget) return;
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            openMemberThread(item.threadId);
                          }
                        }}
                      >
                        <span className={css.title}>{item.title}</span>
                        {item.status === "running" && <StateDot state="ongoing" />}
                        {item.status === "needsYou" && <StateDot state="warning" />}
                      </div>
                    );
                  })}
              </div>
            );
          })}
        </div>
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
