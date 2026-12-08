/** Two-row frosted HUD Group Chat header: identity + actions on row 1, direct-jump member status pills on row 2. */
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  resolveGroupRoomMode,
  resolveRemotePeerColor,
  type GroupMember,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import type { ModelCatalog } from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionId, SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import {
  Button,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconPanelLeftOutlineRegular,
  IconPlusOutlineRegular,
  IconSettingsOutlineRegular,
  IconSparkleRegular,
  IconTrashOutlineRegular,
  Menu,
  MenuItemButton,
  Modal,
  Toast,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  canAccessGroupSharedMemory,
  canConfigureGroupLeaderMode,
  canToggleMemberSidebarVisibility,
  canUseGroupWorkbenchMode,
  deriveMemberRuntimeStatus,
  deriveRoomDelegatedThreads,
  isRemoteGroupPeerOffline,
  visibleRoomMembers,
} from "./derive.ts";
import { GroupAvatarStack, MemberAvatar, resolveMemberAccent } from "./GroupAvatarStack.tsx";
import { GroupSubsessionsMenu } from "./GroupSubsessionsMenu.tsx";
import {
  GroupMemberHandoffModal,
  type GroupMemberHandoffSubmitInput,
  type GroupMemberHandoffSubmitResult,
} from "./GroupMemberHandoffModal.tsx";
import { GroupSettingsPopover } from "./GroupSettingsPopover.tsx";
import { SummaryIslandToggleButton } from "../summary-island/FloatingSummaryIsland.tsx";
import { useImeGuard } from "./ime-guard.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupChatPage.module.css";

export interface GroupChatHeaderProps {
  readonly room: GroupRoom;
  readonly sessionList: SessionListState;
  readonly sessionStatuses: SessionStatusSnapshot;
  readonly groupStore: GroupStore;
  readonly harnessLabelOf?: ((harnessId: string) => string) | undefined;
  readonly remotePeerOffline?: boolean | undefined;
  readonly onOpenAddMember: () => void;
  readonly loadModelCatalog?: (() => Promise<ModelCatalog>) | undefined;
  readonly onHandoffMember?:
    ((input: GroupMemberHandoffSubmitInput) => Promise<GroupMemberHandoffSubmitResult>) | undefined;
  readonly supportsMemberSidebarVisibility?: boolean | undefined;
  readonly workspaceSidebarExpanded?: boolean | undefined;
  readonly onToggleWorkspaceSidebar?: (() => void) | undefined;
  readonly onOpenWorkspaceFiles?: (() => void) | undefined;
  readonly sharedMemoryActive?: boolean | undefined;
  readonly onOpenSharedMemory?: (() => void) | undefined;
  readonly focusedMemberId?: string | null | undefined;
  readonly onFocusMemberChange?: ((memberId: string | null) => void) | undefined;
  readonly showSummaryIslandToggle?: boolean | undefined;
  readonly summaryIslandOpen?: boolean | undefined;
  readonly onToggleSummaryIsland?: (() => void) | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
}

function ResetContextIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M13 8a5 5 0 1 1-1.46-3.54M13 3.25v2.75h-2.75"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function FilterEyeIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.5 3.75h11l-4.25 4.8v3.45l-2.5 1.25V8.55L2.5 3.75Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function HandoffSwapIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3 5.5h9.5m0 0L9.8 2.8m2.7 2.7L9.8 8.2M13 10.5H3.5m0 0 2.7-2.7m-2.7 2.7 2.7 2.7"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const defaultHarnessLabelOf = (harnessId: string): string => harnessId;

export const GroupChatHeader = memo(function GroupChatHeader({
  room,
  sessionList,
  sessionStatuses,
  groupStore,
  harnessLabelOf = defaultHarnessLabelOf,
  remotePeerOffline,
  onOpenAddMember,
  loadModelCatalog,
  onHandoffMember,
  supportsMemberSidebarVisibility = false,
  workspaceSidebarExpanded = false,
  onToggleWorkspaceSidebar,
  onOpenWorkspaceFiles,
  sharedMemoryActive = false,
  onOpenSharedMemory,
  focusedMemberId = null,
  onFocusMemberChange,
  showSummaryIslandToggle = false,
  summaryIslandOpen = false,
  onToggleSummaryIsland,
  t,
}: GroupChatHeaderProps): ReactNode {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const activeRoomIdRef = useRef(room.roomId);
  activeRoomIdRef.current = room.roomId;
  const [openMemberMenuId, setOpenMemberMenuId] = useState<string | null>(null);
  const [editingMember, setEditingMember] = useState<GroupMember | null>(null);
  const [editDisplayName, setEditDisplayName] = useState("");
  const [editNote, setEditNote] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [savingMember, setSavingMember] = useState(false);
  const [removingMember, setRemovingMember] = useState<GroupMember | null>(null);
  const [removingBusy, setRemovingBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [resettingMember, setResettingMember] = useState<GroupMember | null>(null);
  const [resettingBusy, setResettingBusy] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [handoffMemberSnapshot, setHandoffMemberSnapshot] = useState<GroupMember | null>(null);
  const handoffOpSeqRef = useRef(0);
  const activeHandoffOpRef = useRef<{
    readonly id: number;
    readonly roomId: string;
    readonly memberId: string;
  } | null>(null);
  const [jumpHint, setJumpHint] = useState<string | null>(null);
  const prevRoomIdRef = useRef(room.roomId);
  const translateRef = useRef(t);
  translateRef.current = t;
  const subscribeGroupStore = useCallback(
    (fn: () => void) => groupStore.store.subscribe(fn),
    [groupStore],
  );
  const getPendingLeaderId = useCallback(
    () => groupStore.store.getSnapshot().pendingLeaderByRoom[room.roomId],
    [groupStore, room.roomId],
  );
  const getRoomLeaderError = useCallback(
    () => groupStore.store.getSnapshot().leaderErrorByRoom[room.roomId] ?? null,
    [groupStore, room.roomId],
  );
  const pendingLeaderId = useSyncExternalStore(
    subscribeGroupStore,
    getPendingLeaderId,
    getPendingLeaderId,
  );
  const roomLeaderError = useSyncExternalStore(
    subscribeGroupStore,
    getRoomLeaderError,
    getRoomLeaderError,
  );
  const editMemberIme = useImeGuard(editingMember?.memberId ?? null);

  useEffect(() => {
    const roomChanged = prevRoomIdRef.current !== room.roomId;
    prevRoomIdRef.current = room.roomId;
    if (!roomChanged) return;
    setJumpHint(null);
    setHandoffMemberSnapshot(null);
    activeHandoffOpRef.current = null;
  }, [room.roomId]);

  useEffect(() => {
    if (roomLeaderError === null) return;
    if (!groupStore.consumeRoomLeaderErrorNotice(room.roomId, roomLeaderError.seq)) return;
    setJumpHint(
      translateRef.current("settings.leaderMode.updateFailed", {
        message: roomLeaderError.message,
      }),
    );
  }, [groupStore, room.roomId, roomLeaderError]);

  const sharedMemorySupported = canAccessGroupSharedMemory(room);
  const leaderModeSupported = canConfigureGroupLeaderMode(room);
  const addMemberDisabled = remotePeerOffline ?? isRemoteGroupPeerOffline(room);
  const addMemberDisabledReason =
    addMemberDisabled && room.remote !== undefined
      ? t("header.addMemberRemoteOffline", { host: room.remote.displayName })
      : undefined;
  const effectiveLeaderMemberId =
    pendingLeaderId !== undefined ? (pendingLeaderId ?? undefined) : room.leaderMemberId;
  const leaderError =
    roomLeaderError !== null
      ? t("settings.leaderMode.updateFailed", { message: roomLeaderError.message })
      : null;

  const selectLeader = (nextLeaderId: string | null): void => {
    groupStore.selectRoomLeader(room.roomId, nextLeaderId);
  };
  const canOpenWorkspaceSidebar =
    onToggleWorkspaceSidebar !== undefined &&
    room.members.length > 0 &&
    (room.remote === undefined || room.remote.filePreview === true);

  const members = visibleRoomMembers(room);
  const delegatedThreads = useMemo(
    () => deriveRoomDelegatedThreads(room, sessionList, sessionStatuses),
    [room, sessionList, sessionStatuses],
  );
  const memberSidebarVisibilitySupported = canToggleMemberSidebarVisibility(
    room,
    supportsMemberSidebarVisibility,
  );
  const workspaceName = workspaceTitleOf(room.defaultCwd) || room.defaultCwd;

  const isUnindexedRemoteThread = (member: GroupMember): boolean => {
    if (room.remote === undefined || member.harnessId !== "codex" || member.lastDeliveredSeq > 0) {
      return false;
    }
    const sid = member.threadId as SessionId;
    return sessionList.byId[sid] === undefined && sessionStatuses.get(sid) === undefined;
  };

  const handleJumpMemberThread = (member: GroupMember): void => {
    if (isUnindexedRemoteThread(member)) {
      setJumpHint(t("member.jumpPendingToast", { name: member.displayName }));
      return;
    }
    groupStore.jumpToMemberThread(room.roomId, member.threadId);
  };

  const startEditMember = (member: GroupMember): void => {
    setOpenMemberMenuId(null);
    setEditingMember(member);
    setEditDisplayName(member.displayName);
    setEditNote(member.note ?? "");
    setEditError(null);
  };

  const saveMemberEdits = async (): Promise<void> => {
    if (!editingMember || savingMember) return;
    const trimmedName = editDisplayName.trim() || editingMember.displayName;
    setSavingMember(true);
    setEditError(null);
    try {
      await groupStore.updateMember({
        roomId: room.roomId,
        memberId: editingMember.memberId,
        displayName: trimmedName,
        note: editNote.trim(),
      });
      setEditingMember(null);
    } catch (err: unknown) {
      setEditError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMember(false);
    }
  };

  const confirmRemoveMember = async (): Promise<void> => {
    if (!removingMember || removingBusy) return;
    setRemovingBusy(true);
    setRemoveError(null);
    try {
      await groupStore.removeMember(room.roomId, removingMember.memberId);
      setRemovingMember(null);
    } catch (err: unknown) {
      setRemoveError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemovingBusy(false);
    }
  };

  const canHandoffMember =
    room.remote === undefined && loadModelCatalog !== undefined && onHandoffMember !== undefined;

  const handoffMember = useMemo(
    () =>
      handoffMemberSnapshot === null
        ? null
        : (members.find((candidate) => candidate.memberId === handoffMemberSnapshot.memberId) ??
          handoffMemberSnapshot),
    [handoffMemberSnapshot, members],
  );

  const otherHandoffGroupTargets = useMemo(() => {
    if (handoffMember === null) return undefined;
    const others = groupStore
      .findMembersByThreadId(handoffMember.threadId)
      .filter((entry) => entry.roomId !== room.roomId)
      .map((entry) => `${entry.roomTitle} · @${entry.displayName}`);
    return others.length > 0 ? others : undefined;
  }, [groupStore, handoffMember, room.roomId]);

  const closeHandoffModalFor = (targetRoomId: string, targetMemberId: string): void => {
    if (activeRoomIdRef.current !== targetRoomId) return;
    setHandoffMemberSnapshot((prev) => (prev?.memberId === targetMemberId ? null : prev));
    if (
      activeHandoffOpRef.current?.roomId === targetRoomId &&
      activeHandoffOpRef.current.memberId === targetMemberId
    ) {
      activeHandoffOpRef.current = null;
    }
  };

  const handleSubmitMemberHandoff = async (
    input: GroupMemberHandoffSubmitInput,
  ): Promise<GroupMemberHandoffSubmitResult> => {
    if (onHandoffMember === undefined) {
      throw new Error("Member handoff is unavailable.");
    }
    const opId = ++handoffOpSeqRef.current;
    activeHandoffOpRef.current = {
      id: opId,
      roomId: input.roomId,
      memberId: input.member.memberId,
    };
    const result = await onHandoffMember(input);
    const isStillCurrent =
      activeRoomIdRef.current === input.roomId && activeHandoffOpRef.current?.id === opId;
    if (result.rebound && isStillCurrent) {
      setJumpHint(
        translateRef.current("member.handoffSucceeded", {
          name: input.member.displayName,
          harness: input.targetHarnessLabel,
        }),
      );
    }
    return result;
  };

  return (
    <header className={css.header} data-window-drag>
      <div className={css.headerRow1}>
        <div className={css.headerIdentity}>
          <GroupAvatarStack members={room.members} size="md" />
          <div className={css.headerTitleBlock}>
            <h1 className={css.roomTitle} title={room.title}>
              {room.title}
            </h1>
            {resolveGroupRoomMode(room) === "workbench" && (
              <span className={css.modeBadge} data-group-header-mode="workbench">
                <svg width={11} height={11} viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <rect
                    x="2"
                    y="2"
                    width="5"
                    height="5"
                    rx="1.2"
                    stroke="currentColor"
                    strokeWidth="1.45"
                  />
                  <rect
                    x="9"
                    y="2"
                    width="5"
                    height="5"
                    rx="1.2"
                    stroke="currentColor"
                    strokeWidth="1.45"
                  />
                  <rect
                    x="2"
                    y="9"
                    width="5"
                    height="5"
                    rx="1.2"
                    stroke="currentColor"
                    strokeWidth="1.45"
                  />
                  <rect
                    x="9"
                    y="9"
                    width="5"
                    height="5"
                    rx="1.2"
                    stroke="currentColor"
                    strokeWidth="1.45"
                  />
                </svg>
                <span>{t("workbench.badge")}</span>
              </span>
            )}
            {room.remote !== undefined && (
              <span
                className={css.remoteHostPill}
                data-color={resolveRemotePeerColor(room.remote.hostId, room.remote.color)}
                title={room.remote.displayName}
              >
                <span className={css.remoteHostPillDot} aria-hidden="true" />
                <span className={css.remoteHostPillName}>{room.remote.displayName}</span>
              </span>
            )}
            {canOpenWorkspaceSidebar && onOpenWorkspaceFiles !== undefined ? (
              <Tooltip label={t("header.workspace", { name: room.defaultCwd })} side="bottom">
                <button
                  type="button"
                  className={clsx(css.workspacePill, css.workspacePillBtn)}
                  onClick={onOpenWorkspaceFiles}
                >
                  {workspaceName}
                </button>
              </Tooltip>
            ) : (
              <span
                className={css.workspacePill}
                title={t("header.workspace", { name: room.defaultCwd })}
              >
                {workspaceName}
              </span>
            )}
            {room.relayPaused && (
              <Tooltip label={t("header.resumeRelay")} side="bottom">
                <button
                  type="button"
                  className={css.pausedBadge}
                  onClick={() => {
                    void groupStore
                      .updateRoom({ roomId: room.roomId, relayPaused: false })
                      .catch(() => undefined);
                  }}
                >
                  {t("header.relayPausedBadge")}
                </button>
              </Tooltip>
            )}
          </div>
        </div>

        <div className={css.headerActions}>
          <GroupSubsessionsMenu
            roomId={room.roomId}
            summary={delegatedThreads}
            onOpenSubsession={(threadId) => groupStore.jumpToMemberThread(room.roomId, threadId)}
            t={t}
          />

          {sharedMemorySupported && onOpenSharedMemory !== undefined && (
            <Tooltip
              label={t("header.memoryTooltip", { version: String(room.memoryVersion) })}
              side="bottom"
            >
              <button
                type="button"
                className={clsx(css.headerActionBtn, sharedMemoryActive && css.headerMemoryOpenBtn)}
                aria-label={t("header.memory")}
                aria-pressed={sharedMemoryActive}
                data-group-memory-btn=""
                data-group-memory-active={sharedMemoryActive ? "true" : undefined}
                onClick={onOpenSharedMemory}
              >
                <IconSparkleRegular size={14} />
                <span className={css.actionBtnLabel}>{t("header.memory")}</span>
                {room.memoryVersion > 0 && (
                  <span className={css.memoryVersionText}>v{room.memoryVersion}</span>
                )}
              </button>
            </Tooltip>
          )}

          <Tooltip label={addMemberDisabledReason ?? t("header.addMember")} side="bottom">
            <span className={css.headerActionTooltipWrap}>
              <button
                type="button"
                className={clsx(css.headerActionBtn, css.headerPrimaryBtn)}
                aria-label={t("header.addMember")}
                disabled={addMemberDisabled}
                data-group-header-add-member=""
                onClick={onOpenAddMember}
              >
                <IconPlusOutlineRegular size={13} />
                <span className={css.actionBtnLabel}>{t("header.addMember")}</span>
              </button>
            </span>
          </Tooltip>

          <GroupSettingsPopover
            open={settingsOpen}
            room={room}
            members={members}
            effectiveLeaderMemberId={effectiveLeaderMemberId}
            leaderModeSupported={leaderModeSupported}
            leaderError={leaderError}
            onSelectLeader={selectLeader}
            sessionList={sessionList}
            sessionStatuses={sessionStatuses}
            groupStore={groupStore}
            harnessLabelOf={harnessLabelOf}
            memberSidebarVisibilitySupported={memberSidebarVisibilitySupported}
            canAddMembers
            addMemberDisabled={addMemberDisabled}
            addMemberDisabledReason={addMemberDisabledReason}
            onOpenAddMember={onOpenAddMember}
            onJumpMemberThread={handleJumpMemberThread}
            onRequestRemoveMember={(member) => {
              setRemoveError(null);
              setRemovingMember(member);
            }}
            onRequestDeleteRoom={() => groupStore.openDeleteModal(room.roomId)}
            onNotify={setJumpHint}
            onClose={() => setSettingsOpen(false)}
            t={t}
            anchor={
              <Tooltip label={t("header.settings")} side="bottom" align="end">
                <button
                  type="button"
                  className={clsx(css.headerActionBtn, css.headerIconOnlyBtn)}
                  aria-label={t("header.settings")}
                  aria-expanded={settingsOpen}
                  onClick={() => setSettingsOpen((prev) => !prev)}
                >
                  <IconSettingsOutlineRegular size={16} />
                </button>
              </Tooltip>
            }
          />

          {showSummaryIslandToggle && onToggleSummaryIsland !== undefined && (
            <SummaryIslandToggleButton
              open={summaryIslandOpen}
              label={t(
                summaryIslandOpen ? "summaryIsland.toggleClose" : "summaryIsland.toggleOpen",
              )}
              onToggle={onToggleSummaryIsland}
              surface="group"
            />
          )}

          {canOpenWorkspaceSidebar && (
            <Tooltip
              label={t(
                workspaceSidebarExpanded
                  ? "header.workspaceCloseTooltip"
                  : "header.workspaceOpenTooltip",
              )}
              side="bottom"
              align="end"
            >
              <button
                type="button"
                className={clsx(
                  css.headerActionBtn,
                  css.headerIconOnlyBtn,
                  css.workspaceCornerBtn,
                  workspaceSidebarExpanded && css.headerMemoryActiveBtn,
                )}
                aria-label={t(
                  workspaceSidebarExpanded
                    ? "header.workspaceCloseTooltip"
                    : "header.workspaceOpenTooltip",
                )}
                aria-pressed={workspaceSidebarExpanded}
                data-group-workspace-btn
                onClick={onToggleWorkspaceSidebar}
              >
                <IconPanelLeftOutlineRegular size={16} className={css.workspaceSidebarIcon} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Row 2: Member Status Pills (avatar + displayName + live status dot, no @handle) */}
      <div className={css.memberStrip} role="list">
        {members.map((member) => {
          const runtime = deriveMemberRuntimeStatus(member, sessionList, sessionStatuses);
          const accent = resolveMemberAccent(member);
          const statusClass = {
            running: css.statusRunning,
            "needs-you": css.statusNeedsYou,
            idle: css.statusIdle,
            muted: css.statusMuted,
          }[runtime.status];
          const statusLabel = t(`member.status.${runtime.status}`);
          const pendingRemote = isUnindexedRemoteThread(member);
          const isLeader = effectiveLeaderMemberId === member.memberId;
          const memberSubActivity = delegatedThreads.activeSubsessionsByMember[member.memberId];
          const subsessionNeedsYouCount = memberSubActivity?.needsYouCount ?? 0;
          const subsessionRunningCount = memberSubActivity?.runningCount ?? 0;
          const subsessionActiveCount = memberSubActivity?.activeCount ?? 0;
          const subsessionTone = subsessionNeedsYouCount > 0 ? "warning" : "running";
          const subsessionTooltipSuffix =
            subsessionActiveCount > 0
              ? ` · ${
                  subsessionNeedsYouCount > 0 && subsessionRunningCount > 0
                    ? t("subsessions.memberMixedTooltip", {
                        needsYou: String(subsessionNeedsYouCount),
                        running: String(subsessionRunningCount),
                      })
                    : t(
                        subsessionNeedsYouCount > 0
                          ? "subsessions.memberNeedsYouTooltip"
                          : "subsessions.memberRunningTooltip",
                        {
                          count: String(
                            subsessionNeedsYouCount > 0
                              ? subsessionNeedsYouCount
                              : subsessionRunningCount,
                          ),
                        },
                      )
                }`
              : "";
          const isWorkbench = resolveGroupRoomMode(room) === "workbench";
          const workbenchActionsSupported = canUseGroupWorkbenchMode(room);
          const isFocused = focusedMemberId === member.memberId;
          const tooltipParts = [
            `${t(pendingRemote ? "member.jumpPendingTooltip" : "member.jumpTooltip", {
              name: member.displayName,
            })} · ${statusLabel}${subsessionTooltipSuffix}`,
            ...(member.currentTask ? [member.currentTask] : []),
            ...(member.worktree?.branch
              ? [t("workbench.seatWorktree", { branch: member.worktree.branch })]
              : []),
            ...(member.contextResetCount
              ? [t("workbench.seatResetCount", { count: String(member.contextResetCount) })]
              : []),
          ];

          return (
            <div
              key={member.memberId}
              role="listitem"
              style={{ ["--member-accent" as string]: accent } as CSSProperties}
              className={clsx(
                css.memberPill,
                runtime.status === "muted" && css.memberPillMuted,
                runtime.status === "needs-you" && css.memberPillNeedsYou,
                isFocused && css.memberPillFocused,
              )}
              data-group-member-pill={member.memberId}
            >
              <Tooltip label={tooltipParts.join(" · ")} side="bottom">
                <button
                  type="button"
                  className={css.memberPillJump}
                  onClick={() => handleJumpMemberThread(member)}
                >
                  <span className={css.memberAvatarWrap}>
                    <MemberAvatar member={member} size={18} />
                    {subsessionActiveCount > 0 && (
                      <span
                        className={clsx(
                          css.memberSubsessionBadge,
                          subsessionTone === "warning"
                            ? css.memberSubsessionBadgeWarning
                            : css.memberSubsessionBadgeRunning,
                          subsessionActiveCount > 1 && css.memberSubsessionBadgeCount,
                        )}
                        data-member-subsession-badge={subsessionTone}
                        data-member-subsession-count={String(subsessionActiveCount)}
                        aria-hidden="true"
                      >
                        {subsessionActiveCount > 1
                          ? subsessionActiveCount > 9
                            ? "9+"
                            : String(subsessionActiveCount)
                          : null}
                      </span>
                    )}
                  </span>
                  <span className={css.memberPillName}>{member.displayName}</span>
                  {isLeader && (
                    <span className={css.leaderBadge} data-group-leader-badge={member.memberId}>
                      {t("member.leaderBadge")}
                    </span>
                  )}
                  <span className={clsx(css.statusDot, statusClass)} aria-label={statusLabel} />
                </button>
              </Tooltip>

              <Menu
                open={openMemberMenuId === member.memberId}
                onClose={() => setOpenMemberMenuId(null)}
                align="end"
                dense
                portal
                anchor={
                  <button
                    type="button"
                    className={css.memberPillMenuBtn}
                    aria-label={t("member.menu", { name: member.displayName })}
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpenMemberMenuId((prev) =>
                        prev === member.memberId ? null : member.memberId,
                      );
                    }}
                  >
                    <IconEllipsisOutlineRegular size={12} />
                  </button>
                }
              >
                <MenuItemButton
                  onSelect={() => {
                    setOpenMemberMenuId(null);
                    handleJumpMemberThread(member);
                  }}
                >
                  {t("member.openThread")}
                </MenuItemButton>
                {isWorkbench && onFocusMemberChange !== undefined && (
                  <MenuItemButton
                    icon={<FilterEyeIcon />}
                    onSelect={() => {
                      setOpenMemberMenuId(null);
                      onFocusMemberChange(isFocused ? null : member.memberId);
                    }}
                  >
                    {t(isFocused ? "workbench.filterSeatClear" : "workbench.filterSeat")}
                  </MenuItemButton>
                )}
                {workbenchActionsSupported && (
                  <MenuItemButton
                    icon={<ResetContextIcon />}
                    onSelect={() => {
                      setOpenMemberMenuId(null);
                      setResetError(null);
                      setResettingMember(member);
                    }}
                  >
                    {t("workbench.seatReset")}
                  </MenuItemButton>
                )}
                {leaderModeSupported && (member.status === "active" || isLeader) && (
                  <MenuItemButton
                    onSelect={() => {
                      setOpenMemberMenuId(null);
                      selectLeader(isLeader ? null : member.memberId);
                    }}
                  >
                    {isLeader ? t("member.clearLeader") : t("member.setLeader")}
                  </MenuItemButton>
                )}
                {canHandoffMember && (
                  <MenuItemButton
                    icon={<HandoffSwapIcon />}
                    onSelect={() => {
                      setOpenMemberMenuId(null);
                      activeHandoffOpRef.current = null;
                      setHandoffMemberSnapshot(member);
                    }}
                  >
                    {t("member.handoff")}
                  </MenuItemButton>
                )}
                <MenuItemButton
                  onSelect={() => {
                    setOpenMemberMenuId(null);
                    void groupStore
                      .updateMember({
                        roomId: room.roomId,
                        memberId: member.memberId,
                        status: member.status === "muted" ? "active" : "muted",
                      })
                      .catch(() => undefined);
                  }}
                >
                  {member.status === "muted" ? t("member.unmute") : t("member.mute")}
                </MenuItemButton>
                <MenuItemButton
                  icon={<IconEditOutlineRegular size={13} />}
                  onSelect={() => startEditMember(member)}
                >
                  {t("member.edit")}
                </MenuItemButton>
                <MenuItemButton
                  separatorBefore
                  danger
                  icon={<IconTrashOutlineRegular size={13} />}
                  onSelect={() => {
                    setOpenMemberMenuId(null);
                    setRemoveError(null);
                    setRemovingMember(member);
                  }}
                >
                  {t("member.remove")}
                </MenuItemButton>
              </Menu>
            </div>
          );
        })}
      </div>

      {/* Edit Member Modal (displayName + optional note only, no handle/ID) */}
      <Modal
        open={editingMember !== null}
        onClose={() => {
          if (!savingMember) setEditingMember(null);
        }}
        title={t("member.editTitle")}
        closeLabel={t("close")}
        footer={
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={savingMember}
              onClick={() => setEditingMember(null)}
            >
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={savingMember || editDisplayName.trim() === ""}
              onClick={() => void saveMemberEdits()}
            >
              {t("save")}
            </Button>
          </>
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <label className={css.settingsField}>
            <span className={css.settingsLabel}>{t("member.displayNameLabel")}</span>
            <input
              type="text"
              data-modal-autofocus
              className={css.settingsInput}
              placeholder={t("member.displayNamePlaceholder")}
              value={editDisplayName}
              onChange={(e) => {
                setEditDisplayName(e.target.value);
                setEditError(null);
              }}
              onCompositionStart={editMemberIme.onCompositionStart}
              onCompositionEnd={editMemberIme.onCompositionEnd}
              onBlur={editMemberIme.onBlur}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !editMemberIme.isComposing(e)) {
                  e.preventDefault();
                  void saveMemberEdits();
                }
              }}
            />
          </label>
          <label className={css.settingsField}>
            <span className={css.settingsLabel}>{t("member.noteLabel")}</span>
            <input
              type="text"
              className={css.settingsInput}
              placeholder={t("member.notePlaceholder")}
              value={editNote}
              onChange={(e) => setEditNote(e.target.value)}
            />
          </label>
          {editError !== null && (
            <div
              style={{ fontSize: 12, color: "var(--dsw-alias-state-error-primary)" }}
              role="alert"
            >
              {editError}
            </div>
          )}
        </div>
      </Modal>

      {/* Remove Member Confirmation Modal */}
      <Modal
        open={removingMember !== null}
        onClose={() => {
          if (!removingBusy) {
            setRemoveError(null);
            setRemovingMember(null);
          }
        }}
        title={removingMember ? t("member.removeTitle", { name: removingMember.displayName }) : ""}
        description={
          removingMember ? t("member.removeDesc", { name: removingMember.displayName }) : undefined
        }
        closeLabel={t("close")}
        footer={
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={removingBusy}
              onClick={() => {
                setRemoveError(null);
                setRemovingMember(null);
              }}
            >
              {t("cancel")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className={css.dangerTextBtn}
              disabled={removingBusy}
              onClick={() => void confirmRemoveMember()}
            >
              {t("member.removeConfirm")}
            </Button>
          </>
        }
      >
        {removeError !== null && (
          <div className={css.modalError} role="alert">
            {removeError}
          </div>
        )}
      </Modal>

      <Modal
        open={resettingMember !== null}
        onClose={() => {
          if (!resettingBusy) {
            setResetError(null);
            setResettingMember(null);
          }
        }}
        title={t("workbench.seatReset")}
        description={
          resettingMember
            ? t("workbench.seatResetConfirm", { name: resettingMember.displayName })
            : undefined
        }
        closeLabel={t("close")}
        footer={
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={resettingBusy}
              onClick={() => {
                setResetError(null);
                setResettingMember(null);
              }}
            >
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={resettingBusy}
              onClick={() => {
                const target = resettingMember;
                if (!target || resettingBusy) return;
                setResettingBusy(true);
                setResetError(null);
                void groupStore
                  .resetMember(room.roomId, target.memberId)
                  .then(() => {
                    setResettingMember(null);
                    setJumpHint(
                      translateRef.current("workbench.seatResetDone", { name: target.displayName }),
                    );
                  })
                  .catch((err: unknown) => {
                    const message = err instanceof Error ? err.message : String(err);
                    setResetError(
                      translateRef.current("workbench.seatResetFailed", {
                        name: target.displayName,
                        message,
                      }),
                    );
                  })
                  .finally(() => setResettingBusy(false));
              }}
            >
              {resettingBusy ? t("workbench.seatResetting") : t("workbench.seatReset")}
            </Button>
          </>
        }
      >
        {resetError !== null && (
          <div className={css.modalError} role="alert">
            {resetError}
          </div>
        )}
      </Modal>
      {canHandoffMember && loadModelCatalog !== undefined && handoffMember !== null && (
        <GroupMemberHandoffModal
          key={`${room.roomId}:${handoffMember.memberId}`}
          roomId={room.roomId}
          member={handoffMember}
          otherGroupTargets={otherHandoffGroupTargets}
          loadModelCatalog={loadModelCatalog}
          onSubmit={handleSubmitMemberHandoff}
          onRetryRebind={async (targetSessionId, targetHarnessLabel) => {
            const targetRoomId = room.roomId;
            const targetMemberId = handoffMember.memberId;
            const targetMemberName = handoffMember.displayName;
            await groupStore.rebindMember({
              roomId: targetRoomId,
              memberId: targetMemberId,
              threadId: targetSessionId,
            });
            if (activeRoomIdRef.current === targetRoomId) {
              setJumpHint(
                translateRef.current("member.handoffSucceeded", {
                  name: targetMemberName,
                  harness: targetHarnessLabel,
                }),
              );
            }
          }}
          onOpenTargetSession={(targetSessionId) => {
            groupStore.jumpToMemberThread(room.roomId, targetSessionId);
          }}
          onClose={() => closeHandoffModalFor(room.roomId, handoffMember.memberId)}
          t={t}
        />
      )}

      {jumpHint !== null && <Toast text={jumpHint} onDone={() => setJumpHint(null)} />}
    </header>
  );
});
