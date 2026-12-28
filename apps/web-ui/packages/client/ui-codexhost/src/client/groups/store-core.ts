/**
 * Shared client store for Multi-Harness Group Chat rooms, messages, modal overlays,
 * and lightweight `returnToGroupRoomId` navigation memory.
 */
import {
  createSnapshotStore,
  scopeRelayV2StorageKey,
  type SnapshotStore,
} from "@deepseek-ai/dsh-client-store";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  SidebarGroupListStatus,
  SidebarGroupRoomItem,
} from "@deepseek-ai/dsh-client-ui-workspace/client";
import { formerThreadIdsAfterRebind } from "@codexhost/shared-contracts/group-chat";
import type {
  GroupMessage,
  GroupRoom,
  GroupsAddMemberParams,
  GroupsCancelWakeParams,
  GroupsSteerWakeParams,
  GroupsSteerWakeResult,
  GroupsCreateParams,
  GroupsPostMessageParams,
  GroupsPostMessageResult,
  GroupsReadMemoryResult,
  GroupsRebindMemberParams,
  GroupsRebindMemberResult,
  GroupsResetMemberParams,
  GroupsResetMemberResult,
  GroupsResetMembersResult,
  GroupsUpdateMemberParams,
  GroupsUpdateMemoryParams,
  GroupsUpdateMemoryResult,
  GroupsUpdateParams,
  HarnessId,
  ThreadHandoffReboundGroup,
} from "@codexhost/shared-contracts";
import { resolveGroupMaxAgentHops } from "@codexhost/shared-contracts";
import { GroupRequestError, groupsApi } from "./api.ts";
import type { GroupComposerDraftStore, GroupDraftAnnotationInput } from "./composer-drafts.ts";
import { mergeSteerReceiptsForSeq, type GroupSteerReceiptRecord } from "./group-system-notice.ts";
import {
  canCopyGroupConfiguration,
  deriveSessionGroupPrefixes,
  deriveSidebarGroupRooms,
  roomTimestampMs,
  type SessionGroupPrefixInfo,
} from "./derive.ts";
export type { SessionGroupPrefixInfo } from "./derive.ts";
import type { GroupMessageQueueStore } from "./message-queue.ts";
import type { LatestLeaderQueue, RoomLeaderQueueState } from "./reply-target.ts";

export interface GroupCreateSeed {
  readonly title: string;
  readonly defaultCwd: string;
  readonly leaderIndex: number;
  readonly lightweightMode: boolean;
  readonly unmentionedPolicy: GroupRoom["unmentionedPolicy"];
  readonly allowAgentMentions: boolean;
  readonly maxAgentHops: number;
  readonly members: readonly Pick<
    GroupRoom["members"][number],
    "displayName" | "harnessId" | "roleSlug" | "roleSnapshot"
  >[];
}

function copyGroupConfiguration(room: GroupRoom): GroupCreateSeed {
  const members = room.members.filter((member) => member.status !== "removed");
  return {
    title: room.title,
    defaultCwd: room.projectlessWorkspace ? "" : room.defaultCwd,
    leaderIndex: members.findIndex((member) => member.memberId === room.leaderMemberId),
    lightweightMode: room.lightweightMode === true,
    unmentionedPolicy: room.unmentionedPolicy,
    allowAgentMentions: room.allowAgentMentions,
    maxAgentHops: resolveGroupMaxAgentHops(room),
    members: members.map(({ displayName, harnessId, roleSlug, roleSnapshot }) => ({
      displayName,
      harnessId,
      ...(roleSlug ? { roleSlug } : {}),
      ...(roleSnapshot ? { roleSnapshot } : {}),
    })),
  };
}

const MESSAGE_PAGE_LIMIT = 80;
const MAX_RETAINED_TAIL_MESSAGES = 200;
const TRIM_TAIL_TRIGGER_MESSAGES = 240;
const MAX_CACHED_INACTIVE_MESSAGE_ROOMS = 6;
const GROUPS_CHANGED_COALESCE_MS = 50;
const LAST_READ_STORAGE_KEY = "codexhost.groups.lastReadSeq.v1";
const SHOW_IN_SIDEBAR_STORAGE_KEY = "codexhost.groups.showInSidebar.v1";
const COMPOSER_DRAFTS_STORAGE_KEY = "codexhost.groups.composerDrafts.v1";
const WAKE_SUPPRESS_TTL_MS = 30 * 60_000;
const REPLY_SUPPRESS_GRACE_MS = 15_000;

function clearPersistedRoomComposerDraft(roomId: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    const key = scopeRelayV2StorageKey(COMPOSER_DRAFTS_STORAGE_KEY);
    const raw = localStorage.getItem(key);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    const record = parsed as Record<string, unknown>;
    if (!Object.hasOwn(record, roomId)) return;
    delete record[roomId];
    if (Object.keys(record).length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(record));
    }
  } catch {
    /* ignore storage quota or private mode errors */
  }
}

function readPersistedShowInSidebar(): boolean {
  try {
    if (typeof window === "undefined") return true;
    const raw = window.localStorage.getItem(SHOW_IN_SIDEBAR_STORAGE_KEY);
    if (raw === "false" || raw === "0") return false;
    return true;
  } catch {
    return true;
  }
}

function writePersistedShowInSidebar(visible: boolean): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(SHOW_IN_SIDEBAR_STORAGE_KEY, visible ? "true" : "false");
  } catch {
    /* ignore storage quota or private mode errors */
  }
}

function readPersistedLastReadSeq(): Record<string, number> {
  try {
    if (typeof window === "undefined") return {};
    const raw = window.localStorage.getItem(scopeRelayV2StorageKey(LAST_READ_STORAGE_KEY));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const result: Record<string, number> = {};
    for (const [roomId, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        result[roomId] = Math.floor(value);
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writePersistedLastReadSeq(map: Readonly<Record<string, number>>): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(scopeRelayV2StorageKey(LAST_READ_STORAGE_KEY), JSON.stringify(map));
  } catch {
    /* ignore storage quota or private mode errors */
  }
}

export interface GroupLeaderUpdateError {
  readonly seq: number;
  readonly message: string;
}

export interface GroupStoreState {
  readonly rooms: readonly GroupRoom[];
  readonly listStatus: "idle" | "loading" | "ready" | "error";
  readonly listError: string | null;
  readonly failedHostIds: readonly string[];
  readonly activeRoomId: string | null;
  readonly lastReadSeqByRoom: Readonly<Record<string, number>>;
  readonly messagesByRoom: Readonly<Record<string, readonly GroupMessage[]>>;
  readonly steerReceiptsByRoom: Readonly<
    Record<string, Readonly<Record<number, readonly GroupSteerReceiptRecord[]>>>
  >;
  readonly hasMoreByRoom: Readonly<Record<string, boolean>>;
  readonly loadingRoomIds: readonly string[];
  readonly loadingOlderRoomId: string | null;
  readonly roomError: string | null;
  readonly stopErrorByRoom: Readonly<Record<string, string>>;
  /** Optimistic per-room leader choice while a save is in-flight or queued (`null` = off). */
  readonly pendingLeaderByRoom: Readonly<Record<string, string | null>>;
  /** Latest settled leader-save error per room, retained until a new selection or retry clears it. */
  readonly leaderErrorByRoom: Readonly<Record<string, GroupLeaderUpdateError>>;
  /** Lightweight navigation memory: set when jumping from a group to a member's native Thread. */
  readonly returnToGroupRoomId: string | null;
  readonly returnToGroupThreadId: string | null;
  /** Session-scoped dismissed return banners (`${roomId}:${threadId}`). */
  readonly dismissedReturnKeys: readonly string[];
  /** Overlay modals driven from sidebar rows or group page header. */
  readonly createModalOpen: boolean;
  readonly createSeed: GroupCreateSeed | null;
  readonly renameRoomId: string | null;
  readonly deleteRoomId: string | null;
  /** True while dissolve-triggered member archival is in flight so LazyGroupOverlays stays mounted. */
  readonly deleteArchiving: boolean;
  /** Whether Group Chats are shown in the sidebar (togglable from sidebar or Settings -> Appearance). */
  readonly showInSidebar: boolean;
  /** Monotonic sequence for the one-shot "Hidden, re-enable in Settings" toast. */
  readonly hideToastSeq: number | null;
  /** Shell-overlay notice toast that survives main-panel unmount (e.g. thread jumps). */
  readonly noticeToast: {
    readonly seq: number;
    readonly text: string;
    readonly holdMs?: number | undefined;
  } | null;
}

export interface GroupSidebarMetaSnapshot {
  readonly rooms: readonly GroupRoom[];
  readonly showInSidebar: boolean;
  readonly listStatus: "idle" | "loading" | "ready" | "error";
  readonly listError: string | null;
  readonly failedHostIds: readonly string[];
  readonly activeRoomId: string | null;
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameJsonValue(a[i], b[i])) return false;
    }
    return true;
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  const bKeys = Object.keys(bRecord);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(bRecord, key)) return false;
    if (!sameJsonValue(aRecord[key], bRecord[key])) return false;
  }
  return true;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameRoomArrayRefs(a: readonly GroupRoom[], b: readonly GroupRoom[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameMessageList(
  prev: readonly GroupMessage[] | undefined,
  next: readonly GroupMessage[],
): boolean {
  if (prev === next) return true;
  if (prev === undefined || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a !== b &&
      (a.seq !== b.seq ||
        a.messageId !== b.messageId ||
        a.content !== b.content ||
        a.durationMs !== b.durationMs ||
        a.senderName !== b.senderName ||
        !sameJsonValue(a.attachments, b.attachments))
    ) {
      return false;
    }
  }
  return true;
}

function sortRooms(rooms: readonly GroupRoom[]): GroupRoom[] {
  return [...rooms].sort((left, right) => {
    const diff = roomTimestampMs(right.updatedAt) - roomTimestampMs(left.updatedAt);
    if (diff !== 0) return diff;
    return left.roomId.localeCompare(right.roomId);
  });
}

function mergeMessages(
  existing: readonly GroupMessage[] | undefined,
  incoming: readonly GroupMessage[],
): GroupMessage[] {
  const bySeq = new Map<number, GroupMessage>();
  for (const msg of existing ?? []) bySeq.set(msg.seq, msg);
  for (const msg of incoming) {
    const prev = bySeq.get(msg.seq);
    if (prev !== undefined && sameJsonValue(prev, msg)) continue;
    bySeq.set(msg.seq, msg);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

export function mergeRoomSnapshot(existing: GroupRoom | undefined, incoming: GroupRoom): GroupRoom {
  if (existing === undefined) return incoming;
  const incomingOlderCore =
    incoming.lastSeq < existing.lastSeq ||
    incoming.rosterVersion < existing.rosterVersion ||
    incoming.humanEpoch < existing.humanEpoch;
  if (incomingOlderCore) {
    if (incoming.memoryVersion > existing.memoryVersion) {
      return {
        ...existing,
        memoryVersion: incoming.memoryVersion,
        updatedAt:
          roomTimestampMs(incoming.updatedAt) > roomTimestampMs(existing.updatedAt)
            ? incoming.updatedAt
            : existing.updatedAt,
      };
    }
    return existing;
  }
  const resolved =
    incoming.memoryVersion < existing.memoryVersion
      ? {
          ...incoming,
          memoryVersion: existing.memoryVersion,
        }
      : incoming;
  return sameJsonValue(existing, resolved) ? existing : resolved;
}

export interface GroupScrollState {
  readonly scrollTop: number;
  readonly followingTail: boolean;
  readonly anchorSeq?: number | undefined;
  readonly anchorOffsetTop?: number | undefined;
  readonly anchorKey?: string | undefined;
  readonly offsetInRow?: number | undefined;
}

export interface GroupStoreCallbacks {
  readonly selectGroupPanel: () => void;
  readonly closeGroupPanelIfActive: () => void;
  readonly openNativeThread: (threadId: string) => void;
  readonly isGroupPanelActive: () => boolean;
  readonly markMemberSessionsRead: (threadIds: readonly string[]) => void;
  readonly onShowInSidebarChange?: (visible: boolean) => void;
}

export interface GroupChatRuntime {
  readonly composerDrafts: GroupComposerDraftStore;
  readonly messageQueue: GroupMessageQueueStore;
  readonly leaderQueue: LatestLeaderQueue;
}

export type GroupChatRuntimeFactory = (hooks: {
  readonly onLeaderStateChange: (roomId: string, state: RoomLeaderQueueState) => void;
}) => GroupChatRuntime;

export function effectiveActiveRoomId(
  state: Pick<GroupStoreState, "activeRoomId" | "rooms">,
  rooms: readonly GroupRoom[] = state.rooms,
): string | null {
  if (state.activeRoomId !== null) return state.activeRoomId;
  return rooms[0]?.roomId ?? null;
}

export class GroupStoreCore {
  readonly store: SnapshotStore<GroupStoreState> = createSnapshotStore<GroupStoreState>({
    rooms: [],
    listStatus: "idle",
    listError: null,
    failedHostIds: [],
    activeRoomId: null,
    lastReadSeqByRoom: readPersistedLastReadSeq(),
    messagesByRoom: {},
    steerReceiptsByRoom: {},
    hasMoreByRoom: {},
    loadingRoomIds: [],
    loadingOlderRoomId: null,
    roomError: null,
    stopErrorByRoom: {},
    pendingLeaderByRoom: {},
    leaderErrorByRoom: {},
    returnToGroupRoomId: null,
    returnToGroupThreadId: null,
    dismissedReturnKeys: [],
    createModalOpen: false,
    createSeed: null,
    renameRoomId: null,
    deleteRoomId: null,
    deleteArchiving: false,
    showInSidebar: readPersistedShowInSidebar(),
    hideToastSeq: null,
    noticeToast: null,
  });

  readonly sidebarRooms: SnapshotStore<readonly SidebarGroupRoomItem[]> = createSnapshotStore<
    readonly SidebarGroupRoomItem[]
  >([]);
  readonly sidebarStatus: SnapshotStore<SidebarGroupListStatus> =
    createSnapshotStore<SidebarGroupListStatus>({
      loading: false,
      listError: false,
      failedHostIds: [],
    });
  readonly sidebarMeta: SnapshotStore<GroupSidebarMetaSnapshot> =
    createSnapshotStore<GroupSidebarMetaSnapshot>({
      rooms: [],
      showInSidebar: readPersistedShowInSidebar(),
      listStatus: "idle",
      listError: null,
      failedHostIds: [],
      activeRoomId: null,
    });
  readonly memberPrefixes: SnapshotStore<ReadonlyMap<string, SessionGroupPrefixInfo>> =
    createSnapshotStore<ReadonlyMap<string, SessionGroupPrefixInfo>>(new Map());
  private chatRuntime: GroupChatRuntime | null = null;

  private listInflight: Promise<readonly GroupRoom[]> | undefined;
  private listStale = false;
  private listEpoch = 0;
  private roomInflight = new Map<string, Promise<void>>();
  private roomStale = new Set<string>();
  private roomLoadedAt = new Map<string, number>();
  private roomEpoch = new Map<string, number>();
  private failedLoadSeqByRoom = new Map<string, number>();
  private messageWindowGen = new Map<string, number>();
  private changedFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingChangedAll = false;
  private readonly pendingChangedRoomIds = new Set<string>();
  private readonly messageRoomAccessOrder: string[] = [];
  private lastPrefixRooms: readonly GroupRoom[] | null = null;
  private lastPrefixShowInSidebar: boolean | null = null;
  private hideToastCounter = 0;
  private noticeToastCounter = 0;
  private leaderErrorCounter = 0;
  private readonly leaderErrorRawByRoom = new Map<string, unknown>();
  private readonly notifiedLeaderErrorSeqByRoom = new Map<string, number>();
  private readonly deletedRoomIds = new Set<string>();
  private readonly pendingMemberVisibility = new Map<
    string,
    { readonly seq: number; readonly showInSidebar: boolean; baseline: boolean }
  >();
  private readonly memberVisibilityChains = new Map<string, Promise<void>>();
  private memberVisibilitySeq = 0;
  /** Per-room reading scroll memory so revisiting a group restores where the reader left off. */
  private scrollStateByRoom = new Map<string, GroupScrollState>();
  private followingTailByRoom = new Map<string, boolean>();
  private senderFilterOwnersByRoom = new Map<string, Set<symbol>>();
  /** Member Thread IDs currently expected to complete a group-triggered Turn, mapped to expiry timestamp. */
  private suppressedMemberThreads = new Map<string, number>();
  /** Latest known SessionListState used to hide recursive delegated descendants of hidden members. */
  private latestSessionList: SessionListState | undefined;

  private readonly unsubDerivedStores: () => void;

  constructor(private readonly callbacks: GroupStoreCallbacks) {
    this.syncSidebarMeta();
    this.syncMemberPrefixes(this.store.getSnapshot().rooms, this.store.getSnapshot().showInSidebar);
    let prevLastReadSeqByRoom = this.store.getSnapshot().lastReadSeqByRoom;
    let prevActiveRoomId = this.store.getSnapshot().activeRoomId;
    let prevRooms = this.store.getSnapshot().rooms;
    this.unsubDerivedStores = this.store.subscribe(() => {
      const snap = this.store.getSnapshot();
      this.syncSidebarMeta();
      this.syncMemberPrefixes(snap.rooms, snap.showInSidebar);
      // The sidebar projection also depends on the read cursor, the selected room, and the room list.
      if (
        snap.lastReadSeqByRoom !== prevLastReadSeqByRoom ||
        snap.activeRoomId !== prevActiveRoomId ||
        snap.rooms !== prevRooms
      ) {
        prevLastReadSeqByRoom = snap.lastReadSeqByRoom;
        prevActiveRoomId = snap.activeRoomId;
        prevRooms = snap.rooms;
        this.syncSidebarRooms(snap.rooms);
      }
    });
  }

  /** Attach Group Chat composer/queue/leader sub-stores lazily once the Group Chat panel loads. */
  attachChatRuntime(factory: GroupChatRuntimeFactory): GroupChatRuntime {
    if (this.chatRuntime !== null) return this.chatRuntime;
    this.chatRuntime = factory({
      onLeaderStateChange: (roomId, state) => {
        this.syncRoomLeaderQueueState(roomId, state);
      },
    });
    return this.chatRuntime;
  }

  /** File previews can be restored before the lazy group composer has mounted. */
  addFileAnnotation(roomId: string, draft: GroupDraftAnnotationInput): boolean {
    return this.chatRuntime?.composerDrafts.addAnnotation(roomId, draft) ?? false;
  }

  get composerDrafts(): GroupComposerDraftStore {
    if (this.chatRuntime === null) {
      throw new Error("GroupStoreCore.composerDrafts accessed before attachChatRuntime()");
    }
    return this.chatRuntime.composerDrafts;
  }

  get messageQueue(): GroupMessageQueueStore {
    if (this.chatRuntime === null) {
      throw new Error("GroupStoreCore.messageQueue accessed before attachChatRuntime()");
    }
    return this.chatRuntime.messageQueue;
  }

  dispose(): void {
    this.unsubDerivedStores();
    if (this.changedFlushTimer !== null) {
      clearTimeout(this.changedFlushTimer);
      this.changedFlushTimer = null;
    }
    this.pendingChangedAll = false;
    this.pendingChangedRoomIds.clear();
    this.chatRuntime?.composerDrafts.dispose();
    this.chatRuntime?.messageQueue.dispose();
  }

  getScrollState(roomId: string): GroupScrollState | undefined {
    return this.scrollStateByRoom.get(roomId);
  }

  saveScrollState(roomId: string, state: GroupScrollState): void {
    this.scrollStateByRoom.set(roomId, state);
    this.followingTailByRoom.set(roomId, state.followingTail);
  }

  setFollowingTail(roomId: string, followingTail: boolean): void {
    this.followingTailByRoom.set(roomId, followingTail);
  }

  acquireSenderFilterProtection(roomId: string): () => void {
    const token = Symbol("sender-filter");
    let owners = this.senderFilterOwnersByRoom.get(roomId);
    if (owners === undefined) {
      owners = new Set<symbol>();
      this.senderFilterOwnersByRoom.set(roomId, owners);
    }
    owners.add(token);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.senderFilterOwnersByRoom.get(roomId);
      if (current === undefined) return;
      current.delete(token);
      if (current.size === 0) {
        this.senderFilterOwnersByRoom.delete(roomId);
      }
    };
  }

  loadRooms(): Promise<readonly GroupRoom[]> {
    const state = this.store.getSnapshot();
    if (state.listStatus === "ready" && !this.listStale) return Promise.resolve(state.rooms);
    return this.refreshRooms();
  }

  refreshRooms(): Promise<readonly GroupRoom[]> {
    if (this.listInflight !== undefined) {
      this.listStale = true;
      return this.listInflight;
    }
    this.listStale = false;
    const reqEpoch = this.listEpoch;
    this.store.update((draft) => {
      if (draft.listStatus !== "ready") draft.listStatus = "loading";
      draft.listError = null;
    });
    this.syncSidebarStatus();
    this.syncSidebarMeta();
    const op = groupsApi
      .list({})
      .then(({ rooms, failedHostIds }) => {
        const failed = failedHostIds ?? [];
        if (reqEpoch !== this.listEpoch) {
          this.listStale = true;
          this.replaceRoomsPreservingNewer(rooms, failed);
        } else {
          this.replaceRooms(rooms, failed);
        }
        return this.store.getSnapshot().rooms;
      })
      .catch((error: unknown) => {
        this.store.update((draft) => {
          draft.listStatus = "error";
          draft.listError = error instanceof Error ? error.message : String(error);
        });
        this.syncSidebarStatus();
        this.syncSidebarMeta();
        throw error;
      })
      .finally(() => {
        this.listInflight = undefined;
        if (this.listStale) void this.refreshRooms().catch(() => undefined);
      });
    this.listInflight = op;
    return op;
  }

  openRoom(roomId: string): void {
    const prevActiveRoomId = effectiveActiveRoomId(this.store.getSnapshot());
    const existingRoom = this.store.getSnapshot().rooms.find((room) => room.roomId === roomId);
    const panelActive = this.callbacks.isGroupPanelActive();
    this.failedLoadSeqByRoom.delete(roomId);
    this.touchMessageRoom(roomId);
    this.store.update((draft) => {
      draft.activeRoomId = roomId;
      draft.roomError = null;
      draft.returnToGroupRoomId = null;
      draft.returnToGroupThreadId = null;
      if (prevActiveRoomId !== null && prevActiveRoomId !== roomId) {
        this.shrinkInactiveRoomMessages(draft, prevActiveRoomId);
      } else if (prevActiveRoomId === roomId && !panelActive) {
        this.shrinkInactiveRoomMessages(draft, roomId);
      }
      this.evictExcessInactiveRoomMessages(draft, roomId);
    });
    this.syncSidebarMeta();
    if (existingRoom !== undefined) {
      this.markRoomRead(roomId, existingRoom.lastSeq);
    }
    void this.loadRoom(roomId).catch(() => undefined);
    this.callbacks.selectGroupPanel();
  }

  /** Refresh room metadata and catch up the active group room after a transport reset. */
  handleReconnect(): void {
    this.roomLoadedAt.clear();
    this.failedLoadSeqByRoom.clear();
    if (this.callbacks.isGroupPanelActive()) {
      const activeRoomId = effectiveActiveRoomId(this.store.getSnapshot());
      if (activeRoomId !== null && this.roomInflight.has(activeRoomId)) {
        this.roomStale.add(activeRoomId);
      }
    }
    void this.refreshRooms().catch(() => undefined);
  }

  /** Sync read cursor and trim tail cache when switching into or out of the Group Chat panel. */
  handleGroupPanelActive(active: boolean): void {
    const state = this.store.getSnapshot();
    const activeRoomId = effectiveActiveRoomId(state);
    if (activeRoomId === null) return;
    if (!active) {
      const existing = state.messagesByRoom[activeRoomId];
      if (
        existing !== undefined &&
        existing.length > MESSAGE_PAGE_LIMIT &&
        this.canTrimRoomTail(activeRoomId)
      ) {
        this.store.update((draft) => {
          this.shrinkInactiveRoomMessages(draft, activeRoomId);
        });
      }
      return;
    }
    if (state.activeRoomId === null) {
      this.store.update((draft) => {
        if (draft.activeRoomId === null) {
          draft.activeRoomId = activeRoomId;
        }
      });
      this.syncSidebarMeta();
    }
    const latest = this.store.getSnapshot();
    const room = latest.rooms.find((item) => item.roomId === activeRoomId);
    if (room !== undefined) {
      this.markRoomRead(room.roomId, room.lastSeq);
      const cached = latest.messagesByRoom[room.roomId];
      const cachedLastSeq =
        cached !== undefined && cached.length > 0 ? cached[cached.length - 1]!.seq : 0;
      if (cached === undefined || cachedLastSeq < room.lastSeq) {
        this.failedLoadSeqByRoom.delete(room.roomId);
        void this.loadRoom(room.roomId, { reuseInflight: true, freshWithinMs: 1_500 }).catch(
          () => undefined,
        );
      }
    }
  }

  /** Clear background completion unread dots for member Threads that just finished a group Turn. */
  reconcileSessionStatuses(statuses: SessionStatusSnapshot): void {
    if (this.suppressedMemberThreads.size === 0) return;
    const now = Date.now();
    const toClear: string[] = [];
    for (const [threadId, expiresAt] of this.suppressedMemberThreads) {
      if (expiresAt <= now) {
        this.suppressedMemberThreads.delete(threadId);
        continue;
      }
      const status = statuses.get(threadId as SessionId);
      if (status?.completionUnread === true) {
        toClear.push(threadId);
        if (status.running !== true) {
          this.suppressedMemberThreads.delete(threadId);
        }
      }
    }
    if (toClear.length > 0) {
      this.callbacks.markMemberSessionsRead(toClear);
    }
  }

  loadRoom(
    roomId: string,
    options?: { readonly reuseInflight?: boolean; readonly freshWithinMs?: number },
  ): Promise<void> {
    const existing = this.roomInflight.get(roomId);
    if (existing !== undefined) {
      if (options?.reuseInflight !== true) {
        this.roomStale.add(roomId);
      }
      const snap = this.store.getSnapshot();
      if (snap.messagesByRoom[roomId] === undefined && !snap.loadingRoomIds.includes(roomId)) {
        this.store.update((draft) => {
          if (
            draft.messagesByRoom[roomId] === undefined &&
            !draft.loadingRoomIds.includes(roomId)
          ) {
            draft.loadingRoomIds = [...draft.loadingRoomIds, roomId];
          }
        });
      }
      return existing;
    }
    if (options?.freshWithinMs !== undefined && !this.roomStale.has(roomId)) {
      const loadedAt = this.roomLoadedAt.get(roomId);
      if (loadedAt !== undefined && Date.now() - loadedAt < options.freshWithinMs) {
        const snap = this.store.getSnapshot();
        const cached = snap.messagesByRoom[roomId];
        if (cached !== undefined) {
          const room = snap.rooms.find((item) => item.roomId === roomId);
          const cachedLastSeq = cached.length > 0 ? cached[cached.length - 1]!.seq : 0;
          if (room === undefined || cachedLastSeq >= room.lastSeq) {
            return Promise.resolve();
          }
        }
      }
    }
    this.roomStale.delete(roomId);
    const reqRoomEpoch = this.roomEpoch.get(roomId) ?? 0;
    this.store.update((draft) => {
      if (draft.messagesByRoom[roomId] === undefined && !draft.loadingRoomIds.includes(roomId)) {
        draft.loadingRoomIds = [...draft.loadingRoomIds, roomId];
      }
      if (effectiveActiveRoomId(draft) === roomId) {
        draft.roomError = null;
      }
    });
    const op = groupsApi
      .get({ roomId, limit: MESSAGE_PAGE_LIMIT })
      .then(({ room, messages, hasMore }) => {
        this.failedLoadSeqByRoom.delete(roomId);
        if ((this.roomEpoch.get(roomId) ?? 0) !== reqRoomEpoch) {
          this.roomStale.add(roomId);
        }
        if (room !== null) this.upsertRoom(room);
        this.roomLoadedAt.set(roomId, Date.now());
        this.touchMessageRoom(roomId);
        const allowTailTrim = this.canTrimRoomTail(roomId);
        this.store.update((draft) => {
          const prev = draft.messagesByRoom[roomId];
          const prevHasMore = draft.hasMoreByRoom[roomId];
          const prevFirstSeq = prev !== undefined && prev.length > 0 ? prev[0]!.seq : undefined;
          const prevLastSeq =
            prev !== undefined && prev.length > 0 ? prev[prev.length - 1]!.seq : undefined;
          const nextFirstSeq = messages.length > 0 ? messages[0]!.seq : undefined;
          const nextLastSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : undefined;
          const disconnected =
            prevFirstSeq !== undefined &&
            prevLastSeq !== undefined &&
            nextFirstSeq !== undefined &&
            nextLastSeq !== undefined &&
            (nextFirstSeq > prevLastSeq + 1 || prevFirstSeq > nextLastSeq + 1);
          if (disconnected) {
            if (nextLastSeq >= prevLastSeq) {
              this.bumpMessageWindowGen(roomId);
              draft.messagesByRoom = { ...draft.messagesByRoom, [roomId]: [...messages] };
              draft.hasMoreByRoom = { ...draft.hasMoreByRoom, [roomId]: hasMore };
            }
          } else {
            const mergedRaw = mergeMessages(prev, messages);
            const rawHasMore =
              prevFirstSeq !== undefined &&
              nextFirstSeq !== undefined &&
              prevFirstSeq < nextFirstSeq
                ? (prevHasMore ?? prevFirstSeq > 1)
                : hasMore;
            const trimmed = this.trimTailWindow(mergedRaw, rawHasMore, allowTailTrim);
            if (trimmed.trimmed) {
              this.bumpMessageWindowGen(roomId);
            }
            if (!sameMessageList(prev, trimmed.messages)) {
              draft.messagesByRoom = {
                ...draft.messagesByRoom,
                [roomId]: trimmed.messages,
              };
            }
            if (prevHasMore !== trimmed.hasMore) {
              draft.hasMoreByRoom = {
                ...draft.hasMoreByRoom,
                [roomId]: trimmed.hasMore,
              };
            }
          }
          const effectiveRoomId = effectiveActiveRoomId(draft);
          if (effectiveRoomId !== roomId) {
            this.shrinkInactiveRoomMessages(draft, roomId);
          }
          this.evictExcessInactiveRoomMessages(draft, effectiveRoomId);
          if (draft.loadingRoomIds.includes(roomId)) {
            draft.loadingRoomIds = draft.loadingRoomIds.filter((id) => id !== roomId);
          }
        });
      })
      .catch((error: unknown) => {
        const currentRoomSeq =
          this.store.getSnapshot().rooms.find((item) => item.roomId === roomId)?.lastSeq ?? -1;
        this.failedLoadSeqByRoom.set(roomId, currentRoomSeq);
        this.store.update((draft) => {
          if (draft.loadingRoomIds.includes(roomId)) {
            draft.loadingRoomIds = draft.loadingRoomIds.filter((id) => id !== roomId);
          }
          if (effectiveActiveRoomId(draft) === roomId) {
            draft.roomError = error instanceof Error ? error.message : String(error);
          }
        });
        throw error;
      })
      .finally(() => {
        this.roomInflight.delete(roomId);
        if (this.store.getSnapshot().loadingRoomIds.includes(roomId)) {
          this.store.update((draft) => {
            if (draft.loadingRoomIds.includes(roomId)) {
              draft.loadingRoomIds = draft.loadingRoomIds.filter((id) => id !== roomId);
            }
          });
        }
        if (this.roomStale.has(roomId)) {
          this.roomStale.delete(roomId);
          void this.loadRoom(roomId).catch(() => undefined);
        }
      });
    this.roomInflight.set(roomId, op);
    return op;
  }

  async loadOlderMessages(roomId: string): Promise<void> {
    const state = this.store.getSnapshot();
    if (state.loadingOlderRoomId === roomId) return;
    const current = state.messagesByRoom[roomId] ?? [];
    const earliestSeq = current[0]?.seq;
    if (earliestSeq === undefined || earliestSeq <= 1) {
      this.store.update((draft) => {
        draft.hasMoreByRoom = { ...draft.hasMoreByRoom, [roomId]: false };
      });
      return;
    }
    const windowGen = this.messageWindowGen.get(roomId) ?? 0;
    this.store.update((draft) => {
      draft.loadingOlderRoomId = roomId;
    });
    try {
      const { room, messages, hasMore } = await groupsApi.get({
        roomId,
        limit: MESSAGE_PAGE_LIMIT,
        beforeSeq: earliestSeq,
      });
      if ((this.messageWindowGen.get(roomId) ?? 0) !== windowGen) return;
      if (room !== null) this.upsertRoom(room);
      this.touchMessageRoom(roomId);
      this.store.update((draft) => {
        draft.messagesByRoom = {
          ...draft.messagesByRoom,
          [roomId]: mergeMessages(draft.messagesByRoom[roomId], messages),
        };
        draft.hasMoreByRoom = {
          ...draft.hasMoreByRoom,
          [roomId]: hasMore,
        };
        this.evictExcessInactiveRoomMessages(draft, effectiveActiveRoomId(draft));
      });
    } finally {
      this.store.update((draft) => {
        if (draft.loadingOlderRoomId === roomId) draft.loadingOlderRoomId = null;
      });
    }
  }

  async createRoom(params: GroupsCreateParams): Promise<GroupRoom> {
    const { room } = await groupsApi.create(params);
    this.deletedRoomIds.delete(room.roomId);
    this.upsertRoom(room);
    this.store.update((draft) => {
      draft.createModalOpen = false;
      draft.createSeed = null;
      draft.messagesByRoom = { ...draft.messagesByRoom, [room.roomId]: [] };
      draft.hasMoreByRoom = { ...draft.hasMoreByRoom, [room.roomId]: false };
    });
    this.openRoom(room.roomId);
    return room;
  }

  async updateRoom(params: GroupsUpdateParams): Promise<GroupRoom> {
    const { room } = await groupsApi.update(params);
    this.upsertRoom(room);
    return room;
  }

  clearStopError(roomId: string): void {
    const current = this.store.getSnapshot().stopErrorByRoom;
    if (!(roomId in current)) return;
    this.store.update((draft) => {
      const { [roomId]: _removed, ...rest } = draft.stopErrorByRoom;
      draft.stopErrorByRoom = rest;
    });
  }

  private setStopError(roomId: string, message: string): void {
    this.store.update((draft) => {
      draft.stopErrorByRoom = {
        ...draft.stopErrorByRoom,
        [roomId]: message,
      };
    });
  }

  async stopRoom(roomId: string): Promise<GroupRoom> {
    if (
      this.chatRuntime !== null &&
      this.chatRuntime.messageQueue.getSnapshot(roomId).items.length > 0
    ) {
      this.chatRuntime.messageQueue.pauseRoom(roomId);
    }
    try {
      let room: GroupRoom;
      try {
        const result = await groupsApi.stop({ roomId });
        room = result.room;
        this.upsertRoom(room);
      } catch (error) {
        const unsupported =
          (error instanceof GroupRequestError &&
            (error.code === "rpc/method-not-found" ||
              error.code === "gateway/not-found" ||
              error.code === "host/method-unavailable" ||
              (error.code === "http" && /^HTTP (?:404|405|501)\b/u.test(error.message)) ||
              /not available|not found|unknown group room method|no handler for/iu.test(
                error.message,
              ))) ||
          (error instanceof Error &&
            /not available|not found|unknown group room method|no handler for/iu.test(
              error.message,
            ));
        if (!unsupported) throw error;
        room = await this.updateRoom({ roomId, relayPaused: true });
      }
      this.clearStopError(roomId);
      return room;
    } catch (error) {
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message.trim()
          : String(error);
      this.setStopError(roomId, message);
      throw error;
    }
  }

  async steerWake(params: GroupsSteerWakeParams): Promise<GroupsSteerWakeResult> {
    const result = await groupsApi.steerWake(params);
    this.upsertRoom(result.room);
    if (result.status !== undefined) {
      const status = result.status;
      this.store.update((draft) => {
        const roomReceipts = draft.steerReceiptsByRoom[params.roomId] ?? {};
        draft.steerReceiptsByRoom = {
          ...draft.steerReceiptsByRoom,
          [params.roomId]: {
            ...roomReceipts,
            [params.triggerSeq]: mergeSteerReceiptsForSeq(roomReceipts[params.triggerSeq], [
              { memberId: params.memberId, status },
            ]),
          },
        };
      });
    }
    return result;
  }

  async cancelWake(params: GroupsCancelWakeParams): Promise<readonly string[]> {
    const { room, clearedPendingMemberIds } = await groupsApi.cancelWake(params);
    this.upsertRoom(room);
    return clearedPendingMemberIds;
  }

  /**
   * Queue a per-room leader-mode update on the store so ordering and retained failures survive
   * switching rooms or unmounting/remounting the group chat page.
   */
  selectRoomLeader(roomId: string, leaderMemberId: string | null): void {
    if (this.chatRuntime === null) return;
    const savedLeaderId =
      this.store.getSnapshot().rooms.find((item) => item.roomId === roomId)?.leaderMemberId ?? null;
    this.chatRuntime.leaderQueue.select(
      roomId,
      leaderMemberId,
      savedLeaderId,
      async (nextLeaderId) => {
        const { room } = await groupsApi.update({ roomId, leaderMemberId: nextLeaderId });
        if (this.deletedRoomIds.has(roomId)) return;
        if (!this.store.getSnapshot().rooms.some((item) => item.roomId === roomId)) return;
        this.listEpoch += 1;
        this.roomEpoch.set(roomId, (this.roomEpoch.get(roomId) ?? 0) + 1);
        this.upsertRoom(room);
      },
    );
  }

  clearRoomLeaderError(roomId: string): void {
    this.chatRuntime?.leaderQueue.clearError(roomId);
  }

  /** Mark a room's leader-save error as toasted once; returns true only on the first call for this seq. */
  consumeRoomLeaderErrorNotice(roomId: string, seq: number): boolean {
    const current = this.store.getSnapshot().leaderErrorByRoom[roomId];
    if (current === undefined || current.seq !== seq) return false;
    if (this.notifiedLeaderErrorSeqByRoom.get(roomId) === seq) return false;
    this.notifiedLeaderErrorSeqByRoom.set(roomId, seq);
    return true;
  }

  private syncRoomLeaderQueueState(roomId: string, state: RoomLeaderQueueState): void {
    const prev = this.store.getSnapshot();
    const prevHasPending = Object.prototype.hasOwnProperty.call(prev.pendingLeaderByRoom, roomId);
    const prevPending = prevHasPending ? prev.pendingLeaderByRoom[roomId] : undefined;
    const nextHasPending = state.pendingLeaderId !== undefined;
    const pendingChanged =
      prevHasPending !== nextHasPending || prevPending !== state.pendingLeaderId;

    const prevError = prev.leaderErrorByRoom[roomId];
    const hasNextError = state.error !== null && state.error !== undefined;
    const prevErrorRef = this.leaderErrorRawByRoom.get(roomId);
    const errorChanged = !hasNextError
      ? prevError !== undefined
      : prevError === undefined || prevErrorRef !== state.error;

    if (!pendingChanged && !errorChanged) return;

    this.store.update((draft) => {
      if (pendingChanged) {
        if (nextHasPending) {
          draft.pendingLeaderByRoom = {
            ...draft.pendingLeaderByRoom,
            [roomId]: state.pendingLeaderId!,
          };
        } else {
          const { [roomId]: _cleared, ...rest } = draft.pendingLeaderByRoom;
          draft.pendingLeaderByRoom = rest;
        }
      }
      if (errorChanged) {
        if (hasNextError) {
          this.leaderErrorCounter += 1;
          this.leaderErrorRawByRoom.set(roomId, state.error);
          const message = state.error instanceof Error ? state.error.message : String(state.error);
          draft.leaderErrorByRoom = {
            ...draft.leaderErrorByRoom,
            [roomId]: { seq: this.leaderErrorCounter, message },
          };
        } else {
          this.leaderErrorRawByRoom.delete(roomId);
          this.notifiedLeaderErrorSeqByRoom.delete(roomId);
          const { [roomId]: _cleared, ...rest } = draft.leaderErrorByRoom;
          draft.leaderErrorByRoom = rest;
        }
      }
    });
  }

  readMemory(roomId: string): Promise<GroupsReadMemoryResult> {
    return groupsApi.readMemory({ roomId });
  }

  async updateMemory(params: GroupsUpdateMemoryParams): Promise<GroupsUpdateMemoryResult> {
    const result = await groupsApi.updateMemory(params);
    this.upsertRoom(result.room);
    return result;
  }

  async deleteRoom(roomId: string): Promise<void> {
    await groupsApi.delete({ roomId });
    const wasActive = this.store.getSnapshot().activeRoomId === roomId;
    this.removeRoomLocal(roomId);
    if (wasActive) {
      this.callbacks.closeGroupPanelIfActive();
    }
  }

  async addMember(params: GroupsAddMemberParams): Promise<GroupRoom> {
    const { room } = await groupsApi.addMember(params);
    this.upsertRoom(room);
    return room;
  }

  async updateMember(params: GroupsUpdateMemberParams): Promise<GroupRoom> {
    if (params.showInSidebar === undefined) {
      const { room } = await groupsApi.updateMember(params);
      this.upsertRoom(room);
      return room;
    }
    const key = `${params.roomId}\0${params.memberId}`;
    const existingPending = this.pendingMemberVisibility.get(key);
    const prevRoom = this.store.getSnapshot().rooms.find((item) => item.roomId === params.roomId);
    const prevMember = prevRoom?.members.find((member) => member.memberId === params.memberId);
    const baseline =
      existingPending !== undefined
        ? existingPending.baseline
        : prevMember?.showInSidebar !== false;
    const seq = ++this.memberVisibilitySeq;
    this.pendingMemberVisibility.set(key, {
      seq,
      showInSidebar: params.showInSidebar,
      baseline,
    });
    this.patchMemberVisibilityLocal(params.roomId, params.memberId, params.showInSidebar);

    const prevChain = this.memberVisibilityChains.get(key);
    let releaseChain!: () => void;
    const currentChain = new Promise<void>((resolve) => {
      releaseChain = resolve;
    });
    const nextChain = prevChain !== undefined ? prevChain.then(() => currentChain) : currentChain;
    this.memberVisibilityChains.set(key, nextChain);

    if (prevChain !== undefined) {
      await prevChain;
    }
    try {
      if (this.deletedRoomIds.has(params.roomId)) {
        const latest = this.pendingMemberVisibility.get(key);
        if (latest !== undefined && latest.seq === seq) {
          this.pendingMemberVisibility.delete(key);
        }
        throw new Error("Group room was deleted");
      }
      const { room } = await groupsApi.updateMember(params);
      const latest = this.pendingMemberVisibility.get(key);
      if (latest !== undefined) {
        if (latest.seq === seq) {
          this.pendingMemberVisibility.delete(key);
        } else {
          const confirmed = room.members.find((member) => member.memberId === params.memberId);
          if (confirmed !== undefined) {
            latest.baseline = confirmed.showInSidebar !== false;
          }
        }
      }
      this.upsertRoom(room);
      return room;
    } catch (error: unknown) {
      const latest = this.pendingMemberVisibility.get(key);
      if (latest !== undefined && latest.seq === seq) {
        this.pendingMemberVisibility.delete(key);
        this.patchMemberVisibilityLocal(params.roomId, params.memberId, latest.baseline);
      }
      throw error;
    } finally {
      releaseChain();
      if (this.memberVisibilityChains.get(key) === nextChain) {
        this.memberVisibilityChains.delete(key);
      }
    }
  }

  async removeMember(roomId: string, memberId: string): Promise<GroupRoom> {
    const { room } = await groupsApi.removeMember({ roomId, memberId });
    this.upsertRoom(room);
    return room;
  }

  async rebindMember(params: GroupsRebindMemberParams): Promise<GroupsRebindMemberResult> {
    const result = await groupsApi.rebindMember(params);
    this.upsertRoom(result.room);
    return result;
  }

  async resetMember(params: GroupsResetMemberParams): Promise<GroupsResetMemberResult> {
    const result = await groupsApi.resetMember(params);
    this.upsertRoom(result.room);
    return result;
  }

  async resetMembers(roomId: string): Promise<GroupsResetMembersResult> {
    const result = await groupsApi.resetMembers(roomId);
    this.upsertRoom(result.room);
    return result;
  }

  /** Find all non-removed group member seats currently bound to `threadId`. */
  findMembersByThreadId(threadId: string): Array<{
    readonly roomId: string;
    readonly roomTitle: string;
    readonly memberId: string;
    readonly displayName: string;
  }> {
    const matches: Array<{
      readonly roomId: string;
      readonly roomTitle: string;
      readonly memberId: string;
      readonly displayName: string;
    }> = [];
    for (const room of this.store.getSnapshot().rooms) {
      for (const member of room.members) {
        if (member.status !== "removed" && member.threadId === threadId) {
          matches.push({
            roomId: room.roomId,
            roomTitle: room.title,
            memberId: member.memberId,
            displayName: member.displayName,
          });
        }
      }
    }
    return matches;
  }

  /** Return the Group Chat membership lookup state for `threadId`, preserving loading/error states. */
  getGroupBindingsState(threadId: string):
    | {
        readonly status: "ready";
        readonly bindings: readonly {
          readonly roomId: string;
          readonly roomTitle: string;
          readonly memberId: string;
          readonly displayName: string;
        }[];
      }
    | { readonly status: "loading" }
    | { readonly status: "error"; readonly message?: string } {
    const state = this.store.getSnapshot();
    if (state.listStatus === "ready") {
      return { status: "ready", bindings: this.findMembersByThreadId(threadId) };
    }
    if (state.listStatus === "error") {
      return {
        status: "error",
        ...(state.listError !== null ? { message: state.listError } : {}),
      };
    }
    return { status: "loading" };
  }

  /** Sync local store and return banner state immediately after a member Thread handoff. */
  handleThreadHandoff(
    sourceThreadId: string,
    targetThreadId: string,
    reboundGroups?: readonly ThreadHandoffReboundGroup[],
    targetHarnessId?: HarnessId,
  ): void {
    if (!reboundGroups || reboundGroups.length === 0) return;
    const reboundRoomIds = new Set(reboundGroups.map((entry) => entry.roomId));
    this.listEpoch++;
    for (const roomId of reboundRoomIds) {
      this.roomEpoch.set(roomId, (this.roomEpoch.get(roomId) ?? 0) + 1);
    }
    this.store.update((draft) => {
      if (
        draft.returnToGroupThreadId === sourceThreadId &&
        draft.returnToGroupRoomId !== null &&
        reboundRoomIds.has(draft.returnToGroupRoomId)
      ) {
        draft.returnToGroupThreadId = targetThreadId;
      }
      draft.rooms = draft.rooms.map((room) => {
        if (!reboundRoomIds.has(room.roomId)) return room;
        let changed = false;
        const nextMembers = room.members.map((member) => {
          if (member.status !== "removed" && member.threadId === sourceThreadId) {
            changed = true;
            return {
              ...member,
              formerThreadIds: formerThreadIdsAfterRebind(member, targetThreadId),
              threadId: targetThreadId,
              ...(targetHarnessId !== undefined ? { harnessId: targetHarnessId } : {}),
            };
          }
          return member;
        });
        if (!changed) return room;
        return {
          ...room,
          rosterVersion: room.rosterVersion + 1,
          members: nextMembers,
        };
      });
    });
    this.syncSidebarRooms(this.store.getSnapshot().rooms);
    this.syncSidebarMeta();
    void this.refreshRooms().catch(() => undefined);
    const snapAfterHandoff = this.store.getSnapshot();
    const activeRoomId = this.callbacks.isGroupPanelActive()
      ? effectiveActiveRoomId(snapAfterHandoff)
      : snapAfterHandoff.activeRoomId;
    if (activeRoomId !== null && reboundRoomIds.has(activeRoomId)) {
      void this.loadRoom(activeRoomId).catch(() => undefined);
    }
  }

  async postMessage(params: GroupsPostMessageParams): Promise<GroupsPostMessageResult> {
    const result = await groupsApi.postMessage(params);
    const { room, message, awakenedMemberIds } = result;
    if (awakenedMemberIds.length > 0) {
      const pendingSet = new Set((room.pendingWakes ?? []).map((wake) => wake.memberId));
      const immediateAwakenedIds = awakenedMemberIds.filter(
        (memberId) => !pendingSet.has(memberId),
      );
      if (immediateAwakenedIds.length > 0) {
        this.chatRuntime?.messageQueue.markMembersAwakened(room.roomId, immediateAwakenedIds);
      }
      const awakenedSet = new Set(awakenedMemberIds);
      const threadIds = room.members
        .filter((member) => awakenedSet.has(member.memberId))
        .map((member) => member.threadId);
      this.suppressMemberCompletionUnread(threadIds, WAKE_SUPPRESS_TTL_MS);
    }
    this.upsertRoom(room);
    this.markRoomRead(room.roomId, room.lastSeq);
    let needsRefresh = false;
    this.touchMessageRoom(room.roomId);
    const allowTailTrim = this.canTrimRoomTail(room.roomId);
    this.store.update((draft) => {
      const prev = draft.messagesByRoom[room.roomId];
      const prevFirstSeq = prev !== undefined && prev.length > 0 ? prev[0]!.seq : undefined;
      const prevLastSeq =
        prev !== undefined && prev.length > 0 ? prev[prev.length - 1]!.seq : undefined;
      const disconnected =
        prevFirstSeq !== undefined &&
        prevLastSeq !== undefined &&
        (message.seq > prevLastSeq + 1 || message.seq < prevFirstSeq - 1);
      if (disconnected) {
        this.bumpMessageWindowGen(room.roomId);
        draft.messagesByRoom = { ...draft.messagesByRoom, [room.roomId]: [message] };
        draft.hasMoreByRoom = { ...draft.hasMoreByRoom, [room.roomId]: message.seq > 1 };
        needsRefresh = true;
      } else {
        const wasEmpty = prev === undefined || prev.length === 0;
        const baseHasMore =
          wasEmpty && message.seq > 1 ? true : (draft.hasMoreByRoom[room.roomId] ?? false);
        const merged = mergeMessages(prev, [message]);
        const trimmed = this.trimTailWindow(merged, baseHasMore, allowTailTrim);
        if (trimmed.trimmed) {
          this.bumpMessageWindowGen(room.roomId);
        }
        draft.messagesByRoom = {
          ...draft.messagesByRoom,
          [room.roomId]: trimmed.messages,
        };
        if (wasEmpty && message.seq > 1) {
          draft.hasMoreByRoom = { ...draft.hasMoreByRoom, [room.roomId]: true };
          needsRefresh = true;
        } else if (trimmed.hasMore !== draft.hasMoreByRoom[room.roomId]) {
          draft.hasMoreByRoom = { ...draft.hasMoreByRoom, [room.roomId]: trimmed.hasMore };
        }
      }
      if (result.steerResults && result.steerResults.length > 0) {
        const roomReceipts = draft.steerReceiptsByRoom[room.roomId] ?? {};
        draft.steerReceiptsByRoom = {
          ...draft.steerReceiptsByRoom,
          [room.roomId]: {
            ...roomReceipts,
            [message.seq]: mergeSteerReceiptsForSeq(roomReceipts[message.seq], result.steerResults),
          },
        };
      }
      this.evictExcessInactiveRoomMessages(draft, effectiveActiveRoomId(draft));
    });
    if (needsRefresh) {
      void this.loadRoom(room.roomId).catch(() => undefined);
    }
    return result;
  }

  /** Jump from a Group Chat straight to a member's native Thread, remembering return context. */
  jumpToMemberThread(roomId: string, threadId: string): void {
    const key = `${roomId}:${threadId}`;
    this.store.update((draft) => {
      draft.returnToGroupRoomId = roomId;
      draft.returnToGroupThreadId = threadId;
      if (draft.dismissedReturnKeys.includes(key)) {
        draft.dismissedReturnKeys = draft.dismissedReturnKeys.filter((item) => item !== key);
      }
    });
    this.callbacks.openNativeThread(threadId);
  }

  /** Return to the originating Group Chat from the top return banner. */
  returnToGroup(): void {
    const roomId = this.store.getSnapshot().returnToGroupRoomId;
    if (roomId === null) return;
    this.openRoom(roomId);
  }

  dismissReturnBanner(roomId: string, threadId: string): void {
    const key = `${roomId}:${threadId}`;
    this.store.update((draft) => {
      if (!draft.dismissedReturnKeys.includes(key)) {
        draft.dismissedReturnKeys = [...draft.dismissedReturnKeys, key];
      }
      if (draft.returnToGroupRoomId === roomId && draft.returnToGroupThreadId === threadId) {
        draft.returnToGroupRoomId = null;
        draft.returnToGroupThreadId = null;
      }
    });
  }

  clearReturnToGroup(): void {
    const state = this.store.getSnapshot();
    if (state.returnToGroupRoomId === null && state.returnToGroupThreadId === null) return;
    this.store.update((draft) => {
      draft.returnToGroupRoomId = null;
      draft.returnToGroupThreadId = null;
    });
  }

  /** Sync latest SessionListState so sidebar hidden-thread sets include recursive delegated descendants. */
  reconcileSessionList(sessionList: SessionListState): void {
    if (this.latestSessionList === sessionList) return;
    this.latestSessionList = sessionList;
    this.syncSidebarRooms(this.store.getSnapshot().rooms);
  }

  /** Called when the user navigates to another native session. */
  reconcileActiveSession(sessionId: string | undefined): void {
    if (sessionId !== undefined && !this.callbacks.isGroupPanelActive()) {
      // Opening a Thread directly in 1:1 releases any prior group suppression so private turns stay normal.
      this.suppressedMemberThreads.delete(sessionId);
    }
  }

  openCreateModal(source?: GroupRoom): void {
    if (source && !canCopyGroupConfiguration(source)) return;
    this.store.update((draft) => {
      draft.createModalOpen = true;
      draft.createSeed = source ? copyGroupConfiguration(source) : null;
    });
  }

  closeCreateModal(): void {
    this.store.update((draft) => {
      draft.createModalOpen = false;
      draft.createSeed = null;
    });
  }

  openRenameModal(roomId: string): void {
    this.store.update((draft) => {
      draft.renameRoomId = roomId;
    });
  }

  closeRenameModal(): void {
    this.store.update((draft) => {
      draft.renameRoomId = null;
    });
  }

  openDeleteModal(roomId: string): void {
    this.store.update((draft) => {
      draft.deleteRoomId = roomId;
    });
  }

  closeDeleteModal(): void {
    this.store.update((draft) => {
      draft.deleteRoomId = null;
    });
  }

  setDeleteArchiving(active: boolean): void {
    if (this.store.getSnapshot().deleteArchiving === active) return;
    this.store.update((draft) => {
      draft.deleteArchiving = active;
    });
  }

  setShowInSidebar(
    visible: boolean,
    options?: { readonly notify?: boolean; readonly fromSync?: boolean },
  ): void {
    const prev = this.store.getSnapshot().showInSidebar;
    writePersistedShowInSidebar(visible);
    if (prev !== visible || (!visible && options?.notify)) {
      this.store.update((draft) => {
        draft.showInSidebar = visible;
        if (!visible && options?.notify) {
          this.hideToastCounter += 1;
          draft.hideToastSeq = this.hideToastCounter;
        } else if (visible) {
          draft.hideToastSeq = null;
        }
      });
    }
    this.syncSidebarRooms(this.store.getSnapshot().rooms, visible);
    this.syncSidebarStatus(visible);
    this.syncSidebarMeta();
    if (!visible && this.callbacks.isGroupPanelActive()) {
      this.callbacks.closeGroupPanelIfActive();
    }
    if (!options?.fromSync && prev !== visible) {
      this.callbacks.onShowInSidebarChange?.(visible);
    }
  }

  clearHideToast(): void {
    if (this.store.getSnapshot().hideToastSeq === null) return;
    this.store.update((draft) => {
      draft.hideToastSeq = null;
    });
  }

  /** Show a shell-level toast that stays visible even after jumping from Group Chat to a member Thread. */
  showNotice(text: string, options?: { readonly holdMs?: number | undefined }): void {
    this.noticeToastCounter += 1;
    const seq = this.noticeToastCounter;
    const holdMs = options?.holdMs;
    this.store.update((draft) => {
      draft.noticeToast = holdMs !== undefined ? { seq, text, holdMs } : { seq, text };
    });
  }

  clearNotice(seq?: number): void {
    const current = this.store.getSnapshot().noticeToast;
    if (current === null) return;
    if (seq !== undefined && current.seq !== seq) return;
    this.store.update((draft) => {
      draft.noticeToast = null;
    });
  }

  private bumpMessageWindowGen(roomId: string): void {
    this.messageWindowGen.set(roomId, (this.messageWindowGen.get(roomId) ?? 0) + 1);
  }

  private canTrimRoomTail(roomId: string): boolean {
    const filterOwners = this.senderFilterOwnersByRoom.get(roomId);
    if (filterOwners !== undefined && filterOwners.size > 0) return false;
    const live = this.followingTailByRoom.get(roomId);
    if (live !== undefined) return live;
    const scroll = this.scrollStateByRoom.get(roomId);
    return scroll === undefined || scroll.followingTail;
  }

  private trimTailWindow(
    messages: GroupMessage[],
    hasMore: boolean,
    allowTrim: boolean,
  ): {
    readonly messages: GroupMessage[];
    readonly hasMore: boolean;
    readonly trimmed: boolean;
  } {
    if (!allowTrim || messages.length <= TRIM_TAIL_TRIGGER_MESSAGES) {
      return { messages, hasMore, trimmed: false };
    }
    return {
      messages: messages.slice(messages.length - MAX_RETAINED_TAIL_MESSAGES),
      hasMore: true,
      trimmed: true,
    };
  }

  private touchMessageRoom(roomId: string): void {
    const index = this.messageRoomAccessOrder.indexOf(roomId);
    if (index >= 0) this.messageRoomAccessOrder.splice(index, 1);
    this.messageRoomAccessOrder.push(roomId);
  }

  private shrinkInactiveRoomMessages(draft: GroupStoreState, roomId: string): void {
    const existing = draft.messagesByRoom[roomId];
    if (existing === undefined || existing.length <= MESSAGE_PAGE_LIMIT) return;
    if (!this.canTrimRoomTail(roomId)) return;
    this.bumpMessageWindowGen(roomId);
    draft.messagesByRoom = {
      ...draft.messagesByRoom,
      [roomId]: existing.slice(existing.length - MESSAGE_PAGE_LIMIT),
    };
    draft.hasMoreByRoom = {
      ...draft.hasMoreByRoom,
      [roomId]: true,
    };
  }

  private evictExcessInactiveRoomMessages(
    draft: GroupStoreState,
    activeRoomId: string | null,
  ): void {
    const cachedIds = Object.keys(draft.messagesByRoom).filter((id) => id !== activeRoomId);
    if (cachedIds.length <= MAX_CACHED_INACTIVE_MESSAGE_ROOMS) return;
    const toEvict = cachedIds.length - MAX_CACHED_INACTIVE_MESSAGE_ROOMS;
    let evicted = 0;
    const nextMessages = { ...draft.messagesByRoom };
    const nextHasMore = { ...draft.hasMoreByRoom };
    const evictCandidate = (candidate: string): void => {
      delete nextMessages[candidate];
      delete nextHasMore[candidate];
      this.scrollStateByRoom.delete(candidate);
      this.followingTailByRoom.delete(candidate);
      this.senderFilterOwnersByRoom.delete(candidate);
      this.bumpMessageWindowGen(candidate);
      evicted += 1;
    };
    for (let i = 0; i < this.messageRoomAccessOrder.length && evicted < toEvict;) {
      const candidate = this.messageRoomAccessOrder[i]!;
      if (candidate === activeRoomId || !(candidate in nextMessages)) {
        i += 1;
        continue;
      }
      this.messageRoomAccessOrder.splice(i, 1);
      evictCandidate(candidate);
    }
    for (const candidate of cachedIds) {
      if (evicted >= toEvict) break;
      if (!(candidate in nextMessages)) continue;
      evictCandidate(candidate);
    }
    if (evicted > 0) {
      draft.messagesByRoom = nextMessages;
      draft.hasMoreByRoom = nextHasMore;
    }
  }

  private syncMemberPrefixes(rooms: readonly GroupRoom[], showInSidebar: boolean): void {
    if (this.lastPrefixRooms === rooms && this.lastPrefixShowInSidebar === showInSidebar) return;
    this.lastPrefixRooms = rooms;
    this.lastPrefixShowInSidebar = showInSidebar;
    const prev = this.memberPrefixes.getSnapshot();
    const next = deriveSessionGroupPrefixes(rooms, showInSidebar);
    let changed = prev.size !== next.size;
    for (const [threadId, info] of next) {
      const existing = prev.get(threadId);
      if (existing !== undefined && sameJsonValue(existing, info)) next.set(threadId, existing);
      else changed = true;
    }
    if (changed) this.memberPrefixes.set(next);
  }

  private syncSidebarMeta(): void {
    const snap = this.store.getSnapshot();
    const prev = this.sidebarMeta.getSnapshot();
    if (
      prev.rooms === snap.rooms &&
      prev.showInSidebar === snap.showInSidebar &&
      prev.listStatus === snap.listStatus &&
      prev.listError === snap.listError &&
      sameStringList(prev.failedHostIds, snap.failedHostIds) &&
      prev.activeRoomId === snap.activeRoomId
    ) {
      return;
    }
    this.sidebarMeta.set({
      rooms: snap.rooms,
      showInSidebar: snap.showInSidebar,
      listStatus: snap.listStatus,
      listError: snap.listError,
      failedHostIds: snap.failedHostIds,
      activeRoomId: snap.activeRoomId,
    });
  }

  private syncSidebarRooms(rooms: readonly GroupRoom[], showInSidebar?: boolean): void {
    const snap = this.store.getSnapshot();
    const visible = showInSidebar ?? snap.showInSidebar;
    this.syncMemberPrefixes(rooms, visible);
    const next = visible
      ? deriveSidebarGroupRooms(rooms, this.latestSessionList, {
          lastReadSeqByRoom: snap.lastReadSeqByRoom,
          selectedRoomId: this.callbacks.isGroupPanelActive()
            ? effectiveActiveRoomId(snap, rooms)
            : null,
        })
      : [];
    const prev = this.sidebarRooms.getSnapshot();
    if (sameJsonValue(prev, next)) return;
    this.sidebarRooms.set(next);
  }

  private syncSidebarStatus(showInSidebar?: boolean): void {
    const snap = this.store.getSnapshot();
    const visible = showInSidebar ?? snap.showInSidebar;
    const next: SidebarGroupListStatus = visible
      ? {
          loading: snap.listStatus === "loading",
          listError: snap.listStatus === "error",
          failedHostIds: snap.failedHostIds,
        }
      : { loading: false, listError: false, failedHostIds: [] };
    const prev = this.sidebarStatus.getSnapshot();
    if (
      prev.loading === next.loading &&
      prev.listError === next.listError &&
      sameStringList(prev.failedHostIds, next.failedHostIds)
    ) {
      return;
    }
    this.sidebarStatus.set(next);
  }

  /** Realtime push handler for `codexhost/groups/changed` (coalesces bursts within a short window). */
  handleGroupsChanged(roomId?: string): void {
    if (roomId === undefined) {
      this.pendingChangedAll = true;
      this.roomLoadedAt.clear();
    } else {
      this.pendingChangedRoomIds.add(roomId);
      this.roomLoadedAt.delete(roomId);
    }
    if (this.changedFlushTimer !== null) return;
    this.changedFlushTimer = setTimeout(() => {
      this.changedFlushTimer = null;
      const hadAll = this.pendingChangedAll;
      const roomIds = new Set(this.pendingChangedRoomIds);
      this.pendingChangedAll = false;
      this.pendingChangedRoomIds.clear();
      void this.refreshRooms().catch(() => undefined);
      const snap = this.store.getSnapshot();
      const activeRoomId = effectiveActiveRoomId(snap);
      if (
        activeRoomId !== null &&
        this.callbacks.isGroupPanelActive() &&
        (hadAll || roomIds.has(activeRoomId))
      ) {
        if (snap.activeRoomId === null) {
          this.store.update((draft) => {
            if (draft.activeRoomId === null) {
              draft.activeRoomId = activeRoomId;
            }
          });
          this.syncSidebarMeta();
        }
        this.failedLoadSeqByRoom.delete(activeRoomId);
        void this.loadRoom(activeRoomId).catch(() => undefined);
      }
    }, GROUPS_CHANGED_COALESCE_MS);
  }

  isViewingRoom(roomId: string, rooms?: readonly GroupRoom[]): boolean {
    const state = this.store.getSnapshot();
    const targetRooms = rooms ?? state.rooms;
    const activeRoomId = effectiveActiveRoomId(state, targetRooms);
    return activeRoomId === roomId && this.callbacks.isGroupPanelActive();
  }

  /** Advance each room's read cursor to its latest message sequence (sidebar "Mark all read"). */
  markGroupRoomsRead(roomIds: readonly string[]): void {
    const rooms = this.store.getSnapshot().rooms;
    for (const roomId of new Set(roomIds)) {
      const room = rooms.find((item) => item.roomId === roomId);
      if (room !== undefined) this.markRoomRead(roomId, room.lastSeq);
    }
  }

  private markRoomRead(roomId: string, seq: number): void {
    const current = this.store.getSnapshot().lastReadSeqByRoom;
    const prev = current[roomId];
    if (prev !== undefined && prev >= seq) return;
    const next = { ...current, [roomId]: seq };
    this.store.update((draft) => {
      draft.lastReadSeqByRoom = next;
    });
    writePersistedLastReadSeq(next);
  }

  private suppressMemberCompletionUnread(threadIds: readonly string[], ttlMs: number): void {
    if (threadIds.length === 0) return;
    const until = Date.now() + ttlMs;
    for (const threadId of threadIds) {
      const existing = this.suppressedMemberThreads.get(threadId) ?? 0;
      if (until > existing) this.suppressedMemberThreads.set(threadId, until);
    }
    this.callbacks.markMemberSessionsRead(threadIds);
  }

  private trackGroupMemberActivity(
    previousRooms: readonly GroupRoom[],
    nextRooms: readonly GroupRoom[],
  ): void {
    if (previousRooms.length === 0) return;
    const prevById = new Map(previousRooms.map((room) => [room.roomId, room]));
    const wokenThreads: string[] = [];
    const repliedThreads: string[] = [];
    for (const room of nextRooms) {
      const prev = prevById.get(room.roomId);
      if (prev === undefined) continue;
      const prevMembers = new Map(prev.members.map((member) => [member.memberId, member]));
      for (const member of room.members) {
        const prevMember = prevMembers.get(member.memberId);
        if (prevMember !== undefined && member.lastDeliveredSeq > prevMember.lastDeliveredSeq) {
          wokenThreads.push(member.threadId);
        }
      }
      if (room.lastSeq > prev.lastSeq && room.lastSpeakerMemberId !== undefined) {
        const speaker = room.members.find((member) => member.memberId === room.lastSpeakerMemberId);
        if (speaker !== undefined) repliedThreads.push(speaker.threadId);
      }
    }
    if (wokenThreads.length > 0) {
      this.suppressMemberCompletionUnread(wokenThreads, WAKE_SUPPRESS_TTL_MS);
    }
    if (repliedThreads.length > 0) {
      this.suppressMemberCompletionUnread(repliedThreads, REPLY_SUPPRESS_GRACE_MS);
    }
  }

  private replaceRoomsPreservingNewer(
    rooms: readonly GroupRoom[],
    failedHostIds: readonly string[] = [],
  ): void {
    const existingById = new Map(
      this.store.getSnapshot().rooms.map((room) => [room.roomId, room] as const),
    );
    const merged = rooms.map((room) => mergeRoomSnapshot(existingById.get(room.roomId), room));
    this.replaceRooms(merged, failedHostIds);
  }

  private applyPendingMemberVisibility(room: GroupRoom): GroupRoom {
    if (this.pendingMemberVisibility.size === 0) return room;
    let changed = false;
    const members = room.members.map((member) => {
      const pending = this.pendingMemberVisibility.get(`${room.roomId}\0${member.memberId}`);
      if (pending === undefined || member.showInSidebar === pending.showInSidebar) {
        return member;
      }
      changed = true;
      return { ...member, showInSidebar: pending.showInSidebar };
    });
    return changed ? { ...room, members } : room;
  }

  private patchMemberVisibilityLocal(
    roomId: string,
    memberId: string,
    showInSidebar: boolean,
  ): void {
    const snap = this.store.getSnapshot();
    const existing = snap.rooms.find((item) => item.roomId === roomId);
    if (existing === undefined) return;
    let changed = false;
    const members = existing.members.map((member) => {
      if (member.memberId !== memberId || member.showInSidebar === showInSidebar) {
        return member;
      }
      changed = true;
      return { ...member, showInSidebar };
    });
    if (!changed) return;
    const patched: GroupRoom = { ...existing, members };
    const next = snap.rooms.map((item) => (item.roomId === roomId ? patched : item));
    this.store.update((draft) => {
      draft.rooms = next;
    });
    this.syncSidebarRooms(next);
    this.syncSidebarMeta();
  }

  private replaceRooms(rooms: readonly GroupRoom[], failedHostIds: readonly string[] = []): void {
    const snap = this.store.getSnapshot();
    const prevRooms = snap.rooms;
    const overlaid =
      this.pendingMemberVisibility.size === 0
        ? rooms
        : rooms.map((room) => this.applyPendingMemberVisibility(room));
    this.trackGroupMemberActivity(prevRooms, overlaid);
    const prevById = new Map(prevRooms.map((room) => [room.roomId, room] as const));
    const stabilized = overlaid.map((room) => {
      const prev = prevById.get(room.roomId);
      return prev !== undefined && sameJsonValue(prev, room) ? prev : room;
    });
    const sorted = sortRooms(stabilized);
    const roomsUnchanged = sameRoomArrayRefs(prevRooms, sorted);
    const prevLastRead = snap.lastReadSeqByRoom;
    let nextLastRead: Record<string, number> | null = null;
    for (const room of sorted) {
      const recorded = prevLastRead[room.roomId];
      if (
        recorded === undefined ||
        (this.isViewingRoom(room.roomId, sorted) && recorded < room.lastSeq)
      ) {
        nextLastRead ??= { ...prevLastRead };
        nextLastRead[room.roomId] = room.lastSeq;
      }
    }
    const shouldClearReturn =
      snap.returnToGroupRoomId !== null &&
      !sorted.some((room) => room.roomId === snap.returnToGroupRoomId);
    const shouldSettleActiveRoom =
      this.callbacks.isGroupPanelActive() && snap.activeRoomId === null && sorted.length > 0;
    const failedUnchanged = sameStringList(snap.failedHostIds, failedHostIds);
    const statusUnchanged = snap.listStatus === "ready" && snap.listError === null;
    if (
      !roomsUnchanged ||
      !statusUnchanged ||
      !failedUnchanged ||
      nextLastRead !== null ||
      shouldClearReturn ||
      shouldSettleActiveRoom
    ) {
      this.store.update((draft) => {
        if (!roomsUnchanged) draft.rooms = sorted;
        draft.listStatus = "ready";
        draft.listError = null;
        if (shouldSettleActiveRoom && draft.activeRoomId === null) {
          draft.activeRoomId = sorted[0]!.roomId;
        }
        if (!failedUnchanged) draft.failedHostIds = [...failedHostIds];
        if (nextLastRead !== null) draft.lastReadSeqByRoom = nextLastRead;
        if (shouldClearReturn) {
          draft.returnToGroupRoomId = null;
          draft.returnToGroupThreadId = null;
        }
      });
      if (nextLastRead !== null) writePersistedLastReadSeq(nextLastRead);
      this.syncSidebarRooms(roomsUnchanged ? prevRooms : sorted);
      this.syncSidebarStatus();
      this.syncSidebarMeta();
    }
    this.syncActiveRoomIfBehind(roomsUnchanged ? prevRooms : sorted);
  }

  /**
   * Catch up the currently viewed room when room metadata reports newer messages
   * than the local cache (or no cache yet), without looping after a failed fetch.
   */
  private syncActiveRoomIfBehind(rooms: readonly GroupRoom[]): void {
    if (!this.callbacks.isGroupPanelActive()) return;
    const state = this.store.getSnapshot();
    const activeRoomId = effectiveActiveRoomId(state, rooms);
    if (activeRoomId === null) return;
    const room = rooms.find((item) => item.roomId === activeRoomId);
    if (room === undefined) return;
    if (this.roomInflight.has(activeRoomId)) return;
    const cached = state.messagesByRoom[activeRoomId];
    const cachedLastSeq =
      cached !== undefined && cached.length > 0 ? cached[cached.length - 1]!.seq : 0;
    if (cached !== undefined && cachedLastSeq >= room.lastSeq) return;
    const failedSeq = this.failedLoadSeqByRoom.get(activeRoomId);
    if (failedSeq !== undefined && room.lastSeq <= failedSeq) return;
    void this.loadRoom(activeRoomId, { reuseInflight: true }).catch(() => undefined);
  }

  private upsertRoom(room: GroupRoom): void {
    const snap = this.store.getSnapshot();
    const current = snap.rooms;
    const existing = current.find((item) => item.roomId === room.roomId);
    const merged = this.applyPendingMemberVisibility(mergeRoomSnapshot(existing, room));
    this.trackGroupMemberActivity(current, [merged]);
    const next = sortRooms([...current.filter((item) => item.roomId !== merged.roomId), merged]);
    const roomsUnchanged = sameRoomArrayRefs(current, next);
    const prevLastRead = snap.lastReadSeqByRoom;
    const recorded = prevLastRead[merged.roomId];
    const shouldAdvanceRead =
      recorded === undefined || (this.isViewingRoom(merged.roomId) && recorded < merged.lastSeq);
    const nextLastRead = shouldAdvanceRead
      ? { ...prevLastRead, [merged.roomId]: merged.lastSeq }
      : null;
    if (roomsUnchanged && snap.listStatus === "ready" && nextLastRead === null) {
      return;
    }
    let statusChanged = false;
    this.store.update((draft) => {
      if (!roomsUnchanged) draft.rooms = next;
      if (draft.listStatus !== "ready") {
        draft.listStatus = "ready";
        draft.listError = null;
        statusChanged = true;
      }
      if (nextLastRead !== null) draft.lastReadSeqByRoom = nextLastRead;
    });
    if (nextLastRead !== null) writePersistedLastReadSeq(nextLastRead);
    if (!roomsUnchanged) this.syncSidebarRooms(next);
    if (statusChanged) this.syncSidebarStatus();
    if (!roomsUnchanged || statusChanged) this.syncSidebarMeta();
  }

  private removeRoomLocal(roomId: string): void {
    this.deletedRoomIds.add(roomId);
    for (const key of this.pendingMemberVisibility.keys()) {
      if (key.startsWith(`${roomId}\0`)) this.pendingMemberVisibility.delete(key);
    }
    for (const key of this.memberVisibilityChains.keys()) {
      if (key.startsWith(`${roomId}\0`)) this.memberVisibilityChains.delete(key);
    }
    this.chatRuntime?.leaderQueue.clearRoom(roomId);
    this.leaderErrorRawByRoom.delete(roomId);
    this.notifiedLeaderErrorSeqByRoom.delete(roomId);
    const accessIndex = this.messageRoomAccessOrder.indexOf(roomId);
    if (accessIndex >= 0) this.messageRoomAccessOrder.splice(accessIndex, 1);
    const next = this.store.getSnapshot().rooms.filter((item) => item.roomId !== roomId);
    const prevLastRead = this.store.getSnapshot().lastReadSeqByRoom;
    const { [roomId]: _removedRead, ...restLastRead } = prevLastRead;
    const removedReadEntry = roomId in prevLastRead;
    this.store.update((draft) => {
      draft.rooms = next;
      if (removedReadEntry) draft.lastReadSeqByRoom = restLastRead;
      if (draft.activeRoomId === roomId) draft.activeRoomId = null;
      if (draft.returnToGroupRoomId === roomId) {
        draft.returnToGroupRoomId = null;
        draft.returnToGroupThreadId = null;
      }
      if (draft.renameRoomId === roomId) draft.renameRoomId = null;
      if (draft.deleteRoomId === roomId) draft.deleteRoomId = null;
      const { [roomId]: _removedMsgs, ...restMsgs } = draft.messagesByRoom;
      const { [roomId]: _removedReceipts, ...restReceipts } = draft.steerReceiptsByRoom;
      const { [roomId]: _removedMore, ...restMore } = draft.hasMoreByRoom;
      const { [roomId]: _removedStopError, ...restStopError } = draft.stopErrorByRoom;
      draft.messagesByRoom = restMsgs;
      draft.steerReceiptsByRoom = restReceipts;
      draft.hasMoreByRoom = restMore;
      draft.stopErrorByRoom = restStopError;
      if (draft.loadingRoomIds.includes(roomId)) {
        draft.loadingRoomIds = draft.loadingRoomIds.filter((id) => id !== roomId);
      }
    });
    if (removedReadEntry) writePersistedLastReadSeq(restLastRead);
    this.failedLoadSeqByRoom.delete(roomId);
    this.roomLoadedAt.delete(roomId);
    this.roomStale.delete(roomId);
    this.scrollStateByRoom.delete(roomId);
    this.followingTailByRoom.delete(roomId);
    this.senderFilterOwnersByRoom.delete(roomId);
    this.messageWindowGen.delete(roomId);
    if (this.chatRuntime !== null) {
      this.chatRuntime.composerDrafts.clearRoom(roomId);
      this.chatRuntime.messageQueue.clearRoom(roomId);
    } else {
      clearPersistedRoomComposerDraft(roomId);
    }
    this.syncSidebarRooms(next);
    this.syncSidebarMeta();
  }
}
