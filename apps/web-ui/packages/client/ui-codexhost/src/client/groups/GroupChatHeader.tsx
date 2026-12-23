/** Two-row frosted HUD Group Chat header: identity + actions on row 1, member status pills on row 2. */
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
import { ChevronDown, SlidersHorizontal } from "lucide-react";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import type { GroupMember, GroupMemberUsageSnapshot, GroupRoom } from "@codexhost/shared-contracts";
import type { ModelCatalog } from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionId, SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import {
  Button,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconPanelLeftOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconSettingsOutlineRegular,
  IconSparkleRegular,
  IconTrashOutlineRegular,
  Menu,
  type MenuEntry,
  MenuItemButton,
  Modal,
  Toast,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  canAccessGroupSharedMemory,
  canConfigureGroupLeaderMode,
  canConfigureGroupRoomAvatar,
  deriveMemberRuntimeStatus,
  deriveRoomDelegatedThreads,
  isRemoteGroupPeerOffline,
  resolveMemberHost,
  roomRemoteHostSummaries,
  visibleRoomMembers,
  type RemotePeerSummaryLike,
} from "./derive.ts";
import { GroupAvatarPopover } from "./GroupAvatarPopover.tsx";
import { GroupAvatarStack, MemberAvatar, resolveMemberAccent } from "./GroupAvatarStack.tsx";
import type { MemberPreviewControl } from "./GroupMemberPreview.tsx";
import { GroupSubsessionsMenu } from "./GroupSubsessionsMenu.tsx";
import { CompactContextIcon, GroupUsagePopover } from "./GroupUsagePopover.tsx";
import { groupsApi } from "./api.ts";
import {
  formatGroupPercent,
  formatGroupUsd,
  resolveContextTone,
  resolveMemberContextPercent,
  summarizeGroupUsage,
} from "./usage-summary.ts";
import {
  GroupMemberHandoffModal,
  type GroupMemberHandoffSubmitInput,
  type GroupMemberHandoffSubmitResult,
} from "./GroupMemberHandoffModal.tsx";
import { GroupSettingsPopover } from "./GroupSettingsPopover.tsx";
import { GroupMobileControlSheet, type GroupMobileSheetView } from "./GroupMobileControlSheet.tsx";
import {
  deriveMobileGroupHeaderSummary,
  GROUP_MOBILE_CONTEXT_ALERT_PERCENT,
} from "./mobile-header.ts";
import type { GroupPendingDeliveryItem, GroupQueuedMessage } from "./message-queue.ts";
import { SummaryIslandToggleButton } from "../summary-island/FloatingSummaryIsland.tsx";
import {
  GroupScheduleButton,
  type GroupSchedulesBinding,
} from "../schedules/GroupScheduleButton.tsx";
import { useImeGuard } from "./ime-guard.ts";
import { EMPTY_SENDER_FILTER, type GroupSenderFilterOption } from "./sender-filter.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupChatPage.module.css";

export interface GroupChatHeaderProps {
  readonly preview?: MemberPreviewControl | undefined;
  readonly room: GroupRoom;
  readonly sessionList: SessionListState;
  readonly sessionStatuses: SessionStatusSnapshot;
  readonly groupStore: GroupStore;
  readonly harnessLabelOf?: ((harnessId: string) => string) | undefined;
  readonly workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined;
  readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
  readonly reconnectingPeerIds?: ReadonlySet<string> | undefined;
  readonly onReconnectPeer?: ((peerId: string) => Promise<void>) | undefined;
  readonly remotePeerOffline?: boolean | undefined;
  readonly onOpenAddMember: () => void;
  readonly onRequestRemoveMember: (member: GroupMember) => void;
  readonly loadModelCatalog?: (() => Promise<ModelCatalog>) | undefined;
  readonly onHandoffMember?:
    ((input: GroupMemberHandoffSubmitInput) => Promise<GroupMemberHandoffSubmitResult>) | undefined;
  readonly workspaceSidebarExpanded?: boolean | undefined;
  readonly onToggleWorkspaceSidebar?: (() => void) | undefined;
  readonly onOpenWorkspaceFiles?: (() => void) | undefined;
  readonly sharedMemoryActive?: boolean | undefined;
  readonly onOpenSharedMemory?: (() => void) | undefined;
  readonly showSummaryIslandToggle?: boolean | undefined;
  readonly summaryIslandOpen?: boolean | undefined;
  readonly onToggleSummaryIsland?: (() => void) | undefined;
  readonly pendingDeliveries?: readonly GroupPendingDeliveryItem[] | undefined;
  readonly queueItems?: readonly GroupQueuedMessage[] | undefined;
  readonly queuePaused?: boolean | undefined;
  readonly onResumeQueue?: (() => void) | undefined;
  readonly onRemoveQueueItem?: ((itemId: string) => void) | undefined;
  readonly onCancelPendingMember?: ((memberId: string) => void) | undefined;
  readonly senderFilterOptions?: readonly GroupSenderFilterOption[] | undefined;
  readonly selectedSenderIds?: ReadonlySet<string> | undefined;
  readonly selectedSenderSummary?: string | undefined;
  readonly onToggleSenderFilter?: ((senderId: string) => void) | undefined;
  readonly onClearSenderFilter?: (() => void) | undefined;
  readonly schedules?: GroupSchedulesBinding | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
}

const EMPTY_SENDER_FILTER_OPTIONS: readonly GroupSenderFilterOption[] = [];
const EMPTY_PENDING_DELIVERIES: readonly GroupPendingDeliveryItem[] = [];
const EMPTY_QUEUE_ITEMS: readonly GroupQueuedMessage[] = [];
const MOBILE_HEADER_QUERY = "(max-width: 720px) and (pointer: coarse)";
const noopToggleSenderFilter = (_senderId: string): void => {};
const noopClearSenderFilter = (): void => {};

function useIsMobileGroupHeader(): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(MOBILE_HEADER_QUERY).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(MOBILE_HEADER_QUERY);
    setMatches(mql.matches);
    const onChange = (event: MediaQueryListEvent): void => setMatches(event.matches);
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, []);

  return matches;
}

const ALL_MESSAGES_MENU_ID = "__all_messages__";

export function FilterFunnelIcon({
  size = 13,
  className,
}: {
  readonly size?: number;
  readonly className?: string | undefined;
}): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M2.25 3.5h11.5l-4.4 5.15v3.6l-2.7 1.25V8.65L2.25 3.5Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ClearFilterIcon(): ReactNode {
  return (
    <svg width={10} height={10} viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path d="M3 3l6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function AllMessagesIcon(): ReactNode {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.5 4.25h11M2.5 8h11M2.5 11.75h7.5"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}

function UserSenderIcon(): ReactNode {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="5.25" r="2.5" stroke="currentColor" strokeWidth="1.3" />
      <path
        d="M3.25 13.25c.6-2.3 2.4-3.5 4.75-3.5s4.15 1.2 4.75 3.5"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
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
  preview,
  room,
  sessionList,
  sessionStatuses,
  groupStore,
  harnessLabelOf = defaultHarnessLabelOf,
  workspacesSnapshot,
  peersByHostId,
  reconnectingPeerIds,
  onReconnectPeer,
  remotePeerOffline,
  onOpenAddMember,
  onRequestRemoveMember,
  loadModelCatalog,
  onHandoffMember,
  workspaceSidebarExpanded = false,
  onToggleWorkspaceSidebar,
  onOpenWorkspaceFiles,
  sharedMemoryActive = false,
  onOpenSharedMemory,
  showSummaryIslandToggle = false,
  summaryIslandOpen = false,
  onToggleSummaryIsland,
  pendingDeliveries = EMPTY_PENDING_DELIVERIES,
  queueItems = EMPTY_QUEUE_ITEMS,
  queuePaused = false,
  onResumeQueue,
  onRemoveQueueItem,
  onCancelPendingMember,
  senderFilterOptions = EMPTY_SENDER_FILTER_OPTIONS,
  selectedSenderIds = EMPTY_SENDER_FILTER,
  selectedSenderSummary = "",
  onToggleSenderFilter = noopToggleSenderFilter,
  onClearSenderFilter = noopClearSenderFilter,
  schedules,
  t,
}: GroupChatHeaderProps): ReactNode {
  const isMobileHeader = useIsMobileGroupHeader();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mobileSheet, setMobileSheet] = useState<{
    readonly open: boolean;
    readonly initialView: GroupMobileSheetView;
  }>({ open: false, initialView: "home" });
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const activeRoomIdRef = useRef(room.roomId);
  activeRoomIdRef.current = room.roomId;
  const [openMemberMenuId, setOpenMemberMenuId] = useState<string | null>(null);
  const [editingMember, setEditingMember] = useState<GroupMember | null>(null);
  const [editDisplayName, setEditDisplayName] = useState("");
  const [editNote, setEditNote] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [savingMember, setSavingMember] = useState(false);
  const [resettingMember, setResettingMember] = useState<{
    readonly roomId: string;
    readonly memberId: string;
    readonly displayName: string;
  } | null>(null);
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
  const [usageSnapshotsByMemberId, setUsageSnapshotsByMemberId] = useState<
    ReadonlyMap<string, GroupMemberUsageSnapshot>
  >(() => new Map());
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [compactingMemberIds, setCompactingMemberIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [memberCompactErrors, setMemberCompactErrors] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const usageReqSeqRef = useRef(0);
  const compactingRef = useRef<Set<string>>(new Set());
  const prevRunningSignatureRef = useRef<string>("");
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
    setFilterMenuOpen(false);
    setMobileSheet((prev) => (prev.open ? { open: false, initialView: "home" } : prev));
    setHandoffMemberSnapshot(null);
    activeHandoffOpRef.current = null;
    // Reset confirmations belong to the room that opened them; a request already in flight
    // finishes against its own room and must not repaint the header of the room now shown.
    setResettingMember(null);
    setResetError(null);
    usageReqSeqRef.current += 1;
    setUsageSnapshotsByMemberId(new Map());
    setUsageError(null);
    setUsageLoading(false);
    compactingRef.current.clear();
    setCompactingMemberIds(new Set());
    setMemberCompactErrors(new Map());
    prevRunningSignatureRef.current = "";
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

  useEffect(() => {
    if (!isMobileHeader) {
      setMobileSheet((prev) => (prev.open ? { open: false, initialView: "home" } : prev));
    }
  }, [isMobileHeader]);

  const members = visibleRoomMembers(room);
  const { runningMemberIds, memberNeedsYouCount } = useMemo(() => {
    const running = new Set<string>();
    let needsYou = 0;
    for (const member of members) {
      const runtime = deriveMemberRuntimeStatus(member, sessionList, sessionStatuses);
      if (runtime.status === "running" || runtime.status === "needs-you") {
        running.add(member.memberId);
      }
      if (runtime.status === "needs-you") {
        needsYou += 1;
      }
    }
    return { runningMemberIds: running, memberNeedsYouCount: needsYou };
  }, [members, sessionList, sessionStatuses]);

  const refreshUsage = useCallback((): void => {
    const targetRoomId = room.roomId;
    const seq = ++usageReqSeqRef.current;
    setUsageLoading(true);
    void groupsApi
      .inspectUsage({ roomId: targetRoomId })
      .then((res) => {
        if (usageReqSeqRef.current !== seq || activeRoomIdRef.current !== targetRoomId) return;
        const next = new Map<string, GroupMemberUsageSnapshot>();
        for (const entry of res.members) {
          next.set(entry.memberId, entry);
        }
        setUsageSnapshotsByMemberId(next);
        setUsageError(null);
      })
      .catch((err: unknown) => {
        if (usageReqSeqRef.current !== seq || activeRoomIdRef.current !== targetRoomId) return;
        const message = err instanceof Error ? err.message : String(err);
        setUsageError(message);
      })
      .finally(() => {
        if (usageReqSeqRef.current === seq && activeRoomIdRef.current === targetRoomId) {
          setUsageLoading(false);
        }
      });
  }, [room.roomId]);

  const memberIdentitySignature = members.map((m) => `${m.memberId}:${m.threadId}`).join("|");
  useEffect(() => {
    refreshUsage();
  }, [refreshUsage, memberIdentitySignature]);

  useEffect(() => {
    if (room.lastSeq === 0) return;
    const timer = window.setTimeout(() => {
      refreshUsage();
    }, 700);
    return () => window.clearTimeout(timer);
  }, [room.roomId, room.lastSeq, refreshUsage]);

  const runningSignature = [...runningMemberIds].sort().join(",");
  useEffect(() => {
    const prev = prevRunningSignatureRef.current;
    prevRunningSignatureRef.current = runningSignature;
    if (!prev) return;
    const prevIds = prev.split(",").filter(Boolean);
    const anySettled = prevIds.some((id) => !runningMemberIds.has(id));
    if (!anySettled) return;
    const timer = window.setTimeout(() => {
      refreshUsage();
    }, 600);
    return () => window.clearTimeout(timer);
  }, [runningSignature, runningMemberIds, refreshUsage]);

  const usageSummary = useMemo(
    () => summarizeGroupUsage(members, usageSnapshotsByMemberId),
    [members, usageSnapshotsByMemberId],
  );

  const handleCompactMember = useCallback(
    (member: GroupMember): void => {
      const targetRoomId = room.roomId;
      if (compactingRef.current.has(member.memberId)) return;
      compactingRef.current.add(member.memberId);
      setCompactingMemberIds(new Set(compactingRef.current));
      setMemberCompactErrors((prev) => {
        if (!prev.has(member.memberId)) return prev;
        const next = new Map(prev);
        next.delete(member.memberId);
        return next;
      });
      void groupsApi
        .compactMember({ roomId: targetRoomId, memberId: member.memberId })
        .then(() => {
          if (activeRoomIdRef.current !== targetRoomId) return;
          setJumpHint(translateRef.current("usage.compactStarted", { name: member.displayName }));
          refreshUsage();
        })
        .catch((err: unknown) => {
          if (activeRoomIdRef.current !== targetRoomId) return;
          const message = err instanceof Error ? err.message : String(err);
          setMemberCompactErrors((prev) => {
            const next = new Map(prev);
            next.set(member.memberId, message);
            return next;
          });
          setJumpHint(
            translateRef.current("usage.compactFailed", {
              name: member.displayName,
              message,
            }),
          );
        })
        .finally(() => {
          if (activeRoomIdRef.current !== targetRoomId) return;
          compactingRef.current.delete(member.memberId);
          setCompactingMemberIds(new Set(compactingRef.current));
        });
    },
    [room.roomId, refreshUsage],
  );
  const mixedRemoteHosts = useMemo(
    () => roomRemoteHostSummaries(room, workspacesSnapshot, peersByHostId),
    [room, workspacesSnapshot, peersByHostId],
  );
  const pendingWakeMemberIds = useMemo(
    () => new Set((room.pendingWakes ?? []).map((wake) => wake.memberId)),
    [room.pendingWakes],
  );
  const delegatedThreads = useMemo(
    () => deriveRoomDelegatedThreads(room, sessionList, sessionStatuses),
    [room, sessionList, sessionStatuses],
  );
  const workspaceName = workspaceTitleOf(room.defaultCwd) || room.defaultCwd;
  const mobileSummary = useMemo(
    () =>
      deriveMobileGroupHeaderSummary({
        room,
        memberCount: members.length,
        memberNeedsYouCount,
        delegatedThreads,
        usageSummary,
        canOpenWorkspaceSidebar,
        workspaceName,
      }),
    [
      room,
      members.length,
      memberNeedsYouCount,
      delegatedThreads,
      usageSummary,
      canOpenWorkspaceSidebar,
      workspaceName,
    ],
  );
  const closeMobileSheet = useCallback(() => {
    setMobileSheet((prev) => (prev.open ? { ...prev, open: false } : prev));
  }, []);
  const openMobileSheet = useCallback((initialView: GroupMobileSheetView = "home") => {
    setMobileSheet({ open: true, initialView });
  }, []);
  const filterMenuItems = useMemo<readonly MenuEntry[]>(() => {
    const entries: MenuEntry[] = [
      {
        id: ALL_MESSAGES_MENU_ID,
        label: t("filter.allMessages"),
        icon: <AllMessagesIcon />,
      },
      { type: "separator", id: "filter-sep-all" },
    ];
    for (const option of senderFilterOptions) {
      const badgeText = option.removed
        ? t("filter.removedBadge")
        : option.muted
          ? t("member.status.muted")
          : null;
      entries.push({
        id: option.id,
        role: "menuitemcheckbox",
        icon:
          option.kind === "user" ? (
            <UserSenderIcon />
          ) : (
            <MemberAvatar
              member={
                option.member ?? {
                  displayName: option.label,
                  harnessId: "codex",
                }
              }
              size={14}
            />
          ),
        label:
          badgeText !== null ? (
            <span className={css.filterMenuLabel}>
              <span className={css.filterMenuName}>{option.label}</span>
              <span className={css.filterMenuBadge}>{badgeText}</span>
            </span>
          ) : (
            option.label
          ),
      });
    }
    return entries;
  }, [senderFilterOptions, t]);
  const filterMenuSelectedIds = useMemo(
    () => (selectedSenderIds.size === 0 ? [ALL_MESSAGES_MENU_ID] : Array.from(selectedSenderIds)),
    [selectedSenderIds],
  );
  const handleSelectFilterMenuItem = useCallback(
    (id: string) => {
      if (id === ALL_MESSAGES_MENU_ID) {
        onClearSenderFilter();
        setFilterMenuOpen(false);
        return;
      }
      onToggleSenderFilter(id);
    },
    [onClearSenderFilter, onToggleSenderFilter],
  );
  const filterTooltipLabel =
    selectedSenderIds.size > 0
      ? t("filter.tooltipActive", {
          names: selectedSenderSummary,
          count: String(selectedSenderIds.size),
        })
      : t("filter.tooltip");

  const isUnindexedRemoteThread = (member: GroupMember): boolean => {
    const host = resolveMemberHost(member, room, workspacesSnapshot, peersByHostId);
    if (!host.isRemote || member.harnessId !== "codex" || member.lastDeliveredSeq > 0) {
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

  const canHandoffMember =
    room.remote === undefined && loadModelCatalog !== undefined && onHandoffMember !== undefined;

  const confirmResetMember = async (): Promise<void> => {
    if (!resettingMember || resettingBusy) return;
    const target = resettingMember;
    setResettingBusy(true);
    setResetError(null);
    try {
      await groupStore.resetMember({ roomId: target.roomId, memberId: target.memberId });
      if (activeRoomIdRef.current !== target.roomId) return;
      setResettingMember(null);
      setJumpHint(t("member.resetSucceeded", { name: target.displayName }));
    } catch (err: unknown) {
      if (activeRoomIdRef.current !== target.roomId) return;
      setResetError(err instanceof Error ? err.message : String(err));
    } finally {
      // The in-flight flag is operation-scoped, not room-scoped: releasing it always is safe
      // because the confirmation itself was cleared when the room changed.
      setResettingBusy(false);
    }
  };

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

  const renderMemberMenuItems = (
    member: GroupMember,
    opts: {
      readonly hasPendingWake: boolean;
      readonly isFiltered: boolean;
      readonly isLeader: boolean;
      readonly memberOffline: boolean;
      readonly memberHost: ReturnType<typeof resolveMemberHost>;
      readonly memberCompactDisabled: boolean;
      readonly memberResetDisabled: boolean;
    },
  ): ReactNode => (
    <>
      <MenuItemButton
        onSelect={() => {
          setOpenMemberMenuId(null);
          handleJumpMemberThread(member);
        }}
      >
        {t("member.openThread")}
      </MenuItemButton>
      {opts.hasPendingWake && (
        <MenuItemButton
          onSelect={() => {
            setOpenMemberMenuId(null);
            void groupStore
              .cancelWake({ roomId: room.roomId, memberId: member.memberId })
              .catch((err: unknown) => {
                const msg = err instanceof Error ? err.message : String(err);
                setJumpHint(translateRef.current("member.cancelPendingFailed", { message: msg }));
              });
          }}
        >
          {t("member.cancelPendingWake")}
        </MenuItemButton>
      )}
      {senderFilterOptions.length > 0 && (
        <MenuItemButton
          icon={<FilterFunnelIcon size={13} />}
          onSelect={() => {
            setOpenMemberMenuId(null);
            onToggleSenderFilter(member.memberId);
          }}
        >
          {opts.isFiltered ? t("filter.memberMenuUnfilter") : t("filter.memberMenuFilter")}
        </MenuItemButton>
      )}
      {leaderModeSupported && (member.status === "active" || opts.isLeader) && (
        <MenuItemButton
          onSelect={() => {
            setOpenMemberMenuId(null);
            selectLeader(opts.isLeader ? null : member.memberId);
          }}
        >
          {opts.isLeader ? t("member.clearLeader") : t("member.setLeader")}
        </MenuItemButton>
      )}
      {opts.memberOffline &&
        opts.memberHost.peerId !== undefined &&
        opts.memberHost.state !== "disabled" &&
        onReconnectPeer !== undefined && (
          <MenuItemButton
            icon={<IconRefreshOutlineRegular size={13} />}
            disabled={reconnectingPeerIds?.has(opts.memberHost.peerId) === true}
            onSelect={() => {
              setOpenMemberMenuId(null);
              const peerId = opts.memberHost.peerId;
              if (!peerId) return;
              const originRoomId = room.roomId;
              void onReconnectPeer(peerId).catch((err: unknown) => {
                if (activeRoomIdRef.current !== originRoomId) return;
                const msg = err instanceof Error ? err.message : String(err);
                setJumpHint(
                  translateRef.current("host.reconnectFailed", {
                    host: opts.memberHost.displayName,
                    message: msg,
                  }),
                );
              });
            }}
          >
            {reconnectingPeerIds?.has(opts.memberHost.peerId)
              ? t("host.reconnecting")
              : `${t("host.reconnect")} (${opts.memberHost.displayName})`}
          </MenuItemButton>
        )}
      {canHandoffMember && !opts.memberHost.isRemote && (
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
        icon={<CompactContextIcon size={13} />}
        disabled={opts.memberCompactDisabled}
        onSelect={() => {
          setOpenMemberMenuId(null);
          handleCompactMember(member);
        }}
      >
        {compactingMemberIds.has(member.memberId) ? t("usage.compacting") : t("member.compact")}
      </MenuItemButton>
      <MenuItemButton
        icon={<IconRefreshOutlineRegular size={13} />}
        disabled={opts.memberResetDisabled}
        onSelect={() => {
          setOpenMemberMenuId(null);
          setResetError(null);
          setResettingMember({
            roomId: room.roomId,
            memberId: member.memberId,
            displayName: member.displayName,
          });
        }}
      >
        {t("member.reset")}
      </MenuItemButton>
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
          onRequestRemoveMember(member);
        }}
      >
        {t("member.remove")}
      </MenuItemButton>
    </>
  );

  const mobileMemberCountText =
    mobileSummary.memberCount === 1
      ? t("mobileHeader.memberCountOne")
      : t("mobileHeader.memberCount", { count: String(mobileSummary.memberCount) });

  return (
    <header
      className={clsx(css.header, isMobileHeader && css.headerMobilePlanB)}
      data-group-header-layout={isMobileHeader ? "mobile-plan-b" : "desktop"}
      data-window-drag
    >
      {isMobileHeader ? (
        <>
          <div className={css.mobileHeaderRow1}>
            <div className={css.mobileHeaderLeft}>
              <button
                type="button"
                className={css.mobileIdentityBtn}
                aria-label={`${room.title} · ${t("mobileHeader.openControls")}`}
                aria-expanded={mobileSheet.open}
                data-group-mobile-identity=""
                onClick={() => openMobileSheet("home")}
              >
                <GroupAvatarStack members={members} avatar={room.avatar} size="sm" />
                <span className={css.mobileTitleStack}>
                  <span className={css.mobileTitleLine}>
                    <h1 className={css.mobileRoomTitle} title={room.title}>
                      {room.title}
                    </h1>
                    <ChevronDown
                      size={13}
                      strokeWidth={1.7}
                      className={css.mobileTitleChevron}
                      aria-hidden="true"
                    />
                  </span>
                  <span className={css.mobileSubtitle} data-group-mobile-subtitle="">
                    <span className={css.mobileSubBase}>{mobileMemberCountText}</span>
                    {mobileSummary.highlightSegments.map((segment, index) => {
                      const compactRunning = mobileSummary.highlightSegments.length > 1;
                      const text =
                        segment.kind === "needsYou"
                          ? t("mobileHeader.needsInput", { count: String(segment.count ?? 0) })
                          : segment.kind === "subsessionsRunning"
                            ? compactRunning
                              ? t("subsessions.badgeRunning", {
                                  count: String(segment.count ?? 0),
                                })
                              : segment.count === 1
                                ? t("mobileHeader.subsessionsRunningOne")
                                : t("mobileHeader.subsessionsRunning", {
                                    count: String(segment.count ?? 0),
                                  })
                            : segment.kind === "highContext"
                              ? t("mobileHeader.contextPct", {
                                  percent: segment.percentText ?? "",
                                })
                              : segment.kind === "relayPaused"
                                ? t("header.relayPausedBadge")
                                : (segment.workspaceName ?? "");
                      if (!text) return null;
                      return (
                        <span
                          key={`${segment.kind}-${index}`}
                          className={clsx(
                            css.mobileSubSegmentWrap,
                            segment.kind === "highContext" && css.mobileSubNoShrink,
                          )}
                        >
                          <span className={css.mobileSubSep} aria-hidden="true">
                            ·
                          </span>
                          <span
                            className={clsx(
                              css.mobileSubSegment,
                              segment.tone === "accent" && css.mobileSubAccent,
                              segment.tone === "warning" && css.mobileSubWarn,
                            )}
                          >
                            {text}
                          </span>
                        </span>
                      );
                    })}
                  </span>
                </span>
              </button>
            </div>

            <div className={css.mobileHeaderRight}>
              <GroupScheduleButton room={room} schedules={schedules} variant="session-icon" />

              {mobileSummary.rightFirstSlot === "subsessions" && (
                <GroupSubsessionsMenu
                  roomId={room.roomId}
                  summary={delegatedThreads}
                  onOpenSubsession={(threadId) =>
                    groupStore.jumpToMemberThread(room.roomId, threadId)
                  }
                  t={t}
                />
              )}

              {mobileSummary.rightFirstSlot === "workspace" && (
                <button
                  type="button"
                  className={clsx(
                    css.mobileGhostBtn,
                    workspaceSidebarExpanded && css.mobileGhostBtnActive,
                  )}
                  aria-label={t("mobileHeader.workspaceFiles")}
                  aria-pressed={workspaceSidebarExpanded}
                  data-group-workspace-btn
                  data-group-mobile-workspace-btn=""
                  onClick={onOpenWorkspaceFiles ?? onToggleWorkspaceSidebar}
                >
                  <IconPanelLeftOutlineRegular size={17} className={css.workspaceSidebarIcon} />
                </button>
              )}

              <button
                type="button"
                className={clsx(css.mobileGhostBtn, mobileSheet.open && css.mobileGhostBtnActive)}
                aria-label={t("mobileHeader.openControls")}
                aria-expanded={mobileSheet.open}
                data-group-mobile-controls-btn=""
                onClick={() => openMobileSheet("home")}
              >
                <SlidersHorizontal size={17} strokeWidth={1.7} aria-hidden="true" />
                {mobileSummary.showControlsAlertDot && (
                  <span
                    className={css.mobileControlsAlertDot}
                    data-group-mobile-alert-dot=""
                    aria-hidden="true"
                  />
                )}
              </button>
            </div>
          </div>

          <div className={css.mobileHeaderRow2}>
            <div
              className={clsx(
                css.mobileMemberStrip,
                selectedSenderIds.size > 0 && css.memberStripFiltering,
              )}
              data-group-member-filtering={selectedSenderIds.size > 0 ? "true" : undefined}
              role="list"
            >
              {members.map((member) => {
                const runtime = deriveMemberRuntimeStatus(member, sessionList, sessionStatuses);
                const accent = resolveMemberAccent(member);
                const memberHost = resolveMemberHost(
                  member,
                  room,
                  workspacesSnapshot,
                  peersByHostId,
                );
                const memberOffline = memberHost.isRemote && !memberHost.online;
                const memberResetDisabled =
                  (room.remote !== undefined && addMemberDisabled) || memberOffline;
                const hasPendingWake = pendingWakeMemberIds.has(member.memberId);
                const isLeader = effectiveLeaderMemberId === member.memberId;
                const memberSubActivity =
                  delegatedThreads.activeSubsessionsByMember[member.memberId];
                const subsessionNeedsYouCount = memberSubActivity?.needsYouCount ?? 0;
                const subsessionActiveCount = memberSubActivity?.activeCount ?? 0;
                const subsessionTone = subsessionNeedsYouCount > 0 ? "warning" : "running";
                const isFiltered = selectedSenderIds.has(member.memberId);
                const usageSnapshot = usageSnapshotsByMemberId.get(member.memberId);
                const memberContextPct = resolveMemberContextPercent(usageSnapshot?.usage);
                const memberContextTone = resolveContextTone(memberContextPct);
                const memberHighContext =
                  memberContextPct !== undefined &&
                  Math.round(memberContextPct) >= GROUP_MOBILE_CONTEXT_ALERT_PERCENT;
                const memberWarnVisual =
                  runtime.status === "needs-you" ||
                  subsessionNeedsYouCount > 0 ||
                  memberHighContext;
                const memberActiveVisual =
                  !memberWarnVisual && (runtime.status === "running" || subsessionActiveCount > 0);
                const memberCompactDisabled =
                  memberOffline ||
                  runningMemberIds.has(member.memberId) ||
                  usageSnapshot?.running === true ||
                  usageSnapshot?.compactSupported === false ||
                  compactingMemberIds.has(member.memberId);

                return (
                  <div
                    key={member.memberId}
                    role="listitem"
                    className={css.mobileMemberSlot}
                    style={{ ["--member-accent" as string]: accent } as CSSProperties}
                    data-group-member-pill={member.memberId}
                    data-group-member-host={memberHost.hostId}
                    data-group-member-offline={memberOffline ? "true" : undefined}
                    data-group-member-filtered={isFiltered ? "true" : undefined}
                  >
                    <Menu
                      open={openMemberMenuId === member.memberId}
                      onClose={() => setOpenMemberMenuId(null)}
                      align="start"
                      dense
                      portal
                      anchor={
                        <button
                          type="button"
                          className={clsx(
                            css.mobileMemberChip,
                            memberActiveVisual && css.mobileMemberChipActive,
                            memberWarnVisual && css.mobileMemberChipWarn,
                            isFiltered && css.mobileMemberChipFiltered,
                            runtime.status === "muted" && css.memberPillMuted,
                            memberOffline && css.memberPillOffline,
                          )}
                          aria-label={t("member.menu", { name: member.displayName })}
                          aria-haspopup="menu"
                          aria-expanded={openMemberMenuId === member.memberId}
                          onClick={(e) => {
                            e.stopPropagation();
                            setOpenMemberMenuId((prev) =>
                              prev === member.memberId ? null : member.memberId,
                            );
                          }}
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
                          <span className={css.mobileMemberName}>{member.displayName}</span>
                          {memberContextPct !== undefined && (
                            <span
                              className={clsx(
                                css.mobileMemberPct,
                                (memberHighContext || memberContextTone === "warn") &&
                                  css.mobileMemberPctWarn,
                                memberContextTone === "critical" && css.mobileMemberPctCritical,
                              )}
                              data-group-member-context={member.memberId}
                            >
                              {formatGroupPercent(memberContextPct)}
                            </span>
                          )}
                        </button>
                      }
                    >
                      {renderMemberMenuItems(member, {
                        hasPendingWake,
                        isFiltered,
                        isLeader,
                        memberOffline,
                        memberHost,
                        memberCompactDisabled,
                        memberResetDisabled,
                      })}
                    </Menu>
                  </div>
                );
              })}
            </div>

            {senderFilterOptions.length > 0 && (
              <div
                className={clsx(
                  css.mobileFilterGroup,
                  selectedSenderIds.size > 0 && css.mobileFilterGroupActive,
                )}
                data-filter-active={selectedSenderIds.size > 0 ? "true" : undefined}
              >
                <Menu
                  open={filterMenuOpen}
                  onClose={() => setFilterMenuOpen(false)}
                  align="end"
                  portal
                  listClassName={css.filterMenu}
                  items={filterMenuItems}
                  selectedIds={filterMenuSelectedIds}
                  onSelect={handleSelectFilterMenuItem}
                  anchor={
                    <button
                      type="button"
                      className={clsx(
                        css.mobileFilterPill,
                        selectedSenderIds.size > 0 && css.mobileFilterPillActive,
                      )}
                      aria-label={filterTooltipLabel}
                      aria-haspopup="menu"
                      aria-expanded={filterMenuOpen}
                      data-filter-active={selectedSenderIds.size > 0 ? "true" : undefined}
                      data-group-filter-btn=""
                      onClick={() => setFilterMenuOpen((prev) => !prev)}
                    >
                      <FilterFunnelIcon size={12} />
                      <span>
                        {selectedSenderIds.size > 0
                          ? t("mobileHeader.filterPillActive", {
                              count: String(selectedSenderIds.size),
                            })
                          : t("mobileHeader.filterPill")}
                      </span>
                    </button>
                  }
                />
                {selectedSenderIds.size > 0 && (
                  <>
                    <span className={css.memberFilterClearDivider} aria-hidden="true" />
                    <button
                      type="button"
                      className={css.mobileFilterClearBtn}
                      aria-label={t("filter.clearFilter")}
                      data-group-filter-clear=""
                      onClick={() => {
                        setFilterMenuOpen(false);
                        onClearSenderFilter();
                      }}
                    >
                      <ClearFilterIcon />
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          <GroupMobileControlSheet
            open={mobileSheet.open}
            initialView={mobileSheet.initialView}
            onClose={closeMobileSheet}
            room={room}
            members={members}
            workspaceName={workspaceName}
            groupStore={groupStore}
            delegatedThreads={delegatedThreads}
            usageSummary={usageSummary}
            usageSnapshotsByMemberId={usageSnapshotsByMemberId}
            usageLoading={usageLoading}
            usageError={usageError}
            compactingMemberIds={compactingMemberIds}
            memberCompactErrors={memberCompactErrors}
            runningMemberIds={runningMemberIds}
            workspacesSnapshot={workspacesSnapshot}
            peersByHostId={peersByHostId}
            harnessLabelOf={harnessLabelOf}
            onRefreshUsage={refreshUsage}
            onCompactMember={handleCompactMember}
            onJumpMemberThread={handleJumpMemberThread}
            onOpenSubsession={(threadId) => groupStore.jumpToMemberThread(room.roomId, threadId)}
            canOpenWorkspaceSidebar={canOpenWorkspaceSidebar}
            workspaceSidebarExpanded={workspaceSidebarExpanded}
            onOpenWorkspaceFiles={onOpenWorkspaceFiles}
            onToggleWorkspaceSidebar={onToggleWorkspaceSidebar}
            sharedMemorySupported={sharedMemorySupported}
            sharedMemoryActive={sharedMemoryActive}
            onOpenSharedMemory={onOpenSharedMemory}
            showSummaryIslandToggle={showSummaryIslandToggle}
            onToggleSummaryIsland={onToggleSummaryIsland}
            pendingDeliveries={pendingDeliveries}
            queueItems={queueItems}
            queuePaused={queuePaused}
            onResumeQueue={onResumeQueue}
            onRemoveQueueItem={onRemoveQueueItem}
            onCancelPendingMember={onCancelPendingMember}
            effectiveLeaderMemberId={effectiveLeaderMemberId}
            leaderModeSupported={leaderModeSupported}
            leaderError={leaderError}
            onSelectLeader={selectLeader}
            addMemberDisabled={addMemberDisabled}
            addMemberDisabledReason={addMemberDisabledReason}
            onOpenAddMember={onOpenAddMember}
            onRequestDeleteRoom={() => groupStore.openDeleteModal(room.roomId)}
            onNotify={setJumpHint}
            t={t}
          />
        </>
      ) : (
        <>
          <div className={css.headerRow1}>
            <div className={css.headerIdentity}>
              {canConfigureGroupRoomAvatar(room) ? (
                <GroupAvatarPopover
                  room={room}
                  members={members}
                  groupStore={groupStore}
                  variant="header"
                  side="bottom"
                  align="start"
                  onNotify={setJumpHint}
                  t={t}
                />
              ) : (
                <GroupAvatarStack members={room.members} avatar={room.avatar} size="md" />
              )}
              <div className={css.headerTitleBlock}>
                <h1 className={css.roomTitle} title={room.title}>
                  {room.title}
                </h1>
                {room.remote !== undefined && (
                  <span
                    className={clsx(
                      css.remoteHostPill,
                      addMemberDisabled && css.remoteHostPillOffline,
                    )}
                    data-color={resolveRemotePeerColor(room.remote.hostId, room.remote.color)}
                    title={room.remote.displayName}
                  >
                    <span className={css.remoteHostPillDot} aria-hidden="true" />
                    <span className={css.remoteHostPillName}>{room.remote.displayName}</span>
                  </span>
                )}
                {room.remote === undefined &&
                  mixedRemoteHosts.map((host) => (
                    <span
                      key={host.hostId}
                      className={clsx(
                        css.remoteHostPill,
                        !host.online && css.remoteHostPillOffline,
                      )}
                      data-color={resolveRemotePeerColor(host.hostId!, host.color)}
                      data-group-mixed-host={host.hostId}
                      title={
                        host.online
                          ? host.displayName
                          : `${host.displayName} · ${t(
                              host.state === "connecting"
                                ? "host.state.connecting"
                                : host.state === "auth-error"
                                  ? "host.state.auth-error"
                                  : host.state === "disabled"
                                    ? "host.state.disabled"
                                    : "host.state.offline",
                            )}`
                      }
                    >
                      <span className={css.remoteHostPillDot} aria-hidden="true" />
                      <span className={css.remoteHostPillName}>{host.displayName}</span>
                    </span>
                  ))}
                {canOpenWorkspaceSidebar && onOpenWorkspaceFiles !== undefined ? (
                  <Tooltip
                    label={t("header.workspace", { name: room.defaultCwd })}
                    side="bottom"
                    portal
                  >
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
                  <Tooltip label={t("header.resumeRelay")} side="bottom" portal>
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
              <GroupUsagePopover
                room={room}
                members={members}
                snapshotsByMemberId={usageSnapshotsByMemberId}
                summary={usageSummary}
                loading={usageLoading}
                error={usageError}
                compactingMemberIds={compactingMemberIds}
                memberCompactErrors={memberCompactErrors}
                runningMemberIds={runningMemberIds}
                workspacesSnapshot={workspacesSnapshot}
                peersByHostId={peersByHostId}
                harnessLabelOf={harnessLabelOf}
                onRefresh={refreshUsage}
                onCompactMember={handleCompactMember}
                onJumpMemberThread={handleJumpMemberThread}
                t={t}
              />

              <GroupSubsessionsMenu
                roomId={room.roomId}
                summary={delegatedThreads}
                onOpenSubsession={(threadId) =>
                  groupStore.jumpToMemberThread(room.roomId, threadId)
                }
                t={t}
              />

              {sharedMemorySupported && onOpenSharedMemory !== undefined && (
                <Tooltip
                  label={t("header.memoryTooltip", { version: String(room.memoryVersion) })}
                  side="bottom"
                  portal
                >
                  <button
                    type="button"
                    className={clsx(
                      css.headerActionBtn,
                      sharedMemoryActive && css.headerMemoryOpenBtn,
                    )}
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
              <GroupScheduleButton room={room} schedules={schedules} variant="group-header" />

              <GroupSettingsPopover
                open={settingsOpen}
                room={room}
                members={members}
                effectiveLeaderMemberId={effectiveLeaderMemberId}
                leaderModeSupported={leaderModeSupported}
                leaderError={leaderError}
                onSelectLeader={selectLeader}
                groupStore={groupStore}
                addMemberDisabled={addMemberDisabled}
                addMemberDisabledReason={addMemberDisabledReason}
                onOpenAddMember={onOpenAddMember}
                onRequestDeleteRoom={() => groupStore.openDeleteModal(room.roomId)}
                onNotify={setJumpHint}
                onClose={() => setSettingsOpen(false)}
                t={t}
                anchor={
                  <Tooltip label={t("header.settings")} side="bottom" align="end" portal>
                    <button
                      type="button"
                      className={clsx(css.headerActionBtn, settingsOpen && css.headerMemoryOpenBtn)}
                      aria-label={t("header.settings")}
                      aria-expanded={settingsOpen}
                      data-group-header-settings=""
                      onClick={() => setSettingsOpen((prev) => !prev)}
                    >
                      <IconSettingsOutlineRegular size={14} />
                      <span className={css.actionBtnLabel}>{t("header.settingsShort")}</span>
                    </button>
                  </Tooltip>
                }
              />

              {((showSummaryIslandToggle && onToggleSummaryIsland !== undefined) ||
                canOpenWorkspaceSidebar) && (
                <span className={css.headerActionsDivider} aria-hidden="true" />
              )}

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
                  portal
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

          {/* Row 2: Pinned leading sender filter + scrollable member status pills */}
          <div className={css.headerRow2}>
            {senderFilterOptions.length > 0 && (
              <>
                <div
                  className={clsx(
                    css.memberFilterGroup,
                    selectedSenderIds.size > 0 && css.memberFilterGroupActive,
                  )}
                  data-filter-active={selectedSenderIds.size > 0 ? "true" : undefined}
                >
                  <Menu
                    open={filterMenuOpen}
                    onClose={() => setFilterMenuOpen(false)}
                    align="start"
                    portal
                    listClassName={css.filterMenu}
                    items={filterMenuItems}
                    selectedIds={filterMenuSelectedIds}
                    onSelect={handleSelectFilterMenuItem}
                    anchor={
                      <Tooltip label={filterTooltipLabel} side="bottom" align="start" portal>
                        <button
                          type="button"
                          className={clsx(
                            css.memberFilterBtn,
                            selectedSenderIds.size > 0 && css.memberFilterBtnActive,
                          )}
                          aria-label={filterTooltipLabel}
                          title={filterTooltipLabel}
                          aria-haspopup="menu"
                          aria-expanded={filterMenuOpen}
                          data-filter-active={selectedSenderIds.size > 0 ? "true" : undefined}
                          data-group-filter-btn=""
                          onClick={() => setFilterMenuOpen((prev) => !prev)}
                        >
                          <FilterFunnelIcon size={12} />
                          {selectedSenderIds.size > 0 && (
                            <span className={css.filterCountText} data-group-filter-count="">
                              {selectedSenderIds.size}
                            </span>
                          )}
                        </button>
                      </Tooltip>
                    }
                  />
                  {selectedSenderIds.size > 0 && (
                    <>
                      <span className={css.memberFilterClearDivider} aria-hidden="true" />
                      <Tooltip label={t("filter.clearFilter")} side="bottom" portal>
                        <button
                          type="button"
                          className={css.memberFilterClearBtn}
                          aria-label={t("filter.clearFilter")}
                          title={t("filter.clearFilter")}
                          data-group-filter-clear=""
                          onClick={() => {
                            setFilterMenuOpen(false);
                            onClearSenderFilter();
                          }}
                        >
                          <ClearFilterIcon />
                        </button>
                      </Tooltip>
                    </>
                  )}
                </div>
                <span className={css.memberStripDivider} aria-hidden="true" />
              </>
            )}

            <div
              className={clsx(
                css.memberStrip,
                selectedSenderIds.size > 0 && css.memberStripFiltering,
              )}
              data-group-member-filtering={selectedSenderIds.size > 0 ? "true" : undefined}
              role="list"
            >
              {members.map((member) => {
                const runtime = deriveMemberRuntimeStatus(member, sessionList, sessionStatuses);
                const accent = resolveMemberAccent(member);
                const memberHost = resolveMemberHost(
                  member,
                  room,
                  workspacesSnapshot,
                  peersByHostId,
                );
                const showMemberHostBadge = room.remote === undefined && memberHost.isRemote;
                const memberOffline = memberHost.isRemote && !memberHost.online;
                const memberResetDisabled =
                  (room.remote !== undefined && addMemberDisabled) || memberOffline;
                const statusClass = {
                  running: css.statusRunning,
                  "needs-you": css.statusNeedsYou,
                  idle: css.statusIdle,
                  muted: css.statusMuted,
                }[runtime.status];
                const statusLabel = memberOffline
                  ? t(
                      memberHost.state === "connecting"
                        ? "host.state.connecting"
                        : memberHost.state === "auth-error"
                          ? "host.state.auth-error"
                          : memberHost.state === "disabled"
                            ? "host.state.disabled"
                            : "host.state.offline",
                    )
                  : t(`member.status.${runtime.status}`);
                const hasPendingWake = pendingWakeMemberIds.has(member.memberId);
                const pendingWakeTooltipSuffix = hasPendingWake
                  ? ` · ${t("member.pendingWakeTooltip")}`
                  : "";
                const offlineTooltipSuffix = memberOffline
                  ? ` · ${t("host.memberOfflineTooltip", {
                      host: memberHost.displayName,
                      name: member.displayName,
                    })}`
                  : showMemberHostBadge
                    ? ` · ${memberHost.displayName}`
                    : "";
                const pendingRemote = isUnindexedRemoteThread(member);
                const expanded = preview?.memberId === member.memberId;
                const canPreview = preview && !pendingRemote && !memberOffline;
                const canTogglePreview = Boolean(preview && (expanded || canPreview));
                const memberAction = expanded
                  ? "member.previewCollapse"
                  : pendingRemote
                    ? "member.jumpPendingTooltip"
                    : canPreview
                      ? "member.previewTitle"
                      : "member.jumpTooltip";
                const isLeader = effectiveLeaderMemberId === member.memberId;
                const memberSubActivity =
                  delegatedThreads.activeSubsessionsByMember[member.memberId];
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
                const isFiltered = selectedSenderIds.has(member.memberId);
                const usageSnapshot = usageSnapshotsByMemberId.get(member.memberId);
                const memberContextPct = resolveMemberContextPercent(usageSnapshot?.usage);
                const memberContextTone = resolveContextTone(memberContextPct);
                const memberCostTooltipSuffix =
                  usageSnapshot?.usage?.totalCostUsd !== undefined
                    ? ` · ${formatGroupUsd(
                        usageSnapshot.usage.totalCostUsd,
                        Boolean(usageSnapshot.usage.unpricedModels?.length),
                      )}`
                    : "";
                const memberContextTooltipSuffix =
                  memberContextPct !== undefined
                    ? ` · ${t("usage.contextShort")} ${formatGroupPercent(memberContextPct)}`
                    : "";
                const memberCompactDisabled =
                  memberOffline ||
                  runningMemberIds.has(member.memberId) ||
                  usageSnapshot?.running === true ||
                  usageSnapshot?.compactSupported === false ||
                  compactingMemberIds.has(member.memberId);

                return (
                  <div
                    key={member.memberId}
                    role="listitem"
                    style={{ ["--member-accent" as string]: accent } as CSSProperties}
                    className={clsx(
                      css.memberPill,
                      runtime.status === "muted" && css.memberPillMuted,
                      runtime.status === "needs-you" && css.memberPillNeedsYou,
                      memberOffline && css.memberPillOffline,
                      isFiltered && css.memberPillFiltered,
                    )}
                    data-group-member-pill={member.memberId}
                    data-group-member-host={memberHost.hostId}
                    data-group-member-offline={memberOffline ? "true" : undefined}
                    data-group-member-filtered={isFiltered ? "true" : undefined}
                  >
                    <Tooltip
                      label={`${t(memberAction, {
                        name: member.displayName,
                      })} · ${statusLabel}${memberContextTooltipSuffix}${memberCostTooltipSuffix}${offlineTooltipSuffix}${pendingWakeTooltipSuffix}${subsessionTooltipSuffix}`}
                      side="bottom"
                      portal
                    >
                      <button
                        type="button"
                        className={css.memberPillJump}
                        aria-expanded={canTogglePreview ? expanded : undefined}
                        aria-controls={expanded ? preview?.panelId : undefined}
                        onClick={() =>
                          canTogglePreview && preview
                            ? preview.toggle(member)
                            : handleJumpMemberThread(member)
                        }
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
                        {showMemberHostBadge && memberHost.hostId !== undefined && (
                          <span
                            className={clsx(
                              css.remoteHostPill,
                              css.memberHostTag,
                              memberOffline && css.remoteHostPillOffline,
                            )}
                            data-color={resolveRemotePeerColor(memberHost.hostId, memberHost.color)}
                            title={memberHost.displayName}
                          >
                            <span className={css.remoteHostPillDot} aria-hidden="true" />
                            <span className={css.remoteHostPillName}>{memberHost.displayName}</span>
                          </span>
                        )}
                        {isLeader && (
                          <span
                            className={css.leaderBadge}
                            data-group-leader-badge={member.memberId}
                          >
                            {t("member.leaderBadge")}
                          </span>
                        )}
                        {hasPendingWake && (
                          <span
                            className={css.memberPendingBadge}
                            data-group-member-pending={member.memberId}
                          >
                            {t("member.pendingWakeBadge")}
                          </span>
                        )}
                        {memberContextPct !== undefined && (
                          <span
                            className={clsx(
                              css.memberContextPct,
                              memberContextTone === "warn" && css.memberContextPctWarn,
                              memberContextTone === "critical" && css.memberContextPctCritical,
                            )}
                            data-group-member-context={member.memberId}
                          >
                            {formatGroupPercent(memberContextPct)}
                          </span>
                        )}
                        {!memberOffline && runtime.status !== "idle" && (
                          <span
                            className={clsx(css.statusDot, statusClass)}
                            aria-label={statusLabel}
                          />
                        )}
                      </button>
                    </Tooltip>

                    <span className={css.memberPillDivider} aria-hidden="true" />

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
                      {renderMemberMenuItems(member, {
                        hasPendingWake,
                        isFiltered,
                        isLeader,
                        memberOffline,
                        memberHost,
                        memberCompactDisabled,
                        memberResetDisabled,
                      })}
                    </Menu>
                  </div>
                );
              })}

              <Tooltip label={t("header.manageMembers")} side="bottom" portal>
                <span className={css.memberAddTooltipWrap}>
                  <button
                    type="button"
                    className={css.memberAddBtn}
                    aria-label={t("header.manageMembers")}
                    data-group-header-add-member=""
                    onClick={onOpenAddMember}
                  >
                    <IconPlusOutlineRegular size={13} />
                  </button>
                </span>
              </Tooltip>
            </div>
          </div>
        </>
      )}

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

      {/* Reset Member Session Confirmation Modal */}
      <Modal
        open={resettingMember !== null}
        onClose={() => {
          if (!resettingBusy) {
            setResetError(null);
            setResettingMember(null);
          }
        }}
        title={resettingMember ? t("member.resetTitle", { name: resettingMember.displayName }) : ""}
        description={
          resettingMember ? t("member.resetDesc", { name: resettingMember.displayName }) : undefined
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
              onClick={() => void confirmResetMember()}
            >
              {resettingBusy ? t("member.resetting") : t("member.resetConfirm")}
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
