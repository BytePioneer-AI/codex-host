/** Main-column Multi-Harness Group Chat panel (`GROUP_CHAT_PANEL_ID = "codexhost-group-chat"`). */
import {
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
  resolveGroupMemoryMaxBytes,
  stripGroupMentionLinks,
} from "@codexhost/shared-contracts/group-chat";
import type {
  AgentRole,
  GroupCreateMemberInput,
  GroupMember,
  GroupMessage,
  GroupRoom,
  GroupSteerTarget,
  GroupsPostMessageParams,
  GroupsUpdateParams,
} from "@codexhost/shared-contracts";
import type { ModelCatalog } from "@deepseek-ai/dsh-api-remotes/client";
import type {
  ISessions,
  SessionId,
  SessionListState,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { MainPanelId, PanelInfo } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { HostObservable, PropsLocale, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, IconWarningOutlineRegular, StateDot } from "@deepseek-ai/dsh-client-ui-primitives";
import type { RolesPageCatalogState, RolesPageStoreState } from "../roles/RolesPage.tsx";
import type { GitSummaryStoreLike } from "../git/git-store-loader.ts";
import { FloatingSummaryIsland } from "../summary-island/FloatingSummaryIsland.tsx";
import { SummaryIslandUiCardPreviewModal } from "../summary-island/SummaryIslandUiCardPreviewModal.tsx";
import {
  createSummaryIslandLabels,
  useGroupSummaryUiCards,
} from "../summary-island/ui-cards-section.ts";
import {
  buildSummaryIslandSections,
  computeSummaryIslandLayout,
  deriveGitChangesSummary,
  parseSummaryIslandChatWidthPx,
  resolveSummaryIslandState,
  summaryIslandPreferenceStore,
  type SummaryIslandLayout,
} from "../summary-island/model.ts";
import { useGitSummaryStatus } from "../summary-island/useGitSummaryStatus.ts";
import type { VoiceInputLike } from "../voice-status-store.ts";
import {
  canAccessGroupSharedMemory,
  canConfigureGroupSharedMemoryMaxBytes,
  canToggleMemberSidebarVisibility,
  deriveMemberRuntimeStatus,
  deriveRoomDelegatedThreads,
  deriveRoomNeedsYou,
  isGroupThreadTargetOffline,
  isMemberHostOffline,
  isRemoteGroupPeerOffline,
  isUnindexedRemoteGroupThread,
  visibleRoomMembers,
} from "./derive.ts";
import { resolveGroupWorkspaceSessionId } from "./open-file.ts";
import {
  GroupMemberPreview,
  type MemberPreviewControl,
  type PreviewSlot,
} from "./GroupMemberPreview.tsx";
import { GroupReplyWarning } from "./GroupReplyWarning.tsx";
import { GroupChatHeader } from "./GroupChatHeader.tsx";
import { createMemberOrder } from "./group-members.ts";
import { GroupInteractionTray } from "./GroupInteractionTray.tsx";
import { GroupMemberActionModals } from "./GroupMemberActionModals.tsx";
import { GroupMemoryModal } from "./GroupMemoryModal.tsx";
import type {
  GroupMemberHandoffSubmitInput,
  GroupMemberHandoffSubmitResult,
} from "./GroupMemberHandoffModal.tsx";
import type { GroupDraftAnnotation } from "./composer-drafts.ts";
import {
  GroupComposer,
  type GroupComposerReplyFocusRequest,
  type GroupComposerSendPayload,
} from "./GroupComposer.tsx";
import { GroupEditorModal } from "./GroupEditorModal.tsx";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import { GroupQueueDock, type GroupQueueSteerSource } from "./GroupQueueDock.tsx";
import { GroupRelayLimitCard, useGroupRelayLimitPopup } from "./GroupRelayLimitCard.tsx";
import {
  GroupTimeline,
  type GroupOpenFileHandler,
  type GroupRevealAnnotationRequest,
  type GroupExternalLinks,
} from "./GroupTimeline.tsx";
import {
  GroupLiveObserver,
  inspectSessionLatestTurn,
  sameLiveTargetList,
  type GroupLiveObserverTarget,
  type GroupLiveStopToken,
} from "./live-observer.ts";
import {
  buildEditedQueuedMessage,
  deriveGroupPendingDeliveries,
  EMPTY_GROUP_ROOM_QUEUE,
  evaluateGroupMessageWaitState,
} from "./message-queue.ts";
import { applyInitialGroupPageWidths, GroupWidthControls } from "./GroupWidthControls.tsx";
import { getRoomMemberConfigCache } from "./member-config-cache.ts";
import {
  buildGroupSenderFilterOptions,
  clearSenderFilter,
  EMPTY_SENDER_FILTER,
  formatSelectedSenderLabels,
  toggleSenderFilter,
  type GroupSenderFilterOption,
} from "./sender-filter.ts";
import { ensureGroupChatRuntime } from "./chat-runtime.ts";
import { effectiveActiveRoomId, type GroupStore } from "./store.ts";
import { createSessionCatalogLookup } from "../chat-links.ts";
import { useRemotePeers } from "./use-remote-peers.ts";
import { groupThreadTarget } from "./subsessions.ts";
import css from "./GroupChatPage.module.css";

export interface GroupStopMemberTurnInput {
  readonly roomId: string;
  readonly memberId: string;
  readonly threadId: string;
  readonly expectedTurnId?: string | undefined;
}

export interface GroupChatPageFace {
  readonly groupStore: GroupStore;
  readonly sessions?: ISessions | undefined;
  /** Lightweight per-member Turn interruption for hosts without `ISessions` (e.g. Codex Desktop). */
  readonly stopMemberTurn?: ((input: GroupStopMemberTurnInput) => Promise<boolean>) | undefined;
  readonly panelInfo?: HostObservable<PanelInfo> | undefined;
  readonly groupPanelId?: MainPanelId | undefined;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly sessionStatus: HostObservable<SessionStatusSnapshot>;
  readonly workspacesList: HostObservable<WorkspaceSnapshot>;
  readonly rolesStore: HostObservable<RolesPageStoreState>;
  readonly loadRoles: () => Promise<readonly AgentRole[]>;
  readonly harnessCatalog: HostObservable<RolesPageCatalogState>;
  readonly searchSessions?:
    | ((
        query: string,
        signal: AbortSignal,
        hostId?: string,
      ) => Promise<readonly { readonly sessionId: SessionId; readonly snippet: string }[]>)
    | undefined;
  readonly loadSessionSummary?: ((sessionId: SessionId) => Promise<void>) | undefined;
  readonly loadMoreSessions?: (() => Promise<void>) | undefined;
  readonly loadModelCatalog?: (() => Promise<ModelCatalog>) | undefined;
  readonly handoffMember?:
    ((input: GroupMemberHandoffSubmitInput) => Promise<GroupMemberHandoffSubmitResult>) | undefined;
  readonly supportsMemberSidebarVisibility?: boolean | undefined;
  readonly openFile?: GroupOpenFileHandler | undefined;
  readonly workspaceSidebarExpanded?: HostObservable<boolean> | undefined;
  readonly openWorkspaceSidebar?: ((mode?: "toggle" | "files") => Promise<void> | void) | undefined;
  readonly openWorkspaceGit?: (() => Promise<void> | void) | undefined;
  readonly gitStore?: GitSummaryStoreLike | undefined;
  readonly sharedMemoryActive?: HostObservable<boolean> | undefined;
  readonly openSharedMemory?: ((roomId: string) => Promise<boolean> | boolean) | undefined;
  readonly externalLinks?: GroupExternalLinks | undefined;
  readonly hideLocalFileActions?: boolean | undefined;
  readonly voice?: VoiceInputLike | undefined;
  readonly voiceT?: TranslateNS<"codexhostImport"> | undefined;
}

export type GroupChatPageProps = GroupChatPageFace &
  PropsLocale<"codexhostGroups"> &
  Partial<PreviewSlot>;

const noopUnsubscribe = (): void => {};
const STOP_PENDING_TIMEOUT_MS = 8_000;
const EMPTY_MESSAGES: readonly GroupMessage[] = [];
function sameStringMap(
  prev: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, string>,
): boolean {
  if (prev.size !== next.size) return false;
  for (const [key, value] of next) {
    if (prev.get(key) !== value) return false;
  }
  return true;
}

export function GroupChatPage({
  SessionProvider,
  renderSlot,
  groupStore,
  sessions,
  stopMemberTurn,
  panelInfo,
  groupPanelId,
  sessionsList,
  sessionStatus,
  workspacesList,
  rolesStore,
  loadRoles,
  harnessCatalog,
  searchSessions,
  loadSessionSummary,
  loadMoreSessions,
  loadModelCatalog,
  handoffMember,
  supportsMemberSidebarVisibility = false,
  openFile,
  workspaceSidebarExpanded,
  openWorkspaceSidebar,
  openWorkspaceGit,
  gitStore,
  sharedMemoryActive,
  openSharedMemory,
  externalLinks,
  hideLocalFileActions,
  voice,
  voiceT,
  t,
}: GroupChatPageProps): ReactNode {
  ensureGroupChatRuntime(groupStore);
  const subscribeGroupStore = useCallback(
    (fn: () => void) => groupStore.store.subscribe(fn),
    [groupStore],
  );
  const getGroupStoreSnapshot = useCallback(() => groupStore.store.getSnapshot(), [groupStore]);
  const subscribeSessionsList = useCallback(
    (fn: () => void) => sessionsList.subscribe(fn),
    [sessionsList],
  );
  const getSessionsListSnapshot = useCallback(() => sessionsList.getSnapshot(), [sessionsList]);
  const subscribeSessionStatus = useCallback(
    (fn: () => void) => sessionStatus.subscribe(fn),
    [sessionStatus],
  );
  const getSessionStatusSnapshot = useCallback(() => sessionStatus.getSnapshot(), [sessionStatus]);
  const subscribeCatalog = useCallback(
    (fn: () => void) => harnessCatalog.subscribe(fn),
    [harnessCatalog],
  );
  const getCatalogSnapshot = useCallback(() => harnessCatalog.getSnapshot(), [harnessCatalog]);
  const subscribeWorkspaces = useCallback(
    (fn: () => void) => workspacesList.subscribe(fn),
    [workspacesList],
  );
  const getWorkspacesSnapshot = useCallback(() => workspacesList.getSnapshot(), [workspacesList]);
  const subscribePanelInfo = useCallback(
    (fn: () => void) => (panelInfo ? panelInfo.subscribe(fn) : noopUnsubscribe),
    [panelInfo],
  );
  const getCurrentPanelId = useCallback(
    () => (panelInfo ? panelInfo.getSnapshot().activePanelId : null),
    [panelInfo],
  );
  const subscribeWorkspaceExpanded = useCallback(
    (fn: () => void) =>
      workspaceSidebarExpanded ? workspaceSidebarExpanded.subscribe(fn) : noopUnsubscribe,
    [workspaceSidebarExpanded],
  );
  const getWorkspaceExpanded = useCallback(
    () => (workspaceSidebarExpanded ? workspaceSidebarExpanded.getSnapshot() : false),
    [workspaceSidebarExpanded],
  );
  const subscribeSharedMemoryActive = useCallback(
    (fn: () => void) => (sharedMemoryActive ? sharedMemoryActive.subscribe(fn) : noopUnsubscribe),
    [sharedMemoryActive],
  );
  const getSharedMemoryActive = useCallback(
    () => (sharedMemoryActive ? sharedMemoryActive.getSnapshot() : false),
    [sharedMemoryActive],
  );

  const state = useSyncExternalStore(
    subscribeGroupStore,
    getGroupStoreSnapshot,
    getGroupStoreSnapshot,
  );
  const sessionList = useSyncExternalStore(
    subscribeSessionsList,
    getSessionsListSnapshot,
    getSessionsListSnapshot,
  );
  const sessionStatuses = useSyncExternalStore(
    subscribeSessionStatus,
    getSessionStatusSnapshot,
    getSessionStatusSnapshot,
  );
  const catalogState = useSyncExternalStore(
    subscribeCatalog,
    getCatalogSnapshot,
    getCatalogSnapshot,
  );
  const workspacesSnapshot = useSyncExternalStore(
    subscribeWorkspaces,
    getWorkspacesSnapshot,
    getWorkspacesSnapshot,
  );
  const currentPanelId = useSyncExternalStore(
    subscribePanelInfo,
    getCurrentPanelId,
    getCurrentPanelId,
  );
  const isWorkspaceSidebarExpanded = useSyncExternalStore(
    subscribeWorkspaceExpanded,
    getWorkspaceExpanded,
    getWorkspaceExpanded,
  );
  const isSharedMemorySidebarActive = useSyncExternalStore(
    subscribeSharedMemoryActive,
    getSharedMemoryActive,
    getSharedMemoryActive,
  );
  const isPanelActive =
    panelInfo === undefined || groupPanelId === undefined || currentPanelId === groupPanelId;

  const liveObserver = useMemo(() => new GroupLiveObserver(sessions), [sessions]);
  useEffect(() => () => liveObserver.dispose(), [liveObserver]);
  const liveMeta = useSyncExternalStore(
    liveObserver.subscribeMeta,
    liveObserver.getMetaSnapshot,
    liveObserver.getMetaSnapshot,
  );

  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [removingMember, setRemovingMember] = useState<GroupMember | null>(null);
  const [resetAllRoomId, setResetAllRoomId] = useState<string | null>(null);
  const [fallbackMemoryOpen, setFallbackMemoryOpen] = useState(false);
  const [replyFocusRequest, setReplyFocusRequest] = useState<GroupComposerReplyFocusRequest | null>(
    null,
  );
  const replyFocusSeqRef = useRef(0);
  const [revealAnnotationRequest, setRevealAnnotationRequest] =
    useState<GroupRevealAnnotationRequest | null>(null);
  const revealAnnotationSeqRef = useRef(0);
  const [followingTail, setFollowingTail] = useState(true);
  const [senderFilter, setSenderFilter] = useState<{
    readonly roomId: string | null;
    readonly ids: ReadonlySet<string>;
  }>(() => ({ roomId: null, ids: EMPTY_SENDER_FILTER }));
  const [stoppingMemberIds, setStoppingMemberIds] = useState<ReadonlySet<string>>(() => new Set());
  const [stoppingRoomId, setStoppingRoomId] = useState<string | null>(null);
  const stopRoomAttemptSeqRef = useRef(0);
  const stoppingTimersRef = useRef<Map<string, number>>(new Map());
  const stoppingThreadsRef = useRef<Map<string, string>>(new Map());
  const stoppingRequestSeqRef = useRef<Map<string, number>>(new Map());
  const mountedRoomIdRef = useRef<string | null>(null);
  const [pageMainEl, setPageMainEl] = useState<HTMLDivElement | null>(null);
  const pageMainRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [islandLayout, setIslandLayout] = useState<SummaryIslandLayout>({
    visible: false,
    mode: "overlay",
    width: 0,
    right: 14,
    shiftReserve: 0,
    compact: false,
  });
  const [summaryIslandOverlayOpen, setSummaryIslandOverlayOpen] = useState(false);
  const [memoryPreviewByRoom, setMemoryPreviewByRoom] = useState<
    Readonly<Record<string, { readonly version: number; readonly content: string }>>
  >({});
  const memoryPreviewRef = useRef(memoryPreviewByRoom);
  memoryPreviewRef.current = memoryPreviewByRoom;
  const summaryIslandOpen = useSyncExternalStore(
    summaryIslandPreferenceStore.subscribe,
    summaryIslandPreferenceStore.getSnapshot,
    summaryIslandPreferenceStore.getSnapshot,
  );
  const handlePageMainRef = useCallback((el: HTMLDivElement | null): void => {
    pageMainRef.current = el;
    applyInitialGroupPageWidths(el);
    setPageMainEl(el);
  }, []);

  const activeRoomId = effectiveActiveRoomId(state);
  const memberOrder = useMemo(() => createMemberOrder(activeRoomId), [activeRoomId]);
  const prevLoadedRoomIdRef = useRef<string | null>(activeRoomId);
  mountedRoomIdRef.current = activeRoomId;
  const room =
    activeRoomId === null ? undefined : state.rooms.find((item) => item.roomId === activeRoomId);
  const previewId = useId();
  const [preview, setPreview] = useState<{
    roomId: string;
    memberId: string;
    threadId: string;
  } | null>(null);
  const previewMember =
    isPanelActive && preview && preview.roomId === activeRoomId
      ? room?.members.find(
          (m) =>
            m.status !== "removed" &&
            m.memberId === preview.memberId &&
            m.threadId === preview.threadId,
        )
      : undefined;
  const previewTarget = previewMember && groupThreadTarget(room, previewMember.threadId);
  // A reset or handoff must never put the previous member's history under a new binding.
  useEffect(() => {
    if (preview && !previewMember) setPreview(null);
  }, [preview, previewMember]);
  const togglePreview = useCallback(
    (member: GroupMember) => {
      if (!activeRoomId) return;
      setPreview((prev) =>
        prev?.roomId === activeRoomId &&
        prev.memberId === member.memberId &&
        prev.threadId === member.threadId
          ? null
          : {
              roomId: activeRoomId,
              memberId: member.memberId,
              threadId: member.threadId,
            },
      );
    },
    [activeRoomId],
  );
  const previewControl = useMemo<MemberPreviewControl | undefined>(
    () =>
      sessions && renderSlot && SessionProvider
        ? { panelId: previewId, memberId: previewMember?.memberId, toggle: togglePreview }
        : undefined,
    [sessions, renderSlot, SessionProvider, previewId, previewMember?.memberId, togglePreview],
  );
  const roomRef = useRef<GroupRoom | undefined>(room);
  roomRef.current = room;
  const sessionListRef = useRef(sessionList);
  sessionListRef.current = sessionList;
  const sessionStatusesRef = useRef(sessionStatuses);
  sessionStatusesRef.current = sessionStatuses;
  const [cancellingWakeKeys, setCancellingWakeKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const subscribeRoomQueue = useCallback(
    (fn: () => void) =>
      activeRoomId === null ? noopUnsubscribe : groupStore.messageQueue.subscribe(activeRoomId, fn),
    [groupStore, activeRoomId],
  );
  const getRoomQueueSnapshot = useCallback(
    () =>
      activeRoomId === null
        ? EMPTY_GROUP_ROOM_QUEUE
        : groupStore.messageQueue.getSnapshot(activeRoomId),
    [groupStore, activeRoomId],
  );
  const queueSnapshot = useSyncExternalStore(
    subscribeRoomQueue,
    getRoomQueueSnapshot,
    getRoomQueueSnapshot,
  );
  const stoppingMemberIdsRef = useRef(stoppingMemberIds);
  stoppingMemberIdsRef.current = stoppingMemberIds;
  const translateRef = useRef(t);
  translateRef.current = t;
  const cachedMessages = room === undefined ? undefined : state.messagesByRoom[room.roomId];
  const messages = cachedMessages ?? EMPTY_MESSAGES;
  const relayLimit = useGroupRelayLimitPopup(room, messages);
  const selectedSenderIds =
    senderFilter.roomId === activeRoomId ? senderFilter.ids : EMPTY_SENDER_FILTER;
  const youLabel = t("timeline.you");
  const nameSeparator = t("timeline.nameSeparator");
  const senderFilterOptions = useMemo<readonly GroupSenderFilterOption[]>(
    () =>
      room === undefined
        ? []
        : buildGroupSenderFilterOptions({
            room,
            messages,
            youLabel,
            selectedIds: selectedSenderIds,
          }),
    [room, messages, youLabel, selectedSenderIds],
  );
  const selectedSenderSummary = useMemo(
    () =>
      room === undefined || selectedSenderIds.size === 0
        ? ""
        : formatSelectedSenderLabels(
            senderFilterOptions,
            selectedSenderIds,
            nameSeparator,
            room.members,
          ),
    [room, senderFilterOptions, selectedSenderIds, nameSeparator],
  );

  const prevLiveTargetsRef = useRef<readonly GroupLiveObserverTarget[]>([]);
  const liveTargets = useMemo<readonly GroupLiveObserverTarget[]>(() => {
    const result: GroupLiveObserverTarget[] = [];
    if (room !== undefined) {
      for (const member of visibleRoomMembers(room)) {
        const runtime = deriveMemberRuntimeStatus(member, sessionList, sessionStatuses);
        if (runtime.status === "running" || runtime.status === "needs-you") {
          result.push({
            member,
            status: runtime.status,
            ...(runtime.pendingKind !== undefined ? { pendingKind: runtime.pendingKind } : {}),
          });
        }
      }
    }
    if (sameLiveTargetList(prevLiveTargetsRef.current, result)) {
      return prevLiveTargetsRef.current;
    }
    prevLiveTargetsRef.current = result;
    return result;
  }, [room, sessionList, sessionStatuses]);
  const latestLiveTargetsRef = useRef<readonly GroupLiveObserverTarget[]>(liveTargets);
  latestLiveTargetsRef.current = liveTargets;

  const runningMemberIds = useMemo(() => {
    const ids = new Set<string>();
    for (const target of liveTargets) {
      if (target.status === "running") ids.add(target.member.memberId);
    }
    for (const target of room?.steerTargets ?? []) {
      ids.add(target.memberId);
    }
    return ids;
  }, [liveTargets, room?.steerTargets]);

  const prevMemberCwdMapRef = useRef<ReadonlyMap<string, string>>(new Map());
  const memberCwdMap = useMemo<ReadonlyMap<string, string>>(() => {
    const next = new Map<string, string>();
    if (room !== undefined) {
      for (const member of room.members) {
        const cwd = sessionList.byId[member.threadId as SessionId]?.cwd;
        if (cwd !== undefined) next.set(member.threadId, cwd);
      }
      for (const msg of messages) {
        const tid = msg.senderThreadId;
        if (tid === undefined || next.has(tid)) continue;
        const cwd = sessionList.byId[tid as SessionId]?.cwd;
        if (cwd !== undefined) next.set(tid, cwd);
      }
    }
    if (sameStringMap(prevMemberCwdMapRef.current, next)) {
      return prevMemberCwdMapRef.current;
    }
    prevMemberCwdMapRef.current = next;
    return next;
  }, [room, messages, sessionList]);
  const cwdOfThread = useCallback(
    (threadId: string): string | undefined => memberCwdMap.get(threadId),
    [memberCwdMap],
  );

  const harnessLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    const value = catalogState.value;
    if (value !== null && value !== undefined) {
      for (const n of value.notInstalled ?? []) map.set(n.id, n.name);
      for (const f of value.failures ?? []) map.set(f.id, f.name);
      for (const g of value.groups) map.set(g.id, g.name);
    }
    return map;
  }, [catalogState.value]);
  const harnessLabelOf = useCallback(
    (harnessId: string): string => harnessLabelMap.get(harnessId) ?? harnessId,
    [harnessLabelMap],
  );

  useEffect(() => {
    liveObserver.sync({
      active: isPanelActive && room !== undefined,
      roomId: room?.roomId ?? null,
      targets: liveTargets,
      messages,
    });
  }, [liveObserver, isPanelActive, room, liveTargets, messages]);

  useEffect(() => {
    void groupStore.loadRooms().catch(() => undefined);
  }, [groupStore]);

  const clearStoppingTimer = useCallback((memberId: string): void => {
    const timer = stoppingTimersRef.current.get(memberId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      stoppingTimersRef.current.delete(memberId);
    }
  }, []);

  const clearAllStoppingTimers = useCallback((): void => {
    for (const timer of stoppingTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    stoppingTimersRef.current.clear();
    stoppingThreadsRef.current.clear();
    stoppingRequestSeqRef.current.clear();
  }, []);

  useEffect(
    () => () => {
      mountedRoomIdRef.current = null;
      clearAllStoppingTimers();
    },
    [clearAllStoppingTimers],
  );

  useEffect(() => {
    if (isPanelActive && state.activeRoomId === null && activeRoomId !== null) {
      groupStore.handleGroupPanelActive(true);
    }
  }, [isPanelActive, state.activeRoomId, activeRoomId, groupStore]);

  useEffect(() => {
    if (prevLoadedRoomIdRef.current !== activeRoomId) {
      prevLoadedRoomIdRef.current = activeRoomId;
      setReplyFocusRequest(null);
      setRevealAnnotationRequest(null);
      setAddMemberOpen(false);
      setRemovingMember(null);
      setResetAllRoomId(null);
      setFollowingTail(true);
      setSenderFilter((prev) =>
        prev.roomId === activeRoomId && prev.ids.size === 0
          ? prev
          : { roomId: activeRoomId, ids: EMPTY_SENDER_FILTER },
      );
      clearAllStoppingTimers();
      setStoppingMemberIds((prev) => (prev.size === 0 ? prev : new Set()));
    }
    if (activeRoomId !== null) {
      void groupStore
        .loadRoom(activeRoomId, { reuseInflight: true, freshWithinMs: 1_500 })
        .catch(() => undefined);
    }
  }, [activeRoomId, groupStore, clearAllStoppingTimers]);

  useEffect(() => {
    if (stoppingMemberIds.size === 0) return;
    const activeThreadById = new Map(
      liveTargets.map((item) => [item.member.memberId, item.member.threadId]),
    );
    let changed = false;
    const next = new Set<string>();
    for (const id of stoppingMemberIds) {
      const activeThread = activeThreadById.get(id);
      const stoppingThread = stoppingThreadsRef.current.get(id);
      if (
        activeThread !== undefined &&
        (stoppingThread === undefined || activeThread === stoppingThread)
      ) {
        next.add(id);
      } else {
        clearStoppingTimer(id);
        stoppingThreadsRef.current.delete(id);
        changed = true;
      }
    }
    if (changed) setStoppingMemberIds(next);
  }, [liveTargets, stoppingMemberIds, clearStoppingTimer]);

  const handleOpenAddMember = useCallback(() => setAddMemberOpen(true), []);
  const handleCloseAddMember = useCallback(() => setAddMemberOpen(false), []);
  const handleRequestRemoveMember = useCallback((member: GroupMember) => {
    setRemovingMember(member);
  }, []);
  const handleRequestResetAllMembers = useCallback(() => {
    const currentRoomId = roomRef.current?.roomId;
    if (currentRoomId !== undefined) {
      setResetAllRoomId(currentRoomId);
    }
  }, []);
  const handleClearReply = useCallback(() => {
    const currentRoomId = roomRef.current?.roomId;
    if (currentRoomId !== undefined) {
      groupStore.composerDrafts.setReplyTarget(currentRoomId, null);
    }
    setReplyFocusRequest(null);
  }, [groupStore]);
  const handleReply = useCallback(
    (msg: GroupMessage) => {
      const currentRoomId = roomRef.current?.roomId;
      if (currentRoomId === undefined) return;
      groupStore.composerDrafts.setReplyTarget(currentRoomId, msg);
      replyFocusSeqRef.current += 1;
      setReplyFocusRequest({
        roomId: currentRoomId,
        message: msg,
        seq: replyFocusSeqRef.current,
      });
    },
    [groupStore],
  );
  const handleRevealAnnotation = useCallback((annotation: GroupDraftAnnotation) => {
    const currentRoomId = roomRef.current?.roomId;
    if (currentRoomId === undefined) return;
    revealAnnotationSeqRef.current += 1;
    setRevealAnnotationRequest({
      roomId: currentRoomId,
      annotation,
      seq: revealAnnotationSeqRef.current,
    });
  }, []);
  const handleToggleSenderFilter = useCallback((senderId: string) => {
    const targetRoomId = mountedRoomIdRef.current;
    setSenderFilter((prev) => {
      const base = prev.roomId === targetRoomId ? prev.ids : EMPTY_SENDER_FILTER;
      return { roomId: targetRoomId, ids: toggleSenderFilter(base, senderId) };
    });
  }, []);
  const handleClearSenderFilter = useCallback(() => {
    const targetRoomId = mountedRoomIdRef.current;
    setSenderFilter({ roomId: targetRoomId, ids: clearSenderFilter() });
  }, []);

  const handleToggleWorkspaceSidebar = useMemo(
    () =>
      openWorkspaceSidebar === undefined
        ? undefined
        : () => {
            void Promise.resolve(openWorkspaceSidebar("toggle")).catch(() => undefined);
          },
    [openWorkspaceSidebar],
  );
  const handleOpenWorkspaceFiles = useMemo(
    () =>
      openWorkspaceSidebar === undefined
        ? undefined
        : () => {
            void Promise.resolve(openWorkspaceSidebar("files")).catch(() => undefined);
          },
    [openWorkspaceSidebar],
  );
  const handleOpenWorkspaceGit = useMemo(
    () =>
      openWorkspaceGit === undefined
        ? undefined
        : () => {
            void Promise.resolve(openWorkspaceGit()).catch(() => undefined);
          },
    [openWorkspaceGit],
  );
  const handleOpenSharedMemory = useCallback(() => {
    const currentRoom = roomRef.current;
    if (currentRoom === undefined) return;
    if (openSharedMemory === undefined) {
      setFallbackMemoryOpen((prev) => !prev);
      return;
    }
    void Promise.resolve(openSharedMemory(currentRoom.roomId))
      .then((handled) => {
        if (!handled && roomRef.current?.roomId === currentRoom.roomId) {
          setFallbackMemoryOpen((prev) => !prev);
        }
      })
      .catch(() => {
        if (roomRef.current?.roomId === currentRoom.roomId) {
          setFallbackMemoryOpen(true);
        }
      });
  }, [openSharedMemory]);
  const handleCloseFallbackMemory = useCallback(() => {
    setFallbackMemoryOpen(false);
  }, []);
  const handleMemoryNotify = useCallback(
    (message: string) => {
      groupStore.showNotice(message);
    },
    [groupStore],
  );
  useEffect(() => {
    setFallbackMemoryOpen(false);
    setSummaryIslandOverlayOpen(false);
  }, [activeRoomId]);

  useEffect(() => {
    if (islandLayout.mode !== "overlay" || isWorkspaceSidebarExpanded) {
      setSummaryIslandOverlayOpen(false);
    }
  }, [islandLayout.mode, isWorkspaceSidebarExpanded]);

  const handleToggleSummaryIsland = useCallback(() => {
    if (islandLayout.mode === "overlay") {
      setSummaryIslandOverlayOpen((prev) => !prev);
      return;
    }
    summaryIslandPreferenceStore.toggle();
  }, [islandLayout.mode]);

  const handleCloseSummaryIslandOverlay = useCallback(() => {
    setSummaryIslandOverlayOpen(false);
  }, []);

  useEffect(() => {
    if (pageMainEl === null) return;
    const measure = (): void => {
      const hostWidth = pageMainEl.clientWidth;
      const userWidthRaw = pageMainEl.style.getPropertyValue("--dsh-chat-user-width").trim();
      let chatWidth = parseSummaryIslandChatWidthPx(userWidthRaw, hostWidth);
      if (chatWidth === undefined) {
        const columnRaw = pageMainEl.style
          .getPropertyValue("--dsh-conversation-column-width")
          .trim();
        if (parseSummaryIslandChatWidthPx(columnRaw, hostWidth) !== undefined) {
          const rawChatWidth = getComputedStyle(pageMainEl)
            .getPropertyValue("--dsh-chat-content-width")
            .trim();
          chatWidth = parseSummaryIslandChatWidthPx(rawChatWidth, hostWidth);
        }
      }
      const next = computeSummaryIslandLayout(hostWidth, chatWidth);
      setIslandLayout((prev) =>
        prev.visible === next.visible &&
        prev.mode === next.mode &&
        prev.width === next.width &&
        prev.right === next.right &&
        prev.shiftReserve === next.shiftReserve &&
        prev.compact === next.compact
          ? prev
          : next,
      );
    };
    measure();
    let mutationObserver: MutationObserver | undefined;
    if (typeof MutationObserver !== "undefined") {
      mutationObserver = new MutationObserver(measure);
      mutationObserver.observe(pageMainEl, { attributes: true, attributeFilter: ["style"] });
    }
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => {
        window.removeEventListener("resize", measure);
        mutationObserver?.disconnect();
      };
    }
    const observer = new ResizeObserver(measure);
    observer.observe(pageMainEl);
    return () => {
      observer.disconnect();
      mutationObserver?.disconnect();
    };
  }, [pageMainEl]);

  const roomSharedMemorySupported = room !== undefined && canAccessGroupSharedMemory(room);
  const islandSpaceAvailable = islandLayout.visible && !isWorkspaceSidebarExpanded;
  const shouldHydrateIsland = isPanelActive && room !== undefined && islandSpaceAvailable;

  const roomIdForMemory = room?.roomId;
  const roomMemoryVersion = room?.memoryVersion;
  useEffect(() => {
    if (!shouldHydrateIsland || !roomSharedMemorySupported || roomIdForMemory === undefined) {
      return;
    }
    const cached = memoryPreviewRef.current[roomIdForMemory];
    if (cached !== undefined && cached.version === roomMemoryVersion) return;
    let cancelled = false;
    const targetRoomId = roomIdForMemory;
    void groupStore
      .readMemory(targetRoomId)
      .then((result) => {
        if (cancelled) return;
        setMemoryPreviewByRoom((prev) => {
          const existing = prev[targetRoomId];
          if (
            existing !== undefined &&
            existing.version === result.memoryVersion &&
            existing.content === result.content
          ) {
            return prev;
          }
          return {
            ...prev,
            [targetRoomId]: { version: result.memoryVersion, content: result.content },
          };
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [
    shouldHydrateIsland,
    roomSharedMemorySupported,
    roomIdForMemory,
    roomMemoryVersion,
    groupStore,
  ]);

  const delegatedThreads = useMemo(
    () =>
      room === undefined
        ? undefined
        : deriveRoomDelegatedThreads(
            room,
            sessionList,
            sessionStatuses,
            workspacesSnapshot.archivedSessionIds,
          ),
    [room, sessionList, sessionStatuses, workspacesSnapshot.archivedSessionIds],
  );

  const gitBackingSessionId = useMemo(() => {
    if (room === undefined || room.remote !== undefined) return undefined;
    return resolveGroupWorkspaceSessionId(room, (sid) => sessionList.byId[sid]?.cwd);
  }, [room, sessionList]);

  const summaryIslandWantsOpen =
    islandLayout.mode === "overlay" ? summaryIslandOverlayOpen : summaryIslandOpen;
  const { state: gitState, changeCount: gitChangeCount } = useGitSummaryStatus({
    gitStore,
    sessionId: gitBackingSessionId,
    enabled: shouldHydrateIsland && summaryIslandWantsOpen && gitBackingSessionId !== undefined,
    refreshToken: room?.updatedAt,
  });

  const groupUiCards = useGroupSummaryUiCards(room?.roomId, room?.remote?.hostId);

  const summaryIslandSections = useMemo(() => {
    if (room === undefined) return [];
    const memoryEntry = memoryPreviewByRoom[room.roomId];
    const memory = roomSharedMemorySupported
      ? {
          version: Math.max(room.memoryVersion, memoryEntry?.version ?? 0),
          markdown: memoryEntry?.content ?? "",
        }
      : null;
    const changes =
      room.remote !== undefined
        ? null
        : deriveGitChangesSummary(gitState, gitChangeCount, room.defaultCwd);
    const subsessions = delegatedThreads?.items.map((item) => ({
      threadId: item.threadId,
      title: item.title,
      status: item.status,
      updatedAt: item.updatedAt,
      delegated: true,
      ...(item.threadHarnessId !== undefined ? { harnessId: item.threadHarnessId } : {}),
      ...(item.threadHarnessName !== undefined ? { harnessName: item.threadHarnessName } : {}),
      ...(item.threadRoleSnapshot !== undefined ? { roleSnapshot: item.threadRoleSnapshot } : {}),
      ...(item.threadDraftRoleSlug !== undefined
        ? { draftRoleSlug: item.threadDraftRoleSlug }
        : {}),
      ...(item.hostId !== undefined ? { hostId: item.hostId } : {}),
      ...(item.hostOnline !== undefined ? { hostOnline: item.hostOnline } : {}),
    }));
    return buildSummaryIslandSections({
      order: ["memory", "ui-cards", "subsessions", "changes"],
      memory,
      uiCards: groupUiCards.section,
      subsessions,
      changes,
    });
  }, [
    room,
    memoryPreviewByRoom,
    roomSharedMemorySupported,
    gitState,
    gitChangeCount,
    delegatedThreads,
    groupUiCards.section,
  ]);

  const summaryIslandLabels = useMemo(() => createSummaryIslandLabels(t), [t]);

  const canLazyLoadGitOnOpen = gitBackingSessionId !== undefined && !gitState.reposLoaded;
  const showSummaryIslandToggle =
    islandSpaceAvailable && (summaryIslandSections.length > 0 || canLazyLoadGitOnOpen);
  const summaryIslandState = resolveSummaryIslandState(
    islandLayout,
    summaryIslandOpen,
    summaryIslandOverlayOpen,
    !showSummaryIslandToggle,
  );
  const pageBodyStyle = useMemo<CSSProperties | undefined>(
    () =>
      summaryIslandSections.length > 0 && summaryIslandState.activeShiftReserve > 0
        ? ({
            "--dsh-summary-island-reserve": `${summaryIslandState.activeShiftReserve}px`,
          } as CSSProperties)
        : undefined,
    [summaryIslandSections.length, summaryIslandState.activeShiftReserve],
  );

  const handleLoadEarlier = useCallback((): Promise<boolean> => {
    const currentRoomId = roomRef.current?.roomId;
    if (currentRoomId === undefined) return Promise.resolve(true);
    return groupStore.loadOlderMessages(currentRoomId).then(
      () => true,
      () => false,
    );
  }, [groupStore]);

  const sessionCatalog = useMemo(
    () => createSessionCatalogLookup(sessionsList, workspacesList),
    [sessionsList, workspacesList],
  );
  const handleJumpThread = useCallback(
    (threadId: string, fallbackThreadId?: string) => {
      const currentRoomId = roomRef.current?.roomId;
      if (currentRoomId !== undefined) {
        groupStore.jumpToMemberThread(currentRoomId, threadId, fallbackThreadId);
      }
    },
    [groupStore],
  );

  const handleAddMembers = useCallback(
    async (
      entries: ReadonlyArray<{ readonly key: string; readonly input: GroupCreateMemberInput }>,
      onMemberAdded: (key: string) => void,
    ): Promise<void> => {
      const currentRoomId = roomRef.current?.roomId;
      if (currentRoomId === undefined) return;
      let addedAny = false;
      try {
        for (const entry of entries) {
          await groupStore.addMember({ roomId: currentRoomId, member: entry.input });
          addedAny = true;
          onMemberAdded(entry.key);
        }
      } finally {
        if (addedAny) {
          const cache = getRoomMemberConfigCache(groupStore);
          cache.invalidate(currentRoomId);
          cache.prefetch(currentRoomId);
        }
      }
    },
    [groupStore],
  );

  const remotePeerOffline =
    room === undefined ? false : isRemoteGroupPeerOffline(room, workspacesSnapshot);
  const {
    byHostId: remotePeersByHostId,
    reconnectingPeerIds,
    reconnectPeer,
  } = useRemotePeers(workspacesSnapshot, { enabled: isPanelActive && room !== undefined });

  const handleJumpMemberFromModal = useCallback(
    (member: GroupMember) => {
      const currentRoom = roomRef.current;
      if (currentRoom === undefined) return;
      if (isUnindexedRemoteGroupThread(member, currentRoom, sessionList, sessionStatuses)) {
        groupStore.showNotice(t("member.jumpPendingToast", { name: member.displayName }));
        return;
      }
      setAddMemberOpen(false);
      groupStore.jumpToMemberThread(currentRoom.roomId, member.threadId);
    },
    [groupStore, sessionList, sessionStatuses, t],
  );

  const pendingDeliveries = useMemo(
    () =>
      room === undefined
        ? []
        : deriveGroupPendingDeliveries({
            room,
            messages,
            sessionList,
            sessionStatuses,
          }),
    [room, messages, sessionList, sessionStatuses],
  );

  const cancellingMemberIds = useMemo(() => {
    if (room === undefined || cancellingWakeKeys.size === 0) return undefined;
    const prefix = `${room.roomId}:`;
    const active = new Set<string>();
    for (const key of cancellingWakeKeys) {
      if (key.startsWith(prefix)) active.add(key.slice(prefix.length));
    }
    return active.size > 0 ? active : undefined;
  }, [room, cancellingWakeKeys]);

  const postGroupMessage = useCallback(
    async (params: GroupsPostMessageParams) => {
      const { steerResults } = await groupStore.postMessage(params);
      if (steerResults?.some((r) => r.status === "unconfirmed")) {
        groupStore.showNotice(translateRef.current("queue.steerUnconfirmed"));
      }
    },
    [groupStore],
  );

  const dispatchQueuedItem = useCallback(
    (targetRoomId: string, itemId: string, steer?: GroupSteerTarget): Promise<boolean> =>
      groupStore.messageQueue.dispatchItem(
        targetRoomId,
        itemId,
        async (item) => {
          await postGroupMessage({
            roomId: targetRoomId,
            ...(steer ? { steer } : {}),
            content: item.content,
            ...(item.attachments.length > 0 ? { attachments: [...item.attachments] } : {}),
            ...(item.replyToSeq === undefined ? {} : { replyToSeq: item.replyToSeq }),
            ...(item.replyWake === false ? { replyWake: false } : {}),
            ...(item.private === true ? { private: true } : {}),
          });
        },
        (error) => {
          const msg = error instanceof Error ? error.message : String(error);
          return translateRef.current("composer.postFailed", { message: msg });
        },
      ),
    [groupStore, postGroupMessage],
  );

  useEffect(() => {
    if (room === undefined) return;
    groupStore.messageQueue.reconcileAwakenedBarrier(
      room.roomId,
      room,
      sessionList,
      sessionStatuses,
    );
  }, [room, sessionList, sessionStatuses, queueSnapshot.awakenedVersion, groupStore]);

  const resolveReplyToMemberId = useCallback(
    (
      targetRoomId: string,
      replyToSeq?: number,
      explicitMemberId?: string,
      replyWake?: boolean,
    ): string | undefined => {
      if (replyWake === false) return undefined;
      if (explicitMemberId !== undefined) return explicitMemberId;
      if (replyToSeq === undefined) return undefined;
      const roomMessages = groupStore.store.getSnapshot().messagesByRoom[targetRoomId];
      const matched = roomMessages?.find((msg) => msg.seq === replyToSeq);
      return matched?.senderType === "agent" ? matched.senderMemberId : undefined;
    },
    [groupStore],
  );

  const recentlyAwakenedMemberIds = useMemo(() => {
    if (room === undefined) return undefined;
    const base = groupStore.messageQueue.getRecentlyAwakenedMemberIds(room.roomId);
    const sendingItem = queueSnapshot.items.find((item) => item.sending === true);
    if (sendingItem === undefined) return base;
    const sendingEval = evaluateGroupMessageWaitState({
      room,
      content: sendingItem.content,
      replyToMemberId: resolveReplyToMemberId(
        room.roomId,
        sendingItem.replyToSeq,
        sendingItem.replyToMemberId,
        sendingItem.replyWake,
      ),
      replyWake: sendingItem.replyWake,
      sessionList,
      sessionStatuses,
    });
    if (sendingEval.target.members.length === 0) return base;
    const combined = new Set<string>(base);
    for (const member of sendingEval.target.members) {
      combined.add(member.memberId);
    }
    return combined;
  }, [
    room,
    queueSnapshot.items,
    queueSnapshot.awakenedVersion,
    sessionList,
    sessionStatuses,
    groupStore,
    resolveReplyToMemberId,
  ]);
  const recentlyAwakenedRef = useRef(recentlyAwakenedMemberIds);
  recentlyAwakenedRef.current = recentlyAwakenedMemberIds;

  useEffect(() => {
    if (room === undefined || remotePeerOffline || stoppingRoomId === room.roomId) return;
    if (queueSnapshot.paused || queueSnapshot.dispatching || queueSnapshot.items.length === 0)
      return;
    const head = queueSnapshot.items[0]!;
    if (head.sending || head.error || queueSnapshot.editingId === head.id) return;
    const evaluation = evaluateGroupMessageWaitState({
      room,
      content: head.content,
      replyToMemberId: resolveReplyToMemberId(
        room.roomId,
        head.replyToSeq,
        head.replyToMemberId,
        head.replyWake,
      ),
      replyWake: head.replyWake,
      sessionList,
      sessionStatuses,
      recentlyAwakenedMemberIds,
    });
    if (evaluation.shouldQueue) return;
    if (
      room.remote === undefined &&
      evaluation.target.members.length > 0 &&
      evaluation.target.members.every((member) =>
        isMemberHostOffline(member, room, workspacesSnapshot, remotePeersByHostId),
      )
    ) {
      return;
    }
    void dispatchQueuedItem(room.roomId, head.id);
  }, [
    room,
    remotePeerOffline,
    workspacesSnapshot,
    remotePeersByHostId,
    stoppingRoomId,
    queueSnapshot,
    sessionList,
    sessionStatuses,
    recentlyAwakenedMemberIds,
    dispatchQueuedItem,
    resolveReplyToMemberId,
  ]);

  const handleSend = useCallback(
    async (payload: GroupComposerSendPayload): Promise<void> => {
      const currentRoomId = payload.roomId ?? roomRef.current?.roomId;
      if (currentRoomId === undefined) return;
      relayLimit.dismissForRoom(currentRoomId);
      const targetRoom =
        roomRef.current?.roomId === currentRoomId
          ? roomRef.current
          : groupStore.store.getSnapshot().rooms.find((item) => item.roomId === currentRoomId);
      const replyToMemberId = resolveReplyToMemberId(
        currentRoomId,
        payload.replyToSeq,
        payload.replyToMemberId,
        payload.replyWake,
      );
      if (targetRoom !== undefined) {
        const evaluation = evaluateGroupMessageWaitState({
          room: targetRoom,
          content: payload.content,
          replyToMemberId,
          replyWake: payload.replyWake,
          sessionList: sessionListRef.current,
          sessionStatuses: sessionStatusesRef.current,
          recentlyAwakenedMemberIds:
            roomRef.current?.roomId === currentRoomId
              ? recentlyAwakenedRef.current
              : groupStore.messageQueue.getRecentlyAwakenedMemberIds(currentRoomId),
        });
        if (evaluation.shouldQueue) {
          const bodyContent = payload.bodyContent ?? payload.content;
          const fallbackText = stripGroupMentionLinks(bodyContent);
          groupStore.messageQueue.enqueue(currentRoomId, {
            draft: payload.draft ?? { text: fallbackText, spans: [] },
            content: payload.content,
            bodyContent,
            ...(payload.attachments?.length ? { attachments: [...payload.attachments] } : {}),
            ...(payload.annotations?.length ? { annotations: payload.annotations } : {}),
            ...(payload.artifactAnnotationBlock !== undefined
              ? { artifactAnnotationBlock: payload.artifactAnnotationBlock }
              : {}),
            ...(payload.replyToSeq === undefined ? {} : { replyToSeq: payload.replyToSeq }),
            ...(replyToMemberId === undefined ? {} : { replyToMemberId }),
            ...(payload.replyWake === false ? { replyWake: false } : {}),
            ...(payload.private === true ? { private: true } : {}),
          });
          groupStore.messageQueue.resumeRoom(currentRoomId);
          return;
        }
      }
      await postGroupMessage({
        roomId: currentRoomId,
        content: payload.content,
        ...(payload.attachments?.length ? { attachments: [...payload.attachments] } : {}),
        ...(payload.replyToSeq === undefined ? {} : { replyToSeq: payload.replyToSeq }),
        ...(payload.replyWake === false ? { replyWake: false } : {}),
        ...(payload.private === true ? { private: true } : {}),
      });
      groupStore.messageQueue.resumeRoom(currentRoomId);
    },
    [groupStore, postGroupMessage, relayLimit, resolveReplyToMemberId],
  );

  const willQueueForContent = useCallback(
    (content: string, replyToMemberId?: string): boolean => {
      if (room === undefined) return false;
      return evaluateGroupMessageWaitState({
        room,
        content,
        replyToMemberId,
        sessionList,
        sessionStatuses,
        recentlyAwakenedMemberIds,
      }).shouldQueue;
    },
    [room, sessionList, sessionStatuses, recentlyAwakenedMemberIds],
  );

  const handleCancelPendingMembers = useCallback(
    (memberIds: readonly string[]): void => {
      const currentRoomId = roomRef.current?.roomId;
      if (currentRoomId === undefined || memberIds.length === 0) return;
      const uniqueIds = [...new Set(memberIds)];
      const keys = uniqueIds.map((id) => `${currentRoomId}:${id}`);
      setCancellingWakeKeys((prev) => {
        const next = new Set(prev);
        for (const key of keys) next.add(key);
        return next;
      });
      const params =
        uniqueIds.length === 1
          ? { roomId: currentRoomId, memberId: uniqueIds[0]! }
          : { roomId: currentRoomId, memberIds: uniqueIds };
      void groupStore
        .cancelWake(params)
        .catch((error: unknown) => {
          const msg = error instanceof Error ? error.message : String(error);
          groupStore.showNotice(
            translateRef.current("member.cancelPendingFailed", { message: msg }),
          );
        })
        .finally(() => {
          setCancellingWakeKeys((prev) => {
            let changed = false;
            const next = new Set(prev);
            for (const key of keys) {
              if (next.delete(key)) changed = true;
            }
            return changed ? next : prev;
          });
        });
    },
    [groupStore],
  );

  const handleCancelPendingMember = useCallback(
    (memberId: string): void => {
      handleCancelPendingMembers([memberId]);
    },
    [handleCancelPendingMembers],
  );

  const handleStartQueueEdit = useCallback(
    (itemId: string): void => {
      const currentRoomId = roomRef.current?.roomId;
      if (currentRoomId !== undefined) {
        groupStore.messageQueue.setEditingId(currentRoomId, itemId);
      }
    },
    [groupStore],
  );

  const handleCancelQueueEdit = useCallback((): void => {
    const currentRoomId = roomRef.current?.roomId;
    if (currentRoomId !== undefined) {
      groupStore.messageQueue.setEditingId(currentRoomId, null);
    }
  }, [groupStore]);

  const handleSaveQueueEdit = useCallback(
    (itemId: string, nextText: string): void => {
      const currentRoom = roomRef.current;
      if (currentRoom === undefined) return;
      const item = groupStore.messageQueue
        .getSnapshot(currentRoom.roomId)
        .items.find((entry) => entry.id === itemId);
      if (item === undefined) return;
      const rebuilt = buildEditedQueuedMessage(item, nextText, currentRoom.members);
      groupStore.messageQueue.updateItem(currentRoom.roomId, itemId, rebuilt);
    },
    [groupStore],
  );

  const handleRemoveQueueItem = useCallback(
    (itemId: string): void => {
      const currentRoomId = roomRef.current?.roomId;
      if (currentRoomId !== undefined) {
        groupStore.messageQueue.removeItem(currentRoomId, itemId);
      }
    },
    [groupStore],
  );

  const handleMoveQueueItem = useCallback(
    (itemId: string, direction: "up" | "down"): void => {
      const currentRoomId = roomRef.current?.roomId;
      if (currentRoomId !== undefined) {
        groupStore.messageQueue.moveItem(currentRoomId, itemId, direction);
      }
    },
    [groupStore],
  );

  const handleReorderQueue = useCallback(
    (orderedIds: readonly string[]): void => {
      const currentRoomId = roomRef.current?.roomId;
      if (currentRoomId !== undefined) {
        groupStore.messageQueue.reorder(currentRoomId, orderedIds);
      }
    },
    [groupStore],
  );

  const handleSteer = useCallback(
    async (source: GroupQueueSteerSource, target: GroupSteerTarget) => {
      const roomId = roomRef.current?.roomId;
      if (!roomId) return;
      if ("itemId" in source) {
        await dispatchQueuedItem(roomId, source.itemId, target);
        return;
      }
      try {
        const { steered, status } = await groupStore.steerWake({
          roomId,
          ...target,
          triggerSeq: source.triggerSeq,
        });
        if (!steered && status !== "queued") {
          groupStore.showNotice(
            translateRef.current(
              status === "unconfirmed" ? "queue.steerUnconfirmed" : "queue.steerChanged",
            ),
          );
        }
      } catch {
        groupStore.showNotice(translateRef.current("queue.steerChanged"));
        void groupStore.loadRoom(roomId).catch(() => undefined);
      }
    },
    [dispatchQueuedItem, groupStore],
  );

  const handleRetryQueuedItem = useCallback(
    (itemId: string): void => {
      const currentRoomId = roomRef.current?.roomId;
      if (currentRoomId !== undefined) {
        void dispatchQueuedItem(currentRoomId, itemId);
      }
    },
    [dispatchQueuedItem],
  );

  const handleResumeQueue = useCallback((): void => {
    const currentRoomId = roomRef.current?.roomId;
    if (currentRoomId !== undefined) {
      groupStore.messageQueue.resumeRoom(currentRoomId);
    }
  }, [groupStore]);

  const handleChangePolicy = useCallback(
    async (patch: Pick<GroupsUpdateParams, "unmentionedPolicy" | "unmentionedMemberId">) => {
      const currentRoomId = roomRef.current?.roomId;
      if (currentRoomId === undefined) return;
      await groupStore.updateRoom({ roomId: currentRoomId, ...patch });
    },
    [groupStore],
  );

  const handleStopMember = useMemo(
    () =>
      sessions === undefined && stopMemberTurn === undefined
        ? undefined
        : (
            memberId: string,
            threadId: string,
            preCapturedToken?: GroupLiveStopToken | null,
            expectedTurnKeyOverride?: string | null,
          ): void => {
            const currentRoom = roomRef.current;
            if (currentRoom === undefined) return;
            const roomAtStart = currentRoom.roomId;
            const stopGuard =
              preCapturedToken !== undefined
                ? preCapturedToken
                : liveObserver.getMemberStopToken(memberId, threadId);
            const expectedTurnKey = stopGuard?.turnKey ?? expectedTurnKeyOverride ?? null;
            const expectedTurnId =
              sessions === undefined
                ? (expectedTurnKeyOverride ??
                  currentRoom.steerTargets?.find((item) => item.memberId === memberId)
                    ?.expectedTurnId)
                : undefined;
            const reqSeq = (stoppingRequestSeqRef.current.get(memberId) ?? 0) + 1;
            stoppingRequestSeqRef.current.set(memberId, reqSeq);
            stoppingThreadsRef.current.set(memberId, threadId);
            setStoppingMemberIds((prev) => {
              if (prev.has(memberId)) return prev;
              const next = new Set(prev);
              next.add(memberId);
              return next;
            });
            clearStoppingTimer(memberId);
            void (async () => {
              let accepted = false;
              try {
                if (sessions !== undefined) {
                  const result = await sessions.using(
                    threadId as SessionId,
                    { source: "groupLivePreview" },
                    (ref) => {
                      if (expectedTurnKey !== null) {
                        const latestTurn = inspectSessionLatestTurn(ref);
                        if (
                          latestTurn === null ||
                          latestTurn.closed ||
                          latestTurn.turnKey !== expectedTurnKey
                        ) {
                          return { ok: false as const };
                        }
                      }
                      return ref.binding.session.cancel();
                    },
                  );
                  accepted = result.ok;
                } else if (stopMemberTurn !== undefined) {
                  accepted = await stopMemberTurn({
                    roomId: roomAtStart,
                    memberId,
                    threadId,
                    ...(expectedTurnId !== undefined ? { expectedTurnId } : {}),
                  });
                }
              } catch {
                accepted = false;
              }
              if (mountedRoomIdRef.current !== roomAtStart) return;
              if (stoppingRequestSeqRef.current.get(memberId) !== reqSeq) return;
              const currentTarget = latestLiveTargetsRef.current.find(
                (item) => item.member.memberId === memberId,
              );
              const threadStillMatches =
                currentTarget === undefined || currentTarget.member.threadId === threadId;
              const suppressed =
                accepted && threadStillMatches
                  ? liveObserver.suppressGrace(
                      memberId,
                      stopGuard ?? {
                        roomId: roomAtStart,
                        threadId,
                        ...(expectedTurnKey !== null ? { turnKey: expectedTurnKey } : {}),
                      },
                    )
                  : false;
              if (accepted && threadStillMatches && suppressed) {
                const timer = window.setTimeout(() => {
                  if (stoppingRequestSeqRef.current.get(memberId) !== reqSeq) return;
                  stoppingTimersRef.current.delete(memberId);
                  stoppingThreadsRef.current.delete(memberId);
                  setStoppingMemberIds((prev) => {
                    if (!prev.has(memberId)) return prev;
                    const next = new Set(prev);
                    next.delete(memberId);
                    return next;
                  });
                }, STOP_PENDING_TIMEOUT_MS);
                stoppingTimersRef.current.set(memberId, timer);
              } else {
                clearStoppingTimer(memberId);
                if (stoppingThreadsRef.current.get(memberId) === threadId) {
                  stoppingThreadsRef.current.delete(memberId);
                }
                setStoppingMemberIds((prev) => {
                  if (!prev.has(memberId)) return prev;
                  const next = new Set(prev);
                  next.delete(memberId);
                  return next;
                });
              }
            })();
          },
    [sessions, stopMemberTurn, liveObserver, clearStoppingTimer],
  );

  const handleRetryStopRoom = useCallback((): void => {
    const targetRoomId = roomRef.current?.roomId;
    if (targetRoomId === undefined) return;
    const attemptSeq = ++stopRoomAttemptSeqRef.current;
    setStoppingRoomId(targetRoomId);
    void groupStore
      .stopRoom(targetRoomId)
      .catch(() => undefined)
      .finally(() => {
        if (stopRoomAttemptSeqRef.current === attemptSeq) {
          setStoppingRoomId((prev) => (prev === targetRoomId ? null : prev));
        }
      });
  }, [groupStore]);

  const handleStopAll = useMemo(
    () =>
      sessions === undefined && stopMemberTurn === undefined
        ? undefined
        : (): void => {
            if (handleStopMember === undefined) return;
            const currentRoom = roomRef.current;
            if (currentRoom === undefined) return;
            const roomAtStart = currentRoom.roomId;
            const roomTitleAtStart = currentRoom.title;
            const attemptSeq = ++stopRoomAttemptSeqRef.current;
            // Capture each target's Turn identity synchronously at click time from liveObserver.
            // Never probe asynchronously via `sessions.using()`, which could resolve after the
            // click-time Turn ended and misidentify a newer Turn on the same Thread.
            let skippedUnknownTurnCount = 0;
            const targetsToCancel: Array<{
              readonly memberId: string;
              readonly threadId: string;
              readonly capturedTurnKey?: string | undefined;
              readonly expectedTurnId?: string | undefined;
            }> = [];
            if (sessions !== undefined) {
              for (const target of latestLiveTargetsRef.current) {
                if (stoppingMemberIdsRef.current.has(target.member.memberId)) continue;
                const clickTurn = liveObserver.inspectMemberClickTurn(
                  target.member.memberId,
                  target.member.threadId,
                );
                if (clickTurn.status === "open") {
                  targetsToCancel.push({
                    memberId: target.member.memberId,
                    threadId: target.member.threadId,
                    capturedTurnKey: clickTurn.turnKey,
                  });
                } else if (clickTurn.status === "unknown") {
                  skippedUnknownTurnCount += 1;
                }
              }
            } else {
              const steerByMember = new Map(
                (currentRoom.steerTargets ?? []).map((entry) => [
                  entry.memberId,
                  entry.expectedTurnId,
                ]),
              );
              for (const target of latestLiveTargetsRef.current) {
                if (stoppingMemberIdsRef.current.has(target.member.memberId)) continue;
                const expectedTurnId = steerByMember.get(target.member.memberId);
                targetsToCancel.push({
                  memberId: target.member.memberId,
                  threadId: target.member.threadId,
                  ...(expectedTurnId !== undefined ? { expectedTurnId } : {}),
                });
              }
            }
            setStoppingRoomId(roomAtStart);
            if (groupStore.messageQueue.getSnapshot(roomAtStart).items.length > 0) {
              groupStore.messageQueue.pauseRoom(roomAtStart);
            }
            if (targetsToCancel.length > 0) {
              setStoppingMemberIds((prev) => {
                const next = new Set(prev);
                for (const target of targetsToCancel) next.add(target.memberId);
                return next;
              });
            }
            // Wait for `codexhost/groups/stop` to settle before cancelling active turns so queued
            // wakes cannot launch on `threadIdle` before the host pauses relays and clears wakes.
            const stopRoomResultPromise = groupStore
              .stopRoom(roomAtStart)
              .then(() => ({ ok: true as const }))
              .catch((error: unknown) => ({
                ok: false as const,
                message:
                  error instanceof Error && error.message.trim().length > 0
                    ? error.message.trim()
                    : String(error),
              }));
            void stopRoomResultPromise.then((stopOutcome) => {
              if (stopRoomAttemptSeqRef.current === attemptSeq) {
                setStoppingRoomId((prev) => (prev === roomAtStart ? null : prev));
              }
              for (const target of targetsToCancel) {
                if (sessions !== undefined) {
                  if (mountedRoomIdRef.current === roomAtStart) {
                    const currentTarget = latestLiveTargetsRef.current.find(
                      (item) => item.member.memberId === target.memberId,
                    );
                    const sameBinding =
                      currentTarget !== undefined &&
                      currentTarget.member.threadId === target.threadId;
                    // Check Turn identity directly (not slotGeneration) so switching away and back
                    // to the same room while the original Turn is still open still cancels it.
                    const currentToken = sameBinding
                      ? liveObserver.getMemberStopToken(target.memberId, target.threadId)
                      : null;
                    const turnReplaced =
                      currentToken !== null &&
                      currentToken.turnKey !== null &&
                      currentToken.turnKey !== target.capturedTurnKey;
                    if (!sameBinding || turnReplaced) {
                      setStoppingMemberIds((prev) => {
                        if (!prev.has(target.memberId)) return prev;
                        const next = new Set(prev);
                        next.delete(target.memberId);
                        return next;
                      });
                      continue;
                    }
                    const graceGuard =
                      currentToken !== null && currentToken.turnKey === target.capturedTurnKey
                        ? currentToken
                        : null;
                    handleStopMember(
                      target.memberId,
                      target.threadId,
                      graceGuard,
                      target.capturedTurnKey,
                    );
                  } else {
                    void sessions
                      .using(
                        target.threadId as SessionId,
                        { source: "groupLivePreview" },
                        (ref) => {
                          const latestTurn = inspectSessionLatestTurn(ref);
                          if (
                            latestTurn === null ||
                            latestTurn.closed ||
                            latestTurn.turnKey !== target.capturedTurnKey
                          ) {
                            return { ok: false as const };
                          }
                          return ref.binding.session.cancel();
                        },
                      )
                      .catch(() => undefined);
                  }
                } else if (stopMemberTurn !== undefined) {
                  if (mountedRoomIdRef.current === roomAtStart) {
                    const currentTarget = latestLiveTargetsRef.current.find(
                      (item) => item.member.memberId === target.memberId,
                    );
                    const sameBinding =
                      currentTarget !== undefined &&
                      currentTarget.member.threadId === target.threadId;
                    if (!sameBinding) {
                      setStoppingMemberIds((prev) => {
                        if (!prev.has(target.memberId)) return prev;
                        const next = new Set(prev);
                        next.delete(target.memberId);
                        return next;
                      });
                      continue;
                    }
                    handleStopMember(
                      target.memberId,
                      target.threadId,
                      undefined,
                      target.expectedTurnId ?? null,
                    );
                  } else {
                    void stopMemberTurn({
                      roomId: roomAtStart,
                      memberId: target.memberId,
                      threadId: target.threadId,
                      ...(target.expectedTurnId !== undefined
                        ? { expectedTurnId: target.expectedTurnId }
                        : {}),
                    }).catch(() => undefined);
                  }
                }
              }
              const notices: string[] = [];
              if (!stopOutcome.ok && mountedRoomIdRef.current !== roomAtStart) {
                notices.push(
                  translateRef.current("stopRoom.failedNotice", {
                    title: roomTitleAtStart,
                    message: stopOutcome.message,
                  }),
                );
              }
              if (skippedUnknownTurnCount > 0) {
                notices.push(translateRef.current("stopRoom.unknownTurnSkipped"));
              }
              if (notices.length > 0) {
                groupStore.showNotice(notices.join(" "));
              }
            });
          },
    [sessions, stopMemberTurn, handleStopMember, liveObserver, groupStore],
  );

  if (room === undefined) {
    const loading = state.listStatus === "idle" || state.listStatus === "loading";
    const listError = state.listStatus === "error" ? state.listError : null;
    return (
      <div className={css.page} data-group-chat-page="">
        <div className={css.emptyDragBar} data-window-drag aria-hidden="true" />
        <div className={css.centerState} role={listError === null ? undefined : "alert"}>
          {listError !== null ? (
            <>
              <IconWarningOutlineRegular size={18} />
              <span>{t("list.failed", { message: listError })}</span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void groupStore.refreshRooms().catch(() => undefined)}
              >
                {t("retry")}
              </Button>
            </>
          ) : loading ? (
            <>
              <StateDot state="ongoing" />
              <span>{t("loading")}</span>
            </>
          ) : (
            <>
              <h2 className={css.emptyTitle}>
                {t(activeRoomId === null ? "section.empty" : "notFound.title")}
              </h2>
              {activeRoomId !== null && <p className={css.emptyBody}>{t("notFound.body")}</p>}
              <button
                type="button"
                className={clsx(css.headerActionBtn, css.headerPrimaryBtn)}
                onClick={() => groupStore.openCreateModal()}
              >
                {t("section.new")}
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  const hasMore = state.hasMoreByRoom[room.roomId] ?? false;
  const roomErrorVisible = state.roomError !== null && messages.length === 0;
  const loadingRoom =
    !roomErrorVisible &&
    messages.length === 0 &&
    (state.loadingRoomIds.includes(room.roomId) || cachedMessages === undefined);
  const loadingOlder = state.loadingOlderRoomId === room.roomId;
  const timelineVisible = !roomErrorVisible && !loadingRoom;
  const hasLiveEntries =
    liveMeta.roomId === room.roomId &&
    (selectedSenderIds.size === 0
      ? liveMeta.hasEntries
      : liveMeta.entryMemberIds.some((id) => selectedSenderIds.has(id)));
  const needsYouItems = deriveRoomNeedsYou(room, sessionList, sessionStatuses);
  const liveNeedsYouMemberIds = new Set(
    liveMeta.roomId === room.roomId
      ? selectedSenderIds.size === 0
        ? liveMeta.needsYouMemberIds
        : liveMeta.needsYouMemberIds.filter((id) => selectedSenderIds.has(id))
      : [],
  );
  // GroupInteractionTray renders interactive approval/plan-review/question cards directly
  // above the composer for all pending members; keep the legacy banner hidden when the tray owns them.
  const hasInlineInteractionTray = needsYouItems.length > 0;
  const topNeedsYouItems = hasInlineInteractionTray
    ? []
    : timelineVisible && followingTail
      ? needsYouItems.filter((item) => !liveNeedsYouMemberIds.has(item.member.memberId))
      : needsYouItems;

  const stopRoomError = state.stopErrorByRoom[room.roomId] ?? null;
  const allTargetsStopping =
    stoppingRoomId === room.roomId ||
    (liveTargets.length > 0 &&
      liveTargets.every((target) => stoppingMemberIds.has(target.member.memberId)));

  const sharedMemorySupported = canAccessGroupSharedMemory(room);
  const pendingLeaderMemberId = state.pendingLeaderByRoom[room.roomId];
  const effectiveLeaderMemberId =
    pendingLeaderMemberId === undefined ? room.leaderMemberId : pendingLeaderMemberId;
  const effectiveSharedMemoryActive = isSharedMemorySidebarActive || fallbackMemoryOpen;
  const effectiveMemoryMaxBytes = resolveGroupMemoryMaxBytes(room);

  return (
    <div className={css.page} data-group-chat-page={room.roomId}>
      <div className={css.pageSplit}>
        <div ref={handlePageMainRef} className={css.pageMain} data-group-width-host="true">
          <GroupChatHeader
            memberOrder={memberOrder}
            preview={previewControl}
            room={room}
            sessionList={sessionList}
            sessionStatuses={sessionStatuses}
            groupStore={groupStore}
            harnessLabelOf={harnessLabelOf}
            workspacesSnapshot={workspacesSnapshot}
            peersByHostId={remotePeersByHostId}
            reconnectingPeerIds={reconnectingPeerIds}
            onReconnectPeer={reconnectPeer}
            remotePeerOffline={remotePeerOffline}
            onOpenAddMember={handleOpenAddMember}
            onRequestRemoveMember={handleRequestRemoveMember}
            loadModelCatalog={loadModelCatalog}
            onHandoffMember={handoffMember}
            workspaceSidebarExpanded={isWorkspaceSidebarExpanded}
            onToggleWorkspaceSidebar={handleToggleWorkspaceSidebar}
            onOpenWorkspaceFiles={handleOpenWorkspaceFiles}
            sharedMemoryActive={effectiveSharedMemoryActive}
            onOpenSharedMemory={handleOpenSharedMemory}
            showSummaryIslandToggle={showSummaryIslandToggle}
            summaryIslandOpen={summaryIslandState.open}
            onToggleSummaryIsland={handleToggleSummaryIsland}
            pendingDeliveries={pendingDeliveries}
            queueItems={queueSnapshot.items}
            queuePaused={queueSnapshot.paused}
            onResumeQueue={handleResumeQueue}
            onRemoveQueueItem={handleRemoveQueueItem}
            onCancelPendingMember={handleCancelPendingMember}
            senderFilterOptions={senderFilterOptions}
            selectedSenderIds={selectedSenderIds}
            selectedSenderSummary={selectedSenderSummary}
            onToggleSenderFilter={handleToggleSenderFilter}
            onClearSenderFilter={handleClearSenderFilter}
            t={t}
          />

          <GroupReplyWarning room={room} groupStore={groupStore} t={t} />
          {stopRoomError !== null && (
            <div className={css.stopErrorBar} role="alert" data-group-stop-error-banner="true">
              <div className={css.stopErrorItem}>
                <div className={css.stopErrorInfo}>
                  <IconWarningOutlineRegular size={14} style={{ flex: "none" }} />
                  <span>{t("stopRoom.failed", { message: stopRoomError })}</span>
                </div>
                <div className={css.stopErrorActions}>
                  <button
                    type="button"
                    className={css.stopErrorAction}
                    disabled={stoppingRoomId === room.roomId}
                    onClick={handleRetryStopRoom}
                  >
                    {stoppingRoomId === room.roomId ? t("stopRoom.retrying") : t("stopRoom.retry")}
                  </button>
                  <button
                    type="button"
                    className={css.stopErrorDismiss}
                    aria-label={t("stopRoom.dismiss")}
                    onClick={() => groupStore.clearStopError(room.roomId)}
                  >
                    {t("stopRoom.dismiss")}
                  </button>
                </div>
              </div>
            </div>
          )}

          {topNeedsYouItems.length > 0 && (
            <div className={css.needsYouBar} role="region" aria-label={t("needsYou.title")}>
              {topNeedsYouItems.map((item) => (
                <div key={item.member.memberId} className={css.needsYouItem}>
                  <div className={css.needsYouInfo}>
                    <IconWarningOutlineRegular size={14} style={{ flex: "none" }} />
                    <MemberAvatar member={item.member} size={18} />
                    <span className={css.needsYouMemberName}>{item.member.displayName}</span>
                    <span className={css.needsYouHarness}>
                      · {harnessLabelOf(item.member.harnessId)}
                    </span>
                    <span className={css.needsYouKind}>· {t(`needsYou.${item.kind}`)}</span>
                  </div>
                  <button
                    type="button"
                    className={css.needsYouAction}
                    onClick={() => groupStore.jumpToMemberThread(room.roomId, item.member.threadId)}
                  >
                    {t("needsYou.action")}
                  </button>
                </div>
              ))}
            </div>
          )}

          <div
            ref={bodyRef}
            className={css.pageBody}
            style={pageBodyStyle}
            data-preview-open={previewMember ? "" : undefined}
          >
            <GroupWidthControls containerRef={bodyRef} widthHostRef={pageMainRef} />
            {roomErrorVisible ? (
              <div className={css.centerState} role="alert">
                <IconWarningOutlineRegular size={18} />
                <span>{t("load.failed", { message: state.roomError })}</span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    void groupStore.loadRoom(room.roomId).catch(() => undefined);
                  }}
                >
                  {t("retry")}
                </Button>
              </div>
            ) : loadingRoom ? (
              <div className={css.centerState}>
                <StateDot state="ongoing" />
                <span>{t("loading")}</span>
              </div>
            ) : (
              <GroupTimeline
                preview={previewControl}
                room={room}
                messages={messages}
                steerReceiptsBySeq={state.steerReceiptsByRoom[room.roomId]}
                hasMore={hasMore}
                loadingOlder={loadingOlder}
                liveObserver={liveObserver}
                hasLiveEntries={hasLiveEntries}
                harnessLabelOf={harnessLabelOf}
                workspacesSnapshot={workspacesSnapshot}
                peersByHostId={remotePeersByHostId}
                cwdOfThread={cwdOfThread}
                groupStore={groupStore}
                revealAnnotationRequest={
                  revealAnnotationRequest?.roomId === room.roomId ? revealAnnotationRequest : null
                }
                onLoadEarlier={handleLoadEarlier}
                onJumpThread={handleJumpThread}
                sessionCatalog={sessionCatalog}
                onStopMember={handleStopMember}
                stoppingMemberIds={stoppingMemberIds}
                onReply={handleReply}
                onFollowingTailChange={setFollowingTail}
                onOpenFile={openFile}
                {...externalLinks}
                hideLocalFileActions={hideLocalFileActions ?? room.remote !== undefined}
                selectedSenderIds={selectedSenderIds}
                selectedSenderSummary={selectedSenderSummary}
                senderFilterOptions={senderFilterOptions}
                onClearSenderFilter={handleClearSenderFilter}
                onAdjustRelayLimit={relayLimit.openForMessage}
                t={t}
              />
            )}

            {previewMember && sessions && renderSlot && SessionProvider && (
              <GroupMemberPreview
                key={JSON.stringify([room.roomId, previewMember.memberId, previewTarget])}
                panelId={previewId}
                member={previewMember}
                target={previewTarget}
                sessions={sessions}
                offline={isGroupThreadTargetOffline(
                  previewMember,
                  room,
                  previewTarget,
                  workspacesSnapshot,
                  remotePeersByHostId,
                )}
                renderSlot={renderSlot}
                SessionProvider={SessionProvider}
                onCollapse={() => setPreview(null)}
                onJumpThread={handleJumpThread}
                t={t}
              />
            )}

            {hasInlineInteractionTray && (
              <GroupInteractionTray
                room={room}
                items={needsYouItems}
                sessionStatuses={sessionStatuses}
                workspacesSnapshot={workspacesSnapshot}
                peersByHostId={remotePeersByHostId}
                harnessLabelOf={harnessLabelOf}
                onJumpThread={handleJumpThread}
                t={t}
              />
            )}

            <GroupRelayLimitCard
              key={`relay-limit:${room.roomId}`}
              popup={relayLimit}
              room={room}
              groupStore={groupStore}
              t={t}
            />
            <GroupComposer
              key={`composer:${room.roomId}`}
              room={room}
              memberOrder={memberOrder}
              workspacesSnapshot={workspacesSnapshot}
              peersByHostId={remotePeersByHostId}
              draftStore={groupStore.composerDrafts}
              leaderMemberId={effectiveLeaderMemberId ?? null}
              replyFocusRequest={
                replyFocusRequest?.roomId === room.roomId ? replyFocusRequest : null
              }
              runningCount={liveTargets.length}
              runningMemberIds={runningMemberIds}
              stoppingAll={allTargetsStopping}
              willQueueForContent={willQueueForContent}
              queueDock={
                <GroupQueueDock
                  room={room}
                  pendingDeliveries={pendingDeliveries}
                  items={queueSnapshot.items}
                  dispatching={queueSnapshot.dispatching}
                  paused={queueSnapshot.paused}
                  remotePeerOffline={remotePeerOffline}
                  workspacesSnapshot={workspacesSnapshot}
                  peersByHostId={remotePeersByHostId}
                  editingId={queueSnapshot.editingId}
                  cancellingMemberIds={cancellingMemberIds}
                  sessionList={sessionList}
                  sessionStatuses={sessionStatuses}
                  recentlyAwakenedMemberIds={recentlyAwakenedMemberIds}
                  onCancelPendingMember={handleCancelPendingMember}
                  onCancelPendingMembers={handleCancelPendingMembers}
                  onResumeQueue={handleResumeQueue}
                  onStartEdit={handleStartQueueEdit}
                  onCancelEdit={handleCancelQueueEdit}
                  onSaveEdit={handleSaveQueueEdit}
                  onRemove={handleRemoveQueueItem}
                  onMove={handleMoveQueueItem}
                  onReorder={handleReorderQueue}
                  onRetry={handleRetryQueuedItem}
                  onSteer={handleSteer}
                  onJumpThread={handleJumpThread}
                  t={t}
                />
              }
              onStopAll={handleStopAll}
              onClearReply={handleClearReply}
              onRevealAnnotation={handleRevealAnnotation}
              onSend={handleSend}
              onChangePolicy={handleChangePolicy}
              voice={voice}
              voiceT={voiceT}
              t={t}
            />
          </div>

          {showSummaryIslandToggle && summaryIslandSections.length > 0 && (
            <FloatingSummaryIsland
              open={summaryIslandState.open}
              mode={islandLayout.mode}
              sections={summaryIslandSections}
              labels={summaryIslandLabels}
              layout={islandLayout}
              onOpenMemory={sharedMemorySupported ? handleOpenSharedMemory : undefined}
              onSelectUiCard={groupUiCards.onSelectUiCard}
              onOpenSubsession={handleJumpThread}
              onOpenChanges={handleOpenWorkspaceGit ?? handleOpenWorkspaceFiles}
              onRequestClose={handleCloseSummaryIslandOverlay}
              surface="group"
            />
          )}
        </div>

        <SummaryIslandUiCardPreviewModal
          uiCards={groupUiCards}
          roomId={room.roomId}
          hostId={room.remote?.hostId}
          t={t}
        />

        {sharedMemorySupported && fallbackMemoryOpen && (
          <GroupMemoryModal
            open={fallbackMemoryOpen}
            roomId={room.roomId}
            roomMemoryVersion={room.memoryVersion}
            roomMemoryMaxBytes={effectiveMemoryMaxBytes}
            canConfigureMaxBytes={canConfigureGroupSharedMemoryMaxBytes(room)}
            groupStore={groupStore}
            onClose={handleCloseFallbackMemory}
            onNotify={handleMemoryNotify}
            onJumpThread={handleJumpThread}
            onOpenExternalLink={externalLinks?.onOpenExternalLink}
            sessionCatalog={sessionCatalog}
            t={t}
          />
        )}
      </div>

      <GroupEditorModal
        open={addMemberOpen}
        mode="add-member"
        existingRoom={room}
        memberManagement={{
          memberOrder,
          groupStore,
          sessionStatuses,
          harnessLabelOf,
          effectiveLeaderMemberId: effectiveLeaderMemberId ?? undefined,
          memberSidebarVisibilitySupported: canToggleMemberSidebarVisibility(
            room,
            supportsMemberSidebarVisibility,
          ),
          reconnectingPeerIds,
          onReconnectPeer: reconnectPeer,
          onJumpMemberThread: handleJumpMemberFromModal,
          onRequestRemoveMember: handleRequestRemoveMember,
          onRequestResetAllMembers: handleRequestResetAllMembers,
        }}
        rolesStore={rolesStore}
        loadRoles={loadRoles}
        harnessCatalog={harnessCatalog}
        workspacesList={workspacesList}
        sessionsList={sessionsList}
        searchSessions={searchSessions}
        loadSessionSummary={loadSessionSummary}
        loadMoreSessions={loadMoreSessions}
        onAddMembers={handleAddMembers}
        onClose={handleCloseAddMember}
        t={t}
      />

      <GroupMemberActionModals
        roomId={room.roomId}
        groupStore={groupStore}
        removingMember={removingMember}
        onCloseRemoveMember={() => setRemovingMember(null)}
        resetAllOpen={resetAllRoomId === room.roomId}
        onCloseResetAll={() => setResetAllRoomId(null)}
        t={t}
      />
    </div>
  );
}
