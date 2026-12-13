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
  roomRemoteHostSummaries,
  visibleRoomMembers,
} from "./derive.ts";
import { GroupAvatarStack, MemberAvatar } from "./GroupAvatarStack.tsx";
import css from "./GroupSidebar.module.css";

export interface GroupSidebarRowFace {
  readonly groupStore: GroupStore;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly sessionStatus: HostObservable<SessionStatusSnapshot>;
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
}

/** Remember per-row expansion across panel/conversation switches so clicking a sub-conversation keeps it open. */
const persistedMemberExpansion = new Map<string, boolean>();

/** Ensure a Group Chat's sidebar rows stay expanded (e.g. after starting a new conversation inside it). */
export function expandGroupRowInSidebar(roomId: string): void {
  persistedMemberExpansion.set(`section:${roomId}`, true);
  persistedMemberExpansion.set(`project:${roomId}`, true);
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
  loadSessionSummary,
  startGroupConversation,
  t,
}: GroupSidebarRowViewProps): ReactNode {
  const phoneSidebar = usePhoneSidebar();
  const [menuOpen, setMenuOpen] = useState(false);
  const expandKey = `${placement}:${room.roomId}`;
  const [membersExpanded, setMembersExpandedState] = useState<boolean | undefined>(() =>
    persistedMemberExpansion.get(expandKey),
  );
  const setMembersExpanded = useCallback(
    (next: boolean) => {
      persistedMemberExpansion.set(expandKey, next);
      setMembersExpandedState(next);
    },
    [expandKey],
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
  const getOpenThread = useCallback(() => {
    const state = groupStore.store.getSnapshot();
    return state.returnToGroupRoomId === room.roomId ? (state.returnToGroupThreadId ?? null) : null;
  }, [groupStore, room.roomId]);

  const list = useSyncExternalStore(subscribeSessionsList, getSessionsList);
  const statuses = useSyncExternalStore(subscribeSessionStatus, getSessionStatus);
  const lastReadSeq = useSyncExternalStore(subscribeStore, getLastReadSeq);
  const openThread = useSyncExternalStore(subscribeStore, getOpenThread);
  const activity = deriveRoomActivity(room, list, statuses);
  const members = visibleRoomMembers(room);
  const mixedRemoteHosts = roomRemoteHostSummaries(room);
  const defaultExpanded =
    (placement === "section" || placement === "project") && (selected || openThread !== null);
  const expanded = members.length > 0 && (membersExpanded ?? defaultExpanded);
  useEffect(() => {
    if (!expanded || typeof loadSessionSummary !== "function") return;
    for (const member of visibleRoomMembers(room)) {
      const id = SessionId(member.threadId);
      if (list.byId[id] || requestedSummaries.current.has(id)) continue;
      requestedSummaries.current.add(id);
      void loadSessionSummary(id).catch(() => undefined);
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
    if (members.length > 0) {
      setMembersExpanded(selected ? !expanded : true);
    }
    phoneSidebar?.close();
    groupStore.openRoom(room.roomId);
  };

  const togglePin = (): void => {
    setMenuOpen(false);
    void groupStore
      .updateRoom({ roomId: room.roomId, pinned: !room.pinned })
      .catch(() => undefined);
  };
  const openMemberThread = (threadId: string): void => {
    setMembersExpanded(true);
    phoneSidebar?.close();
    groupStore.jumpToMemberThread(room.roomId, threadId);
  };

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
          setMenuOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openRoom();
          } else if (
            members.length > 0 &&
            (event.key === "ArrowRight" || event.key === "ArrowLeft")
          ) {
            event.preventDefault();
            setMembersExpanded(event.key === "ArrowRight");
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
          {room.remote === undefined && startGroupConversation !== undefined && (
            <Tooltip label={t("row.newSession")} side="bottom" align="end" delayMs={400}>
              <button
                type="button"
                className={css.menuTrigger}
                aria-label={t("row.newSessionAria", { title: room.title })}
                data-group-new-session={room.roomId}
                onClick={(event) => {
                  event.stopPropagation();
                  phoneSidebar?.close();
                  startGroupConversation(room);
                }}
              >
                <IconNewChatOutlineRegular size={14} />
              </button>
            </Tooltip>
          )}
          {room.remote === undefined && (
            <Tooltip label={t("row.addMember")} side="bottom" align="end" delayMs={400}>
              <button
                type="button"
                className={clsx(css.menuTrigger, css.desktopOnlyTrigger)}
                aria-label={t("row.addMember")}
                data-group-add-member={room.roomId}
                onClick={(event) => {
                  event.stopPropagation();
                  phoneSidebar?.close();
                  groupStore.openAddMemberModal(room.roomId);
                }}
              >
                <IconPlusOutlineRegular size={14} />
              </button>
            </Tooltip>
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
            {room.remote === undefined && startGroupConversation !== undefined && (
              <MenuItemButton
                icon={<IconNewChatOutlineRegular size={14} />}
                onSelect={() => {
                  setMenuOpen(false);
                  phoneSidebar?.close();
                  startGroupConversation(room);
                }}
              >
                {t("row.newSession")}
              </MenuItemButton>
            )}
            {room.remote === undefined && (
              <MenuItemButton
                icon={<IconPlusOutlineRegular size={14} />}
                onSelect={() => {
                  setMenuOpen(false);
                  phoneSidebar?.close();
                  groupStore.openAddMemberModal(room.roomId);
                }}
              >
                {t("row.addMember")}
              </MenuItemButton>
            )}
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
      {expanded && (
        <div
          role="group"
          className={clsx(css.memberThreads, placement === "project" && css.memberThreadsProject)}
          aria-label={t("row.memberThreads", { title: room.title })}
          data-group-member-threads={room.roomId}
        >
          {members.map((member) => {
            const hostLabel = room.remote?.displayName;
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
            return (
              <div key={member.memberId}>
                {showConversation && (
                  <button
                    type="button"
                    className={clsx(
                      css.memberThread,
                      isCurrentThread(member.threadId) && css.memberThreadSelected,
                    )}
                    title={[name, member.displayName, hostLabel, statusLabel]
                      .filter(Boolean)
                      .join(" · ")}
                    aria-current={isCurrentThread(member.threadId) ? "page" : undefined}
                    data-group-member-thread={member.threadId}
                    onClick={() => openMemberThread(member.threadId)}
                  >
                    <MemberAvatar member={member} size={16} />
                    <span className={css.title}>{name}</span>
                    {hostLabel && <span className={css.memberThreadHost}>{hostLabel}</span>}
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
                  </button>
                )}
                {delegated
                  .filter((item) => item.memberId === member.memberId)
                  .map((item) => (
                    <button
                      key={item.threadId}
                      type="button"
                      className={clsx(
                        css.memberThread,
                        css.delegatedMemberThread,
                        isCurrentThread(item.threadId) && css.memberThreadSelected,
                      )}
                      title={item.title}
                      aria-current={isCurrentThread(item.threadId) ? "page" : undefined}
                      data-group-delegated-thread={item.threadId}
                      onClick={() => openMemberThread(item.threadId)}
                    >
                      <span className={css.title}>{item.title}</span>
                      {hostLabel && <span className={css.memberThreadHost}>{hostLabel}</span>}
                      {item.status === "running" && <StateDot state="ongoing" />}
                      {item.status === "needsYou" && <StateDot state="warning" />}
                    </button>
                  ))}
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
      loadSessionSummary={loadSessionSummary}
      startGroupConversation={startGroupConversation}
      groupPanelId={groupPanelId}
      t={t}
    />
  );
});
