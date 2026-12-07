/** Two-row frosted HUD Group Chat header: identity + actions on row 1, direct-jump member status pills on row 2. */
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  GROUP_MEMORY_BYTES_PER_KB,
  GROUP_MEMORY_MAX_KB,
  GROUP_MEMORY_MIN_KB,
  MAX_GROUP_AGENT_HOPS,
  resolveGroupMaxAgentHops,
  resolveGroupMemoryMaxBytes,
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
  IconChevronDownOutlineRegular,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconPanelLeftOutlineRegular,
  IconPinFillRegular,
  IconPinOutlineRegular,
  IconPlusOutlineRegular,
  IconSettingsOutlineRegular,
  IconSparkleRegular,
  IconTrashOutlineRegular,
  IconWarningOutlineRegular,
  Menu,
  MenuItemButton,
  Modal,
  Switch,
  Toast,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { SelectField } from "../SelectField.tsx";
import {
  canAccessGroupSharedMemory,
  canConfigureGroupLeaderMode,
  canConfigureGroupSharedMemoryMaxBytes,
  canToggleMemberSidebarVisibility,
  deriveMemberRuntimeStatus,
  deriveRoomDelegatedThreads,
  getRoomMemoryMaxBytesCoordinator,
  groupMemoryMaxBytesToKb,
  isGroupMemberVisibleInSidebar,
  parseGroupMaxAgentHopsInput,
  parseGroupMemoryMaxKbInput,
  visibleRoomMembers,
  type MemoryMaxBytesQueueObserver,
} from "./derive.ts";
import { GroupAvatarStack, MemberAvatar, resolveMemberAccent } from "./GroupAvatarStack.tsx";
import { GroupSubsessionsMenu } from "./GroupSubsessionsMenu.tsx";
import {
  GroupMemberHandoffModal,
  type GroupMemberHandoffSubmitInput,
  type GroupMemberHandoffSubmitResult,
} from "./GroupMemberHandoffModal.tsx";
import { GroupMemoryModal } from "./GroupMemoryModal.tsx";
import { useImeGuard } from "./ime-guard.ts";
import {
  applyPendingReplyPolicy,
  createLatestPolicyQueue,
  resolveReplyPolicySelectionId,
  type LatestPolicyQueue,
  type PendingReplyPolicy,
  type ReplyPolicySelectionId,
} from "./reply-target.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupChatPage.module.css";

export interface GroupChatHeaderProps {
  readonly room: GroupRoom;
  readonly sessionList: SessionListState;
  readonly sessionStatuses: SessionStatusSnapshot;
  readonly groupStore: GroupStore;
  readonly onOpenAddMember: () => void;
  readonly loadModelCatalog?: (() => Promise<ModelCatalog>) | undefined;
  readonly onHandoffMember?:
    ((input: GroupMemberHandoffSubmitInput) => Promise<GroupMemberHandoffSubmitResult>) | undefined;
  readonly supportsMemberSidebarVisibility?: boolean | undefined;
  readonly workspaceSidebarExpanded?: boolean | undefined;
  readonly onToggleWorkspaceSidebar?: (() => void) | undefined;
  readonly onOpenWorkspaceFiles?: (() => void) | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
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

function EyeIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M1.5 8c1.1-3.05 3.68-4.75 6.5-4.75S13.4 4.95 14.5 8c-1.1 3.05-3.68 4.75-6.5 4.75S2.6 11.05 1.5 8Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="8" r="2.1" fill="currentColor" />
    </svg>
  );
}

function EyeOffIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.2 2.2L13.8 13.8M6.53 6.53a2.1 2.1 0 0 0 2.94 2.94M4.3 4.35C2.96 5.28 1.98 6.62 1.5 8c1.1 3.05 3.68 4.75 6.5 4.75 1.15 0 2.23-.28 3.2-.78M7.34 3.3c.22-.03.44-.05.66-.05 2.82 0 5.4 1.7 6.5 4.75-.38 1.05-1 2-1.82 2.75"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export const GroupChatHeader = memo(function GroupChatHeader({
  room,
  sessionList,
  sessionStatuses,
  groupStore,
  onOpenAddMember,
  loadModelCatalog,
  onHandoffMember,
  supportsMemberSidebarVisibility = false,
  workspaceSidebarExpanded = false,
  onToggleWorkspaceSidebar,
  onOpenWorkspaceFiles,
  t,
}: GroupChatHeaderProps): ReactNode {
  const effectiveMaxAgentHops = resolveGroupMaxAgentHops(room);
  const effectiveMemoryMaxBytes = resolveGroupMemoryMaxBytes(room);
  const effectiveMemoryMaxKb = groupMemoryMaxBytesToKb(effectiveMemoryMaxBytes);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsOpenRef = useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;
  const [nameDraft, setNameDraft] = useState(room.title);
  const [hopsDraft, setHopsDraft] = useState(String(effectiveMaxAgentHops));
  const [hopsError, setHopsError] = useState<string | null>(null);
  const memoryCoordinator = getRoomMemoryMaxBytesCoordinator(groupStore);
  const [memoryMaxKbDraft, setMemoryMaxKbDraft] = useState(() =>
    String(
      groupMemoryMaxBytesToKb(
        memoryCoordinator.getPendingBytes(room.roomId) ?? effectiveMemoryMaxBytes,
      ),
    ),
  );
  const [memoryMaxKbError, setMemoryMaxKbError] = useState<string | null>(null);
  const [pendingMemoryMaxBytes, setPendingMemoryMaxBytes] = useState<number | null>(() =>
    memoryCoordinator.getPendingBytes(room.roomId),
  );
  const memoryMaxKbDirtyRef = useRef(false);
  const effectiveMemoryMaxKbRef = useRef(effectiveMemoryMaxKb);
  const activeRoomIdRef = useRef(room.roomId);
  activeRoomIdRef.current = room.roomId;
  const hopsInputId = useId();
  const hopsHintId = `${hopsInputId}-hint`;
  const memoryMaxKbInputId = useId();
  const memoryMaxKbHintId = `${memoryMaxKbInputId}-hint`;
  const [memberNamesOpen, setMemberNamesOpen] = useState(false);
  const [memberNameDrafts, setMemberNameDrafts] = useState<Record<string, string>>({});
  const [savingMemberId, setSavingMemberId] = useState<string | null>(null);
  const [togglingVisibilityIds, setTogglingVisibilityIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [memberNameError, setMemberNameError] = useState<string | null>(null);
  const [openMemberMenuId, setOpenMemberMenuId] = useState<string | null>(null);
  const [editingMember, setEditingMember] = useState<GroupMember | null>(null);
  const [editDisplayName, setEditDisplayName] = useState("");
  const [editNote, setEditNote] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [savingMember, setSavingMember] = useState(false);
  const [removingMember, setRemovingMember] = useState<GroupMember | null>(null);
  const [removingBusy, setRemovingBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [handoffMemberSnapshot, setHandoffMemberSnapshot] = useState<GroupMember | null>(null);
  const handoffOpSeqRef = useRef(0);
  const activeHandoffOpRef = useRef<{
    readonly id: number;
    readonly roomId: string;
    readonly memberId: string;
  } | null>(null);
  const [jumpHint, setJumpHint] = useState<string | null>(null);
  const [pendingPolicy, setPendingPolicy] = useState<PendingReplyPolicy | null>(null);
  const prevRoomIdRef = useRef(room.roomId);
  const translateRef = useRef(t);
  translateRef.current = t;
  const policyQueueRef = useRef<LatestPolicyQueue | null>(null);
  policyQueueRef.current ??= createLatestPolicyQueue({
    onPendingChange: (next) => setPendingPolicy(next),
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      setJumpHint(translateRef.current("composer.policyUpdateFailed", { message: msg }));
    },
  });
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
  const [memoryOpen, setMemoryOpen] = useState(false);
  const settingsIme = useImeGuard(
    `${room.roomId}:${String(settingsOpen)}:${String(memberNamesOpen)}`,
  );
  const editMemberIme = useImeGuard(editingMember?.memberId ?? null);

  useEffect(() => {
    setNameDraft(room.title);
    setHopsDraft(String(effectiveMaxAgentHops));
    setHopsError(null);
  }, [room.title, effectiveMaxAgentHops]);

  useEffect(() => {
    effectiveMemoryMaxKbRef.current = effectiveMemoryMaxKb;
  }, [effectiveMemoryMaxKb]);

  useEffect(() => {
    const observer: MemoryMaxBytesQueueObserver = {
      onPendingChange: (nextBytes) => setPendingMemoryMaxBytes(nextBytes),
      onRollback: (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        memoryMaxKbDirtyRef.current = false;
        setMemoryMaxKbDraft(String(effectiveMemoryMaxKbRef.current));
        setMemoryMaxKbError(msg);
        if (!settingsOpenRef.current) {
          groupStore.showNotice(msg);
        }
      },
    };
    const activePending = memoryCoordinator.attach(room.roomId, observer);
    setPendingMemoryMaxBytes(activePending);
    memoryMaxKbDirtyRef.current = false;
    setMemoryMaxKbDraft(
      String(
        activePending !== null
          ? groupMemoryMaxBytesToKb(activePending)
          : effectiveMemoryMaxKbRef.current,
      ),
    );
    setMemoryMaxKbError(null);
    return () => {
      memoryCoordinator.detach(room.roomId, observer);
    };
  }, [groupStore, memoryCoordinator, room.roomId]);

  useEffect(() => {
    if (memoryCoordinator.getPendingBytes(room.roomId) !== null || memoryMaxKbDirtyRef.current) {
      return;
    }
    setMemoryMaxKbDraft(String(effectiveMemoryMaxKb));
  }, [
    memoryCoordinator,
    room.roomId,
    effectiveMemoryMaxBytes,
    effectiveMemoryMaxKb,
    pendingMemoryMaxBytes,
  ]);

  useEffect(() => {
    const roomChanged = prevRoomIdRef.current !== room.roomId;
    prevRoomIdRef.current = room.roomId;
    if (!roomChanged) return;
    setMemberNamesOpen(false);
    setMemberNameDrafts({});
    setTogglingVisibilityIds((prev) => (prev.size === 0 ? prev : new Set()));
    setMemberNameError(null);
    policyQueueRef.current?.reset();
    setHopsError(null);
    setJumpHint(null);
    setMemoryOpen(false);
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

  useEffect(
    () => () => {
      policyQueueRef.current?.reset();
    },
    [],
  );

  const sharedMemorySupported = canAccessGroupSharedMemory(room);
  const sharedMemoryMaxBytesSupported = canConfigureGroupSharedMemoryMaxBytes(room);
  const leaderModeSupported = canConfigureGroupLeaderMode(room);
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
  const effectiveLeaderMember =
    effectiveLeaderMemberId !== undefined
      ? members.find((member) => member.memberId === effectiveLeaderMemberId)
      : undefined;
  const displayRoom = useMemo(
    () => applyPendingReplyPolicy(room, pendingPolicy),
    [room, pendingPolicy],
  );
  const savedPolicyId = resolveReplyPolicySelectionId(room);
  const selectedPolicyId = pendingPolicy?.id ?? savedPolicyId;
  const defaultMemberId = displayRoom.unmentionedMemberId;
  const leaderModeActive = leaderModeSupported && effectiveLeaderMemberId !== undefined;
  const isDefaultSyncedWithLeader =
    leaderModeActive &&
    pendingPolicy === null &&
    room.leaderSyncedDefaultMember === true &&
    displayRoom.unmentionedPolicy === "none" &&
    displayRoom.unmentionedMemberId === effectiveLeaderMemberId;
  const allowMentionsLabel = t(
    leaderModeActive ? "settings.allowAgentMentions.leader" : "settings.allowAgentMentions",
  );
  const allowMentionsDesc = t(
    leaderModeActive
      ? "settings.allowAgentMentions.leaderDesc"
      : "settings.allowAgentMentions.desc",
  );
  const showRoomSection =
    (sharedMemorySupported && sharedMemoryMaxBytesSupported) || members.length > 0;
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

  const saveInlineMemberName = async (member: GroupMember): Promise<void> => {
    const draft = (memberNameDrafts[member.memberId] ?? member.displayName).trim();
    if (
      !draft ||
      draft === member.displayName ||
      savingMemberId !== null ||
      togglingVisibilityIds.has(member.memberId)
    ) {
      return;
    }
    setSavingMemberId(member.memberId);
    setMemberNameError(null);
    try {
      await groupStore.updateMember({
        roomId: room.roomId,
        memberId: member.memberId,
        displayName: draft,
      });
      setMemberNameDrafts((prev) => {
        const { [member.memberId]: _cleared, ...rest } = prev;
        return rest;
      });
    } catch (err: unknown) {
      setMemberNameError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMemberId(null);
    }
  };

  const toggleMemberSidebarVisibility = async (member: GroupMember): Promise<void> => {
    if (
      !memberSidebarVisibilitySupported ||
      savingMemberId === member.memberId ||
      togglingVisibilityIds.has(member.memberId)
    ) {
      return;
    }
    setTogglingVisibilityIds((prev) => new Set(prev).add(member.memberId));
    setMemberNameError(null);
    try {
      await groupStore.updateMember({
        roomId: room.roomId,
        memberId: member.memberId,
        showInSidebar: !isGroupMemberVisibleInSidebar(member),
      });
    } catch (err: unknown) {
      setMemberNameError(err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingVisibilityIds((prev) => {
        if (!prev.has(member.memberId)) return prev;
        const next = new Set(prev);
        next.delete(member.memberId);
        return next;
      });
    }
  };

  const saveRoomName = (): void => {
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === room.title) return;
    void groupStore.updateRoom({ roomId: room.roomId, title: trimmed }).catch(() => undefined);
  };

  const commitHops = (): void => {
    const parsed = parseGroupMaxAgentHopsInput(hopsDraft);
    if (parsed === null) {
      setHopsDraft(String(effectiveMaxAgentHops));
      setHopsError(null);
      return;
    }
    setHopsDraft(String(parsed));
    setHopsError(null);
    if (parsed !== effectiveMaxAgentHops) {
      const targetRoomId = room.roomId;
      const previousHops = effectiveMaxAgentHops;
      void groupStore
        .updateRoom({ roomId: targetRoomId, maxAgentHops: parsed })
        .catch((err: unknown) => {
          if (activeRoomIdRef.current !== targetRoomId) return;
          setHopsDraft(String(previousHops));
          setHopsError(err instanceof Error ? err.message : String(err));
        });
    }
  };

  const commitMemoryMaxKb = (explicit = false): void => {
    if (!sharedMemoryMaxBytesSupported) return;
    const wasDirty = memoryMaxKbDirtyRef.current;
    if (!wasDirty && !explicit) return;
    const parsedKb = parseGroupMemoryMaxKbInput(memoryMaxKbDraft);
    memoryMaxKbDirtyRef.current = false;
    if (parsedKb === null) {
      const fallbackBytes =
        memoryCoordinator.reassociatePending(room.roomId) ?? effectiveMemoryMaxBytes;
      setMemoryMaxKbDraft(String(groupMemoryMaxBytesToKb(fallbackBytes)));
      setMemoryMaxKbError(null);
      return;
    }
    setMemoryMaxKbDraft(String(parsedKb));
    setMemoryMaxKbError(null);
    const nextBytes = parsedKb * GROUP_MEMORY_BYTES_PER_KB;
    const targetRoomId = room.roomId;
    memoryCoordinator.submit(
      targetRoomId,
      nextBytes,
      effectiveMemoryMaxBytes,
      async (bytes) => {
        await groupStore.updateRoom({ roomId: targetRoomId, memoryMaxBytes: bytes });
      },
      (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        groupStore.showNotice(msg);
      },
    );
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

          {sharedMemorySupported && (
            <Tooltip
              label={t("header.memoryTooltip", { version: String(room.memoryVersion) })}
              side="bottom"
            >
              <button
                type="button"
                className={clsx(
                  css.headerActionBtn,
                  room.memoryVersion > 0 && css.headerMemoryActiveBtn,
                )}
                aria-label={t("header.memory")}
                data-group-memory-btn
                onClick={() => setMemoryOpen(true)}
              >
                <IconSparkleRegular size={13} />
                <span className={css.actionBtnLabel}>{t("header.memory")}</span>
                {room.memoryVersion > 0 && (
                  <span className={css.memoryVersionPill}>v{room.memoryVersion}</span>
                )}
              </button>
            </Tooltip>
          )}

          {room.remote === undefined && (
            <Tooltip label={t("header.addMember")} side="bottom">
              <button
                type="button"
                className={clsx(css.headerActionBtn, css.headerPrimaryBtn)}
                aria-label={t("header.addMember")}
                onClick={onOpenAddMember}
              >
                <IconPlusOutlineRegular size={13} />
                <span className={css.actionBtnLabel}>{t("header.addMember")}</span>
              </button>
            </Tooltip>
          )}

          <Menu
            open={settingsOpen}
            onClose={() => {
              settingsOpenRef.current = false;
              setSettingsOpen(false);
              setMemberNamesOpen(false);
              setMemberNameError(null);
              setHopsError(null);
              memoryMaxKbDirtyRef.current = false;
              setMemoryMaxKbDraft(
                String(
                  groupMemoryMaxBytesToKb(
                    memoryCoordinator.reassociatePending(room.roomId) ?? effectiveMemoryMaxBytes,
                  ),
                ),
              );
              setMemoryMaxKbError(null);
            }}
            align="end"
            portal
            anchor={
              <Tooltip label={t("header.settings")} side="bottom" align="end">
                <button
                  type="button"
                  className={clsx(css.headerActionBtn, css.headerIconOnlyBtn)}
                  aria-label={t("header.settings")}
                  aria-expanded={settingsOpen}
                  onClick={() => setSettingsOpen((prev) => !prev)}
                >
                  <IconSettingsOutlineRegular size={14} />
                </button>
              </Tooltip>
            }
          >
            <div className={css.settingsPopover} onClick={(e) => e.stopPropagation()}>
              <div className={css.settingsTitle}>{t("settings.title")}</div>

              <div className={css.settingsField}>
                <span className={css.settingsLabel}>{t("settings.name")}</span>
                <div className={css.settingsNameRow}>
                  <input
                    type="text"
                    className={css.settingsInput}
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    onCompositionStart={settingsIme.onCompositionStart}
                    onCompositionEnd={settingsIme.onCompositionEnd}
                    onBlur={settingsIme.onBlur}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !settingsIme.isComposing(e)) {
                        e.preventDefault();
                        saveRoomName();
                      }
                    }}
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={nameDraft.trim() === "" || nameDraft.trim() === room.title}
                    onClick={saveRoomName}
                  >
                    {t("save")}
                  </Button>
                </div>
              </div>

              <div className={css.settingsDivider} />

              <div className={css.settingsSection}>
                <div className={css.settingsSectionTitle}>{t("settings.section.routing")}</div>

                {leaderModeSupported && members.length > 0 && (
                  <div className={css.settingsField}>
                    <span className={css.settingsLabel}>{t("settings.leaderMode")}</span>
                    <SelectField<string>
                      size="sm"
                      portal={false}
                      ariaLabel={t("settings.leaderMode")}
                      value={effectiveLeaderMemberId ?? ""}
                      options={[
                        { value: "", label: t("settings.leaderMode.off") },
                        ...members
                          .filter(
                            (member) =>
                              member.status === "active" ||
                              member.memberId === effectiveLeaderMemberId,
                          )
                          .map((member) => ({
                            value: member.memberId,
                            label: t(
                              member.status === "muted"
                                ? "settings.leaderMode.memberMuted"
                                : "settings.leaderMode.member",
                              { name: member.displayName },
                            ),
                          })),
                      ]}
                      onChange={(nextLeaderId) => {
                        selectLeader(nextLeaderId === "" ? null : nextLeaderId);
                      }}
                    />
                    <div className={css.settingsHint}>
                      {t(
                        leaderModeActive
                          ? "settings.leaderMode.hint"
                          : "settings.leaderMode.offHint",
                      )}
                    </div>
                    {effectiveLeaderMember?.status === "muted" && (
                      <div
                        className={css.settingsCautionNote}
                        role="note"
                        data-group-leader-muted-note=""
                      >
                        <IconWarningOutlineRegular size={13} className={css.settingsCautionIcon} />
                        <span>{t("settings.leaderMode.mutedCaution")}</span>
                      </div>
                    )}
                    {leaderError !== null && (
                      <div
                        className={css.settingsMemberError}
                        role="alert"
                        data-group-leader-error=""
                      >
                        {leaderError}
                      </div>
                    )}
                  </div>
                )}

                <div className={css.settingsField}>
                  <div className={css.settingsLabelRow}>
                    <span className={css.settingsLabel}>{t("settings.unmentioned")}</span>
                    {isDefaultSyncedWithLeader && (
                      <span className={css.settingsSyncBadge} data-group-default-follows-leader="">
                        {t("settings.unmentioned.followsLeader")}
                      </span>
                    )}
                  </div>
                  <SelectField<ReplyPolicySelectionId>
                    size="sm"
                    portal={false}
                    ariaLabel={t("settings.unmentioned")}
                    value={selectedPolicyId}
                    options={[
                      { value: "policy:none", label: t("settings.unmentioned.none") },
                      {
                        value: "policy:last_speaker",
                        label: t("settings.unmentioned.last_speaker"),
                      },
                      { value: "policy:all", label: t("settings.unmentioned.all") },
                      ...members
                        .filter(
                          (member) =>
                            member.status === "active" || member.memberId === defaultMemberId,
                        )
                        .map((member) => ({
                          value: `member:${member.memberId}` as const,
                          label: t(
                            member.status === "muted"
                              ? "settings.unmentioned.memberMuted"
                              : "settings.unmentioned.member",
                            { name: member.displayName },
                          ),
                        })),
                    ]}
                    onChange={(next) => {
                      policyQueueRef.current?.select(next, savedPolicyId, async (patch) => {
                        await groupStore.updateRoom({ roomId: room.roomId, ...patch });
                      });
                    }}
                  />
                  {isDefaultSyncedWithLeader && (
                    <div className={css.settingsHint}>
                      {t("settings.unmentioned.followsLeaderHint")}
                    </div>
                  )}
                </div>

                <div className={css.settingsRelayGroup}>
                  <div className={css.settingsSwitchRow}>
                    <div className={css.settingsSwitchCopy}>
                      <span className={css.settingsLabel}>{allowMentionsLabel}</span>
                      <div className={css.settingsHint}>{allowMentionsDesc}</div>
                    </div>
                    <Switch
                      checked={room.allowAgentMentions}
                      label={allowMentionsLabel}
                      onChange={(next) => {
                        void groupStore
                          .updateRoom({ roomId: room.roomId, allowAgentMentions: next })
                          .catch(() => undefined);
                      }}
                    />
                  </div>

                  {leaderModeActive && !room.allowAgentMentions && (
                    <div
                      className={css.settingsCautionNote}
                      role="note"
                      data-group-leader-relay-off-note=""
                    >
                      <IconWarningOutlineRegular size={13} className={css.settingsCautionIcon} />
                      <span>{t("settings.allowAgentMentions.leaderOffCaution")}</span>
                    </div>
                  )}

                  {room.allowAgentMentions && (
                    <div className={css.settingsSubField}>
                      <div className={css.settingsHopsRow}>
                        <div>
                          <label className={css.settingsLabel} htmlFor={hopsInputId}>
                            {t("settings.maxAgentHops")}
                          </label>
                          <div className={css.settingsHint} id={hopsHintId}>
                            {t("settings.maxAgentHops.hint")}
                          </div>
                        </div>
                        <input
                          id={hopsInputId}
                          aria-describedby={hopsHintId}
                          type="number"
                          min={0}
                          max={MAX_GROUP_AGENT_HOPS}
                          className={css.hopsInput}
                          value={hopsDraft}
                          onChange={(e) => {
                            setHopsDraft(e.target.value);
                            setHopsError(null);
                          }}
                          onCompositionStart={settingsIme.onCompositionStart}
                          onCompositionEnd={settingsIme.onCompositionEnd}
                          onBlur={() => {
                            settingsIme.onBlur();
                            commitHops();
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !settingsIme.isComposing(e)) {
                              e.preventDefault();
                              commitHops();
                            }
                          }}
                        />
                      </div>
                      {hopsError !== null && (
                        <div className={css.settingsMemberError} role="alert">
                          {hopsError}
                        </div>
                      )}
                      {effectiveMaxAgentHops === 0 ? (
                        <div className={css.settingsCautionNote} role="note">
                          <IconWarningOutlineRegular
                            size={13}
                            className={css.settingsCautionIcon}
                          />
                          <span>{t("settings.maxAgentHops.unlimitedCaution")}</span>
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              </div>

              {showRoomSection && (
                <>
                  <div className={css.settingsDivider} />

                  <div className={css.settingsSection}>
                    <div className={css.settingsSectionTitle}>{t("settings.section.room")}</div>

                    {sharedMemorySupported && sharedMemoryMaxBytesSupported && (
                      <>
                        <div className={css.settingsHopsRow}>
                          <div>
                            <label className={css.settingsLabel} htmlFor={memoryMaxKbInputId}>
                              {t("settings.memoryMaxKb")}
                            </label>
                            <div className={css.settingsHint} id={memoryMaxKbHintId}>
                              {t("settings.memoryMaxKb.hint")}
                            </div>
                          </div>
                          <input
                            id={memoryMaxKbInputId}
                            aria-describedby={memoryMaxKbHintId}
                            type="number"
                            min={GROUP_MEMORY_MIN_KB}
                            max={GROUP_MEMORY_MAX_KB}
                            step={1}
                            className={css.hopsInput}
                            value={memoryMaxKbDraft}
                            onChange={(e) => {
                              memoryMaxKbDirtyRef.current = true;
                              memoryCoordinator.markEdited(room.roomId);
                              setMemoryMaxKbDraft(e.target.value);
                              setMemoryMaxKbError(null);
                            }}
                            onCompositionStart={settingsIme.onCompositionStart}
                            onCompositionEnd={settingsIme.onCompositionEnd}
                            onBlur={() => {
                              settingsIme.onBlur();
                              commitMemoryMaxKb(false);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !settingsIme.isComposing(e)) {
                                e.preventDefault();
                                commitMemoryMaxKb(true);
                              }
                            }}
                          />
                        </div>
                        {memoryMaxKbError !== null && (
                          <div className={css.settingsMemberError} role="alert">
                            {memoryMaxKbError}
                          </div>
                        )}
                      </>
                    )}

                    {members.length > 0 && (
                      <div className={css.settingsMembersSection}>
                        <button
                          type="button"
                          className={css.settingsMembersToggle}
                          aria-expanded={memberNamesOpen}
                          onClick={() => {
                            setMemberNamesOpen((v) => !v);
                            setMemberNameError(null);
                          }}
                        >
                          <span className={css.settingsLabel}>
                            {t("settings.memberNames", { count: String(members.length) })}
                          </span>
                          <IconChevronDownOutlineRegular
                            size={12}
                            className={clsx(
                              css.settingsMembersChevron,
                              memberNamesOpen && css.settingsMembersChevronOpen,
                            )}
                          />
                        </button>
                        {memberNamesOpen && (
                          <div className={css.settingsMembersList}>
                            {members.map((member) => {
                              const draft = memberNameDrafts[member.memberId] ?? member.displayName;
                              const trimmed = draft.trim();
                              const dirty = trimmed.length > 0 && trimmed !== member.displayName;
                              const rowBusy =
                                savingMemberId === member.memberId ||
                                togglingVisibilityIds.has(member.memberId);
                              const visibleInSidebar = isGroupMemberVisibleInSidebar(member);
                              const visibilityLabel = t(
                                visibleInSidebar
                                  ? "member.sidebarVisibleTooltip"
                                  : "member.sidebarHiddenTooltip",
                              );
                              return (
                                <div key={member.memberId} className={css.settingsMemberRow}>
                                  <MemberAvatar member={member} size={18} />
                                  <input
                                    type="text"
                                    className={css.settingsMemberInput}
                                    aria-label={t("member.displayNameLabel")}
                                    placeholder={t("member.displayNamePlaceholder")}
                                    value={draft}
                                    disabled={rowBusy}
                                    onChange={(e) => {
                                      setMemberNameDrafts((prev) => ({
                                        ...prev,
                                        [member.memberId]: e.target.value,
                                      }));
                                      setMemberNameError(null);
                                    }}
                                    onCompositionStart={settingsIme.onCompositionStart}
                                    onCompositionEnd={settingsIme.onCompositionEnd}
                                    onBlur={settingsIme.onBlur}
                                    onKeyDown={(e) => {
                                      if (
                                        e.key === "Enter" &&
                                        !settingsIme.isComposing(e) &&
                                        dirty
                                      ) {
                                        e.preventDefault();
                                        void saveInlineMemberName(member);
                                      }
                                    }}
                                  />
                                  {dirty && (
                                    <Button
                                      variant="outline"
                                      size="sm"
                                      disabled={rowBusy}
                                      onClick={() => void saveInlineMemberName(member)}
                                    >
                                      {t("save")}
                                    </Button>
                                  )}
                                  {memberSidebarVisibilitySupported && (
                                    <Tooltip label={visibilityLabel} side="top" align="end" portal>
                                      <button
                                        type="button"
                                        className={clsx(
                                          css.settingsMemberVisibilityBtn,
                                          visibleInSidebar &&
                                            css.settingsMemberVisibilityBtnVisible,
                                        )}
                                        aria-label={visibilityLabel}
                                        aria-pressed={visibleInSidebar}
                                        data-member-sidebar-toggle={member.memberId}
                                        disabled={rowBusy}
                                        onClick={() => void toggleMemberSidebarVisibility(member)}
                                      >
                                        {visibleInSidebar ? <EyeIcon /> : <EyeOffIcon />}
                                      </button>
                                    </Tooltip>
                                  )}
                                  <Tooltip label={t("member.remove")} side="top" align="end" portal>
                                    <button
                                      type="button"
                                      className={css.settingsMemberRemoveBtn}
                                      aria-label={t("member.remove")}
                                      disabled={rowBusy}
                                      onClick={() => {
                                        setSettingsOpen(false);
                                        setMemberNamesOpen(false);
                                        setRemoveError(null);
                                        setRemovingMember(member);
                                      }}
                                    >
                                      <IconTrashOutlineRegular size={13} />
                                    </button>
                                  </Tooltip>
                                </div>
                              );
                            })}
                            {memberNameError !== null && (
                              <div className={css.settingsMemberError} role="alert">
                                {memberNameError}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </>
              )}

              <div className={css.settingsDivider} />

              <div className={css.settingsFooterActions}>
                <Button
                  variant="outline"
                  size="sm"
                  icon={
                    room.pinned ? (
                      <IconPinFillRegular size={13} />
                    ) : (
                      <IconPinOutlineRegular size={13} />
                    )
                  }
                  onClick={() => {
                    void groupStore
                      .updateRoom({ roomId: room.roomId, pinned: !room.pinned })
                      .catch(() => undefined);
                  }}
                >
                  {room.pinned ? t("settings.unpin") : t("settings.pin")}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className={css.dangerTextBtn}
                  icon={<IconTrashOutlineRegular size={13} />}
                  onClick={() => {
                    setSettingsOpen(false);
                    groupStore.openDeleteModal(room.roomId);
                  }}
                >
                  {t("settings.delete")}
                </Button>
              </div>
            </div>
          </Menu>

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
                <IconPanelLeftOutlineRegular size={14} className={css.workspaceSidebarIcon} />
                <span className={css.actionBtnLabel}>{t("header.workspaceButton")}</span>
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

          return (
            <div
              key={member.memberId}
              role="listitem"
              style={{ ["--member-accent" as string]: accent } as CSSProperties}
              className={clsx(
                css.memberPill,
                runtime.status === "muted" && css.memberPillMuted,
                runtime.status === "needs-you" && css.memberPillNeedsYou,
              )}
              data-group-member-pill={member.memberId}
            >
              <Tooltip
                label={`${t(pendingRemote ? "member.jumpPendingTooltip" : "member.jumpTooltip", {
                  name: member.displayName,
                })} · ${statusLabel}${subsessionTooltipSuffix}`}
                side="bottom"
              >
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

      {sharedMemorySupported && (
        <GroupMemoryModal
          open={memoryOpen}
          roomId={room.roomId}
          roomMemoryVersion={room.memoryVersion}
          roomMemoryMaxBytes={effectiveMemoryMaxBytes}
          groupStore={groupStore}
          onClose={() => setMemoryOpen(false)}
          onNotify={setJumpHint}
          t={t}
        />
      )}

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
