/** Main-column Multi-Harness Group Chat panel (`GROUP_CHAT_PANEL_ID = "codexhost-group-chat"`). */
import {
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
  resolveGroupMemoryMaxBytes,
  resolveGroupRoomMode,
  type AgentRole,
  type GroupCreateMemberInput,
  type GroupMessage,
  type GroupRoom,
  type GroupsUpdateParams,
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
import type { GitWorkbenchStore } from "../git/git-store.ts";
import {
  FloatingSummaryIsland,
  type FloatingSummaryIslandLabels,
} from "../summary-island/FloatingSummaryIsland.tsx";
import {
  buildSummaryIslandSections,
  computeSummaryIslandLayout,
  deriveGitChangesSummary,
  resolveSummaryIslandState,
  summaryIslandPreferenceStore,
  type SummaryIslandLayout,
} from "../summary-island/model.ts";
import { useGitSummaryStatus } from "../summary-island/useGitSummaryStatus.ts";
import type { VoiceInput } from "../voice-input.ts";
import {
  canAccessGroupSharedMemory,
  canConfigureGroupSharedMemoryMaxBytes,
  deriveMemberRuntimeStatus,
  deriveRoomDelegatedThreads,
  deriveRoomNeedsYou,
  isRemoteGroupPeerOffline,
  visibleRoomMembers,
} from "./derive.ts";
import { resolveGroupWorkspaceSessionId } from "./open-file.ts";
import { GroupChatHeader } from "./GroupChatHeader.tsx";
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
import {
  GroupTimeline,
  type GroupOpenFileHandler,
  type GroupRevealAnnotationRequest,
} from "./GroupTimeline.tsx";
import {
  GroupLiveObserver,
  inspectSessionLatestTurn,
  type GroupLiveObserverTarget,
  type GroupLiveStopToken,
} from "./live-observer.ts";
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
import type { GroupStore } from "./store.ts";
import css from "./GroupChatPage.module.css";

export interface GroupChatPageFace {
  readonly groupStore: GroupStore;
  readonly sessions?: ISessions | undefined;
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
  readonly gitStore?: GitWorkbenchStore | undefined;
  readonly sharedMemoryActive?: HostObservable<boolean> | undefined;
  readonly openSharedMemory?: ((roomId: string) => Promise<boolean> | boolean) | undefined;
  readonly hideLocalFileActions?: boolean | undefined;
  readonly voice?: VoiceInput | undefined;
  readonly voiceT?: TranslateNS<"codexhostImport"> | undefined;
}

export type GroupChatPageProps = GroupChatPageFace & PropsLocale<"codexhostGroups">;

const noopUnsubscribe = (): void => {};
const STOP_PENDING_TIMEOUT_MS = 8_000;
const EMPTY_MESSAGES: readonly GroupMessage[] = [];

function sameLiveTarget(a: GroupLiveObserverTarget, b: GroupLiveObserverTarget): boolean {
  return (
    a.status === b.status &&
    a.pendingKind === b.pendingKind &&
    a.member.memberId === b.member.memberId &&
    a.member.threadId === b.member.threadId &&
    a.member.displayName === b.member.displayName &&
    a.member.harnessId === b.member.harnessId &&
    a.member.roleSlug === b.member.roleSlug &&
    a.member.roleSnapshot?.name === b.member.roleSnapshot?.name &&
    a.member.roleSnapshot?.accentColor === b.member.roleSnapshot?.accentColor &&
    JSON.stringify(a.member.roleSnapshot?.avatar) === JSON.stringify(b.member.roleSnapshot?.avatar)
  );
}

function sameLiveTargetList(
  prev: readonly GroupLiveObserverTarget[],
  next: readonly GroupLiveObserverTarget[],
): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!sameLiveTarget(prev[i]!, next[i]!)) return false;
  }
  return true;
}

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
  groupStore,
  sessions,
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
  supportsMemberSidebarVisibility,
  openFile,
  workspaceSidebarExpanded,
  openWorkspaceSidebar,
  openWorkspaceGit,
  gitStore,
  sharedMemoryActive,
  openSharedMemory,
  hideLocalFileActions,
  voice,
  voiceT,
  t,
}: GroupChatPageProps): ReactNode {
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
  const [fallbackMemoryOpen, setFallbackMemoryOpen] = useState(false);
  const [focusedMemberId, setFocusedMemberId] = useState<string | null>(null);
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
  const pageRef = useCallback((el: HTMLDivElement | null): void => {
    applyInitialGroupPageWidths(el);
  }, []);

  const activeRoomId = state.activeRoomId ?? state.rooms[0]?.roomId ?? null;
  const prevLoadedRoomIdRef = useRef<string | null>(activeRoomId);
  mountedRoomIdRef.current = activeRoomId;
  const room =
    activeRoomId === null ? undefined : state.rooms.find((item) => item.roomId === activeRoomId);
  const roomRef = useRef<GroupRoom | undefined>(room);
  roomRef.current = room;
  const stoppingMemberIdsRef = useRef(stoppingMemberIds);
  stoppingMemberIdsRef.current = stoppingMemberIds;
  const translateRef = useRef(t);
  translateRef.current = t;
  const messages =
    room === undefined ? EMPTY_MESSAGES : (state.messagesByRoom[room.roomId] ?? EMPTY_MESSAGES);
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
    if (prevLoadedRoomIdRef.current !== activeRoomId) {
      prevLoadedRoomIdRef.current = activeRoomId;
      setFocusedMemberId(null);
      setReplyFocusRequest(null);
      setRevealAnnotationRequest(null);
      setAddMemberOpen(false);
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
    const pageRoot = pageMainEl.closest<HTMLElement>("[data-group-chat-page]");
    const measure = (): void => {
      const userWidthRaw = pageMainEl.style.getPropertyValue("--dsh-chat-user-width").trim();
      const parsedUserWidth = Number.parseFloat(userWidthRaw);
      let chatWidth: number | undefined;
      if (Number.isFinite(parsedUserWidth) && parsedUserWidth > 0) {
        chatWidth = parsedUserWidth;
      } else if (pageRoot !== null) {
        const rootColumnRaw = pageRoot.style
          .getPropertyValue("--dsh-conversation-column-width")
          .trim();
        const rootColumn = Number.parseFloat(rootColumnRaw);
        if (Number.isFinite(rootColumn) && rootColumn > 0) {
          const rawChatWidth = getComputedStyle(pageRoot)
            .getPropertyValue("--dsh-chat-content-width")
            .trim();
          const parsedChatWidth = Number.parseFloat(rawChatWidth);
          if (Number.isFinite(parsedChatWidth) && parsedChatWidth > 0) {
            chatWidth = parsedChatWidth;
          }
        }
      }
      const next = computeSummaryIslandLayout(pageMainEl.clientWidth, chatWidth);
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
      if (pageRoot !== null) {
        mutationObserver.observe(pageRoot, { attributes: true, attributeFilter: ["style"] });
      }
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
        : deriveRoomDelegatedThreads(room, sessionList, sessionStatuses),
    [room, sessionList, sessionStatuses],
  );

  const gitBackingSessionId = useMemo(() => {
    if (room === undefined || room.remote !== undefined) return undefined;
    return resolveGroupWorkspaceSessionId(room, (sid) => sessionList.byId[sid]?.cwd);
  }, [room, sessionList]);

  const { state: gitState, changeCount: gitChangeCount } = useGitSummaryStatus({
    gitStore,
    sessionId: gitBackingSessionId,
    enabled: shouldHydrateIsland && gitBackingSessionId !== undefined,
    refreshToken: room?.updatedAt,
  });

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
    return buildSummaryIslandSections({
      order: ["memory", "subsessions", "changes"],
      memory,
      subsessions: delegatedThreads?.items,
      changes,
    });
  }, [
    room,
    memoryPreviewByRoom,
    roomSharedMemorySupported,
    gitState,
    gitChangeCount,
    delegatedThreads,
  ]);

  const summaryIslandLabels = useMemo<FloatingSummaryIslandLabels>(
    () => ({
      regionLabel: t("summaryIsland.regionLabel"),
      memoryTitle: t("summaryIsland.memoryTitle"),
      memoryEmpty: t("summaryIsland.memoryEmpty"),
      subsessionsTitle: t("summaryIsland.subsessionsTitle"),
      subsessionRunning: t("summaryIsland.subsessionRunning"),
      subsessionNeedsYou: t("summaryIsland.subsessionNeedsYou"),
      changesTitle: t("summaryIsland.changesTitle"),
      formatChangesCount: (count) =>
        t(count === 1 ? "summaryIsland.changesCountOne" : "summaryIsland.changesCount", {
          count: String(count),
        }),
    }),
    [t],
  );

  const showSummaryIslandToggle = islandSpaceAvailable && summaryIslandSections.length > 0;
  const summaryIslandState = resolveSummaryIslandState(
    islandLayout,
    summaryIslandOpen,
    summaryIslandOverlayOpen,
    !showSummaryIslandToggle,
  );
  const pageBodyStyle = useMemo<CSSProperties | undefined>(
    () =>
      summaryIslandState.activeShiftReserve > 0
        ? ({
            "--dsh-summary-island-reserve": `${summaryIslandState.activeShiftReserve}px`,
          } as CSSProperties)
        : undefined,
    [summaryIslandState.activeShiftReserve],
  );

  const handleLoadEarlier = useCallback(() => {
    const currentRoomId = roomRef.current?.roomId;
    if (currentRoomId !== undefined) {
      void groupStore.loadOlderMessages(currentRoomId).catch(() => undefined);
    }
  }, [groupStore]);

  const handleJumpThread = useCallback(
    (threadId: string) => {
      const currentRoomId = roomRef.current?.roomId;
      if (currentRoomId !== undefined) {
        groupStore.jumpToMemberThread(currentRoomId, threadId);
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

  const handleSend = useCallback(
    async (payload: GroupComposerSendPayload): Promise<void> => {
      const currentRoomId = payload.roomId ?? roomRef.current?.roomId;
      if (currentRoomId === undefined) return;
      await groupStore.postMessage({
        roomId: currentRoomId,
        content: payload.content,
        ...(payload.attachments?.length ? { attachments: payload.attachments } : {}),
        ...(payload.replyToSeq === undefined ? {} : { replyToSeq: payload.replyToSeq }),
        ...(payload.freshContext === true ? { freshContext: true } : {}),
        ...(payload.targetMemberIds?.length
          ? { targetMemberIds: [...payload.targetMemberIds] }
          : {}),
      });
    },
    [groupStore],
  );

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
      sessions === undefined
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
    [sessions, liveObserver, clearStoppingTimer],
  );

  const handleRetryStopRoom = useCallback((): void => {
    const targetRoomId = roomRef.current?.roomId;
    if (targetRoomId === undefined) return;
    const attemptSeq = ++stopRoomAttemptSeqRef.current;
    setStoppingRoomId(targetRoomId);
    void groupStore
      .stopRoom(targetRoomId, { cancelActiveTurns: true })
      .catch(() => undefined)
      .finally(() => {
        if (stopRoomAttemptSeqRef.current === attemptSeq) {
          setStoppingRoomId((prev) => (prev === targetRoomId ? null : prev));
        }
      });
  }, [groupStore]);

  const handleStopAll = useMemo(
    () =>
      sessions === undefined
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
            const unknownTurnMemberIds: string[] = [];
            const targetsToCancel: Array<{
              readonly memberId: string;
              readonly threadId: string;
              readonly capturedTurnKey: string;
            }> = [];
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
                unknownTurnMemberIds.push(target.member.memberId);
              }
            }
            setStoppingRoomId(roomAtStart);
            if (targetsToCancel.length > 0) {
              setStoppingMemberIds((prev) => {
                const next = new Set(prev);
                for (const target of targetsToCancel) next.add(target.memberId);
                return next;
              });
            }
            // Wait for `codexhost/groups/stop` (with atomic server-side turn cancellation) to settle
            // so queued wakes cannot launch on `threadIdle` before the host pauses relays and clears wakes.
            const stopRoomResultPromise = groupStore
              .stopRoomDetailed(roomAtStart, { cancelActiveTurns: true })
              .then((result) => ({ ok: true as const, result }))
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
              const serverCancelledSet =
                stopOutcome.ok && stopOutcome.result.cancelledMemberIds !== undefined
                  ? new Set(stopOutcome.result.cancelledMemberIds)
                  : null;

              for (const target of targetsToCancel) {
                if (serverCancelledSet?.has(target.memberId) === true) {
                  if (mountedRoomIdRef.current === roomAtStart) {
                    liveObserver.suppressGrace(target.memberId, {
                      roomId: roomAtStart,
                      threadId: target.threadId,
                      turnKey: target.capturedTurnKey,
                    });
                    setStoppingMemberIds((prev) => {
                      if (!prev.has(target.memberId)) return prev;
                      const next = new Set(prev);
                      next.delete(target.memberId);
                      return next;
                    });
                  }
                  continue;
                }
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
                    .using(target.threadId as SessionId, { source: "groupLivePreview" }, (ref) => {
                      const latestTurn = inspectSessionLatestTurn(ref);
                      if (
                        latestTurn === null ||
                        latestTurn.closed ||
                        latestTurn.turnKey !== target.capturedTurnKey
                      ) {
                        return { ok: false as const };
                      }
                      return ref.binding.session.cancel();
                    })
                    .catch(() => undefined);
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
              const localCancelTargetIds = new Set(targetsToCancel.map((item) => item.memberId));
              const uncancelledUnknownMembers = unknownTurnMemberIds.filter(
                (memberId) => serverCancelledSet?.has(memberId) !== true,
              );
              const serverFailedUnhandled =
                stopOutcome.ok && stopOutcome.result.cancelFailedMemberIds !== undefined
                  ? stopOutcome.result.cancelFailedMemberIds.filter(
                      (memberId) => !localCancelTargetIds.has(memberId),
                    )
                  : [];
              if (uncancelledUnknownMembers.length > 0 || serverFailedUnhandled.length > 0) {
                notices.push(translateRef.current("stopRoom.unknownTurnSkipped"));
              }
              if (notices.length > 0) {
                groupStore.showNotice(notices.join(" "));
              }
            });
          },
    [sessions, handleStopMember, liveObserver, groupStore],
  );

  if (room === undefined) {
    const loading = state.listStatus === "idle" || state.listStatus === "loading";
    const listError = state.listStatus === "error" ? state.listError : null;
    return (
      <div className={css.page} data-group-chat-page="">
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
  const loadingRoom = state.loadingRoomId === room.roomId && messages.length === 0;
  const loadingOlder = state.loadingOlderRoomId === room.roomId;
  const timelineVisible = !(state.roomError !== null && messages.length === 0) && !loadingRoom;
  const isWorkbench = resolveGroupRoomMode(room) === "workbench";
  const effectiveLeaderMemberId =
    state.pendingLeaderByRoom[room.roomId] !== undefined
      ? state.pendingLeaderByRoom[room.roomId]!
      : (room.leaderMemberId ?? null);
  const focusedMember =
    isWorkbench && focusedMemberId !== null
      ? room.members.find((m) => m.memberId === focusedMemberId && m.status !== "removed")
      : undefined;
  const hasLiveEntries =
    liveMeta.roomId === room.roomId &&
    (focusedMember === undefined && selectedSenderIds.size === 0
      ? liveMeta.hasEntries
      : liveMeta.entryMemberIds.some(
          (id) =>
            (selectedSenderIds.size === 0 || selectedSenderIds.has(id)) &&
            (focusedMember === undefined || id === focusedMember.memberId),
        ));
  const needsYouItems = deriveRoomNeedsYou(room, sessionList, sessionStatuses);
  const rawLiveNeedsYouMemberIds =
    liveMeta.roomId === room.roomId ? liveMeta.needsYouMemberIds : [];
  // When sender filter or Workbench seat focus restricts GroupLiveStack to a subset of seats,
  // keep top Needs You banners visible for other blocked seats so they are never hidden.
  const visibleLiveNeedsYouMemberIds = new Set(
    rawLiveNeedsYouMemberIds.filter(
      (id) =>
        (selectedSenderIds.size === 0 || selectedSenderIds.has(id)) &&
        (focusedMember === undefined || id === focusedMember.memberId),
    ),
  );
  const topNeedsYouItems =
    timelineVisible && followingTail
      ? needsYouItems.filter((item) => !visibleLiveNeedsYouMemberIds.has(item.member.memberId))
      : needsYouItems;

  const stopRoomError = state.stopErrorByRoom[room.roomId] ?? null;
  const allTargetsStopping =
    stoppingRoomId === room.roomId ||
    (liveTargets.length > 0 &&
      liveTargets.every((target) => stoppingMemberIds.has(target.member.memberId)));

  const sharedMemorySupported = canAccessGroupSharedMemory(room);
  const remotePeerOffline = isRemoteGroupPeerOffline(room, workspacesSnapshot);
  const effectiveSharedMemoryActive = isSharedMemorySidebarActive || fallbackMemoryOpen;
  const effectiveMemoryMaxBytes = resolveGroupMemoryMaxBytes(room);
  const displayedMessages =
    focusedMember === undefined
      ? messages
      : messages.filter((msg) => {
          if (msg.senderType === "system") {
            return (
              msg.targetMemberIds === undefined ||
              msg.targetMemberIds.length === 0 ||
              msg.targetMemberIds.includes(focusedMember.memberId)
            );
          }
          return (
            msg.senderMemberId === focusedMember.memberId ||
            msg.mentionAll === true ||
            msg.targetMemberIds?.includes(focusedMember.memberId) === true ||
            msg.mentionedMemberIds.includes(focusedMember.memberId)
          );
        });

  return (
    <div ref={pageRef} className={css.page} data-group-chat-page={room.roomId}>
      <div className={css.pageSplit}>
        <div ref={setPageMainEl} className={css.pageMain}>
          <GroupChatHeader
            room={room}
            sessionList={sessionList}
            sessionStatuses={sessionStatuses}
            groupStore={groupStore}
            harnessLabelOf={harnessLabelOf}
            remotePeerOffline={remotePeerOffline}
            onOpenAddMember={handleOpenAddMember}
            loadModelCatalog={loadModelCatalog}
            onHandoffMember={handoffMember}
            supportsMemberSidebarVisibility={supportsMemberSidebarVisibility}
            workspaceSidebarExpanded={isWorkspaceSidebarExpanded}
            onToggleWorkspaceSidebar={handleToggleWorkspaceSidebar}
            onOpenWorkspaceFiles={handleOpenWorkspaceFiles}
            sharedMemoryActive={effectiveSharedMemoryActive}
            onOpenSharedMemory={handleOpenSharedMemory}
            focusedMemberId={focusedMember?.memberId ?? null}
            onFocusMemberChange={isWorkbench ? setFocusedMemberId : undefined}
            showSummaryIslandToggle={showSummaryIslandToggle}
            summaryIslandOpen={summaryIslandState.open}
            onToggleSummaryIsland={handleToggleSummaryIsland}
            senderFilterOptions={senderFilterOptions}
            selectedSenderIds={selectedSenderIds}
            selectedSenderSummary={selectedSenderSummary}
            onToggleSenderFilter={handleToggleSenderFilter}
            onClearSenderFilter={handleClearSenderFilter}
            t={t}
          />

          {focusedMember !== undefined && (
            <div className={css.seatFilterBar} data-workbench-seat-filter={focusedMember.memberId}>
              <div className={css.seatFilterInner}>
                <span className={css.seatFilterLabel}>
                  <MemberAvatar member={focusedMember} size={18} />
                  <span>{t("workbench.filterBanner", { name: focusedMember.displayName })}</span>
                </span>
                <div className={css.seatFilterActions}>
                  <button
                    type="button"
                    className={css.seatFilterThreadBtn}
                    onClick={() => handleJumpThread(focusedMember.threadId)}
                  >
                    {t("workbench.seatOpenThread")} ↗
                  </button>
                  <button
                    type="button"
                    className={css.seatFilterClearBtn}
                    data-workbench-exit-member-chat=""
                    onClick={() => setFocusedMemberId(null)}
                  >
                    {t("workbench.filterSeatClear")}
                  </button>
                </div>
              </div>
            </div>
          )}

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

          <div ref={bodyRef} className={css.pageBody} style={pageBodyStyle}>
            <GroupWidthControls containerRef={bodyRef} />
            {state.roomError !== null && messages.length === 0 ? (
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
                room={room}
                messages={displayedMessages}
                allMessages={messages}
                focusedMemberId={focusedMember?.memberId ?? null}
                collapseInternalDelegations={isWorkbench && focusedMember === undefined}
                hasMore={hasMore}
                loadingOlder={loadingOlder}
                liveObserver={liveObserver}
                hasLiveEntries={hasLiveEntries}
                harnessLabelOf={harnessLabelOf}
                cwdOfThread={cwdOfThread}
                groupStore={groupStore}
                revealAnnotationRequest={
                  revealAnnotationRequest?.roomId === room.roomId ? revealAnnotationRequest : null
                }
                onLoadEarlier={handleLoadEarlier}
                onFocusMember={isWorkbench ? setFocusedMemberId : undefined}
                onJumpThread={handleJumpThread}
                onStopMember={handleStopMember}
                stoppingMemberIds={stoppingMemberIds}
                onReply={handleReply}
                onFollowingTailChange={setFollowingTail}
                onOpenFile={openFile}
                hideLocalFileActions={hideLocalFileActions ?? room.remote !== undefined}
                selectedSenderIds={selectedSenderIds}
                selectedSenderSummary={selectedSenderSummary}
                onClearSenderFilter={handleClearSenderFilter}
                t={t}
              />
            )}

            <GroupComposer
              key={room.roomId}
              room={room}
              draftStore={groupStore.composerDrafts}
              leaderMemberId={effectiveLeaderMemberId}
              focusedMember={focusedMember}
              replyFocusRequest={
                replyFocusRequest?.roomId === room.roomId ? replyFocusRequest : null
              }
              runningCount={liveTargets.length}
              stoppingAll={allTargetsStopping}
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

          {showSummaryIslandToggle && (
            <FloatingSummaryIsland
              open={summaryIslandState.open}
              mode={islandLayout.mode}
              sections={summaryIslandSections}
              labels={summaryIslandLabels}
              layout={islandLayout}
              onOpenMemory={sharedMemorySupported ? handleOpenSharedMemory : undefined}
              onOpenSubsession={handleJumpThread}
              onOpenChanges={handleOpenWorkspaceGit ?? handleOpenWorkspaceFiles}
              onRequestClose={handleCloseSummaryIslandOverlay}
              surface="group"
            />
          )}
        </div>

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
            t={t}
          />
        )}
      </div>

      <GroupEditorModal
        open={addMemberOpen}
        mode="add-member"
        existingRoom={room}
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
    </div>
  );
}
