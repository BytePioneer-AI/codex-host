/**
 * Shared client store for Multi-Harness Group Chat rooms, messages, modal overlays,
 * and lightweight `returnToGroupRoomId` navigation memory.
 */
import { createSnapshotStore, type SnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  SidebarGroupListStatus,
  SidebarGroupRoomItem,
} from "@deepseek-ai/dsh-client-ui-workspace/client";
import type {
  GroupMessage,
  GroupRoom,
  GroupsAddMemberParams,
  GroupsCreateParams,
  GroupsPostMessageParams,
  GroupsReadMemoryResult,
  GroupsRebindMemberParams,
  GroupsRebindMemberResult,
  GroupsUpdateMemberParams,
  GroupsUpdateMemoryParams,
  GroupsUpdateMemoryResult,
  GroupsUpdateParams,
  HarnessId,
  ThreadHandoffReboundGroup,
} from "@codexhost/shared-contracts";
import { GroupRequestError, groupsApi } from "./api.ts";
import { deriveSidebarGroupRooms, roomTimestampMs } from "./derive.ts";
import {
  createLatestLeaderQueue,
  type LatestLeaderQueue,
  type RoomLeaderQueueState,
} from "./reply-target.ts";

const MESSAGE_PAGE_LIMIT = 80;
const LAST_READ_STORAGE_KEY = "codexhost.groups.lastReadSeq.v1";
const SHOW_IN_SIDEBAR_STORAGE_KEY = "codexhost.groups.showInSidebar.v1";
const WAKE_SUPPRESS_TTL_MS = 30 * 60_000;
const REPLY_SUPPRESS_GRACE_MS = 15_000;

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
    const raw = window.localStorage.getItem(LAST_READ_STORAGE_KEY);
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
    window.localStorage.setItem(LAST_READ_STORAGE_KEY, JSON.stringify(map));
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
  readonly hasMoreByRoom: Readonly<Record<string, boolean>>;
  readonly loadingRoomId: string | null;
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
  readonly renameRoomId: string | null;
  readonly deleteRoomId: string | null;
  /** Whether Group Chats are shown in the sidebar (togglable from sidebar or Settings -> Appearance). */
  readonly showInSidebar: boolean;
  /** Monotonic sequence for the one-shot "Hidden, re-enable in Settings" toast. */
  readonly hideToastSeq: number | null;
  /** Shell-overlay notice toast that survives main-panel unmount (e.g. thread jumps). */
  readonly noticeToast: { readonly seq: number; readonly text: string } | null;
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
  for (const msg of incoming) bySeq.set(msg.seq, msg);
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
  if (incoming.memoryVersion < existing.memoryVersion) {
    return {
      ...incoming,
      memoryVersion: existing.memoryVersion,
    };
  }
  return incoming;
}

export interface GroupScrollState {
  readonly scrollTop: number;
  readonly followingTail: boolean;
}

export interface GroupStoreCallbacks {
  readonly selectGroupPanel: () => void;
  readonly closeGroupPanelIfActive: () => void;
  readonly openNativeThread: (threadId: string) => void;
  readonly isGroupPanelActive: () => boolean;
  readonly markMemberSessionsRead: (threadIds: readonly string[]) => void;
  readonly onShowInSidebarChange?: (visible: boolean) => void;
}

export class GroupStore {
  readonly store: SnapshotStore<GroupStoreState> = createSnapshotStore<GroupStoreState>({
    rooms: [],
    listStatus: "idle",
    listError: null,
    failedHostIds: [],
    activeRoomId: null,
    lastReadSeqByRoom: readPersistedLastReadSeq(),
    messagesByRoom: {},
    hasMoreByRoom: {},
    loadingRoomId: null,
    loadingOlderRoomId: null,
    roomError: null,
    stopErrorByRoom: {},
    pendingLeaderByRoom: {},
    leaderErrorByRoom: {},
    returnToGroupRoomId: null,
    returnToGroupThreadId: null,
    dismissedReturnKeys: [],
    createModalOpen: false,
    renameRoomId: null,
    deleteRoomId: null,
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

  private listInflight: Promise<readonly GroupRoom[]> | undefined;
  private listStale = false;
  private listEpoch = 0;
  private roomInflight = new Map<string, Promise<void>>();
  private roomStale = new Set<string>();
  private roomEpoch = new Map<string, number>();
  private messageWindowGen = new Map<string, number>();
  private hideToastCounter = 0;
  private noticeToastCounter = 0;
  private leaderErrorCounter = 0;
  private readonly leaderErrorRawByRoom = new Map<string, unknown>();
  private readonly notifiedLeaderErrorSeqByRoom = new Map<string, number>();
  private readonly deletedRoomIds = new Set<string>();
  private readonly leaderQueue: LatestLeaderQueue = createLatestLeaderQueue({
    onStateChange: (roomId, state) => {
      this.syncRoomLeaderQueueState(roomId, state);
    },
  });
  /** Per-room reading scroll memory so revisiting a group restores where the reader left off. */
  private scrollStateByRoom = new Map<string, GroupScrollState>();
  /** Member Thread IDs currently expected to complete a group-triggered Turn, mapped to expiry timestamp. */
  private suppressedMemberThreads = new Map<string, number>();

  constructor(private readonly callbacks: GroupStoreCallbacks) {}

  getScrollState(roomId: string): GroupScrollState | undefined {
    return this.scrollStateByRoom.get(roomId);
  }

  saveScrollState(roomId: string, state: GroupScrollState): void {
    this.scrollStateByRoom.set(roomId, state);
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
    const existingRoom = this.store.getSnapshot().rooms.find((room) => room.roomId === roomId);
    this.store.update((draft) => {
      draft.activeRoomId = roomId;
      draft.roomError = null;
      draft.returnToGroupRoomId = null;
      draft.returnToGroupThreadId = null;
    });
    if (existingRoom !== undefined) {
      this.markRoomRead(roomId, existingRoom.lastSeq);
    }
    this.callbacks.selectGroupPanel();
    void this.loadRoom(roomId).catch(() => undefined);
  }

  /** Sync read cursor when the user switches back into the Group Chat panel. */
  handleGroupPanelActive(active: boolean): void {
    if (!active) return;
    const state = this.store.getSnapshot();
    if (state.activeRoomId === null) return;
    const room = state.rooms.find((item) => item.roomId === state.activeRoomId);
    if (room !== undefined) {
      this.markRoomRead(room.roomId, room.lastSeq);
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

  loadRoom(roomId: string): Promise<void> {
    const existing = this.roomInflight.get(roomId);
    if (existing !== undefined) {
      this.roomStale.add(roomId);
      return existing;
    }
    this.roomStale.delete(roomId);
    const reqRoomEpoch = this.roomEpoch.get(roomId) ?? 0;
    this.store.update((draft) => {
      if (draft.messagesByRoom[roomId] === undefined) {
        draft.loadingRoomId = roomId;
      }
      draft.roomError = null;
    });
    const op = groupsApi
      .get({ roomId, limit: MESSAGE_PAGE_LIMIT })
      .then(({ room, messages, hasMore }) => {
        if ((this.roomEpoch.get(roomId) ?? 0) !== reqRoomEpoch) {
          this.roomStale.add(roomId);
        }
        if (room !== null) this.upsertRoom(room);
        this.store.update((draft) => {
          const prev = draft.messagesByRoom[roomId];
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
              this.messageWindowGen.set(roomId, (this.messageWindowGen.get(roomId) ?? 0) + 1);
              draft.messagesByRoom = { ...draft.messagesByRoom, [roomId]: [...messages] };
              draft.hasMoreByRoom = { ...draft.hasMoreByRoom, [roomId]: hasMore };
            }
          } else {
            const merged = mergeMessages(prev, messages);
            draft.messagesByRoom = {
              ...draft.messagesByRoom,
              [roomId]: merged,
            };
            draft.hasMoreByRoom = {
              ...draft.hasMoreByRoom,
              [roomId]:
                prevFirstSeq !== undefined &&
                nextFirstSeq !== undefined &&
                prevFirstSeq < nextFirstSeq
                  ? (draft.hasMoreByRoom[roomId] ?? prevFirstSeq > 1)
                  : hasMore,
            };
          }
          if (draft.loadingRoomId === roomId) draft.loadingRoomId = null;
        });
      })
      .catch((error: unknown) => {
        this.store.update((draft) => {
          if (draft.loadingRoomId === roomId) draft.loadingRoomId = null;
          if (draft.activeRoomId === roomId) {
            draft.roomError = error instanceof Error ? error.message : String(error);
          }
        });
        throw error;
      })
      .finally(() => {
        this.roomInflight.delete(roomId);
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
      this.store.update((draft) => {
        draft.messagesByRoom = {
          ...draft.messagesByRoom,
          [roomId]: mergeMessages(draft.messagesByRoom[roomId], messages),
        };
        draft.hasMoreByRoom = {
          ...draft.hasMoreByRoom,
          [roomId]: hasMore,
        };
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

  /**
   * Queue a per-room leader-mode update on the store so ordering and retained failures survive
   * switching rooms or unmounting/remounting the group chat page.
   */
  selectRoomLeader(roomId: string, leaderMemberId: string | null): void {
    const savedLeaderId =
      this.store.getSnapshot().rooms.find((item) => item.roomId === roomId)?.leaderMemberId ?? null;
    this.leaderQueue.select(roomId, leaderMemberId, savedLeaderId, async (nextLeaderId) => {
      const { room } = await groupsApi.update({ roomId, leaderMemberId: nextLeaderId });
      if (this.deletedRoomIds.has(roomId)) return;
      if (!this.store.getSnapshot().rooms.some((item) => item.roomId === roomId)) return;
      this.listEpoch += 1;
      this.roomEpoch.set(roomId, (this.roomEpoch.get(roomId) ?? 0) + 1);
      this.upsertRoom(room);
    });
  }

  clearRoomLeaderError(roomId: string): void {
    this.leaderQueue.clearError(roomId);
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
    const { room } = await groupsApi.updateMember(params);
    this.upsertRoom(room);
    return room;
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
    void this.refreshRooms().catch(() => undefined);
    const activeRoomId = this.store.getSnapshot().activeRoomId;
    if (activeRoomId !== null && reboundRoomIds.has(activeRoomId)) {
      void this.loadRoom(activeRoomId).catch(() => undefined);
    }
  }

  async postMessage(params: GroupsPostMessageParams): Promise<GroupMessage> {
    const { room, message, awakenedMemberIds } = await groupsApi.postMessage(params);
    if (awakenedMemberIds.length > 0) {
      const awakenedSet = new Set(awakenedMemberIds);
      const threadIds = room.members
        .filter((member) => awakenedSet.has(member.memberId))
        .map((member) => member.threadId);
      this.suppressMemberCompletionUnread(threadIds, WAKE_SUPPRESS_TTL_MS);
    }
    this.upsertRoom(room);
    this.markRoomRead(room.roomId, room.lastSeq);
    let needsRefresh = false;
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
        this.messageWindowGen.set(room.roomId, (this.messageWindowGen.get(room.roomId) ?? 0) + 1);
        draft.messagesByRoom = { ...draft.messagesByRoom, [room.roomId]: [message] };
        draft.hasMoreByRoom = { ...draft.hasMoreByRoom, [room.roomId]: message.seq > 1 };
        needsRefresh = true;
      } else {
        const wasEmpty = prev === undefined || prev.length === 0;
        draft.messagesByRoom = {
          ...draft.messagesByRoom,
          [room.roomId]: mergeMessages(prev, [message]),
        };
        if (wasEmpty && message.seq > 1) {
          draft.hasMoreByRoom = { ...draft.hasMoreByRoom, [room.roomId]: true };
          needsRefresh = true;
        }
      }
    });
    if (needsRefresh) {
      void this.loadRoom(room.roomId).catch(() => undefined);
    }
    return message;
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

  /** Called when the user navigates to another native session. */
  reconcileActiveSession(sessionId: string | undefined): void {
    if (sessionId !== undefined && !this.callbacks.isGroupPanelActive()) {
      // Opening a Thread directly in 1:1 releases any prior group suppression so private turns stay normal.
      this.suppressedMemberThreads.delete(sessionId);
    }
  }

  openCreateModal(): void {
    this.store.update((draft) => {
      draft.createModalOpen = true;
    });
  }

  closeCreateModal(): void {
    this.store.update((draft) => {
      draft.createModalOpen = false;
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
  showNotice(text: string): void {
    this.noticeToastCounter += 1;
    const seq = this.noticeToastCounter;
    this.store.update((draft) => {
      draft.noticeToast = { seq, text };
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

  private syncSidebarRooms(rooms: readonly GroupRoom[], showInSidebar?: boolean): void {
    const visible = showInSidebar ?? this.store.getSnapshot().showInSidebar;
    this.sidebarRooms.set(visible ? deriveSidebarGroupRooms(rooms) : []);
  }

  private syncSidebarStatus(showInSidebar?: boolean): void {
    const snap = this.store.getSnapshot();
    const visible = showInSidebar ?? snap.showInSidebar;
    this.sidebarStatus.set(
      visible
        ? {
            loading: snap.listStatus === "loading",
            listError: snap.listStatus === "error",
            failedHostIds: snap.failedHostIds,
          }
        : { loading: false, listError: false, failedHostIds: [] },
    );
  }

  /** Realtime push handler for `codexhost/groups/changed`. */
  handleGroupsChanged(roomId?: string): void {
    void this.refreshRooms().catch(() => undefined);
    const activeRoomId = this.store.getSnapshot().activeRoomId;
    if (activeRoomId !== null && (roomId === undefined || roomId === activeRoomId)) {
      void this.loadRoom(activeRoomId).catch(() => undefined);
    }
  }

  private isViewingRoom(roomId: string): boolean {
    return this.store.getSnapshot().activeRoomId === roomId && this.callbacks.isGroupPanelActive();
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

  private replaceRooms(rooms: readonly GroupRoom[], failedHostIds: readonly string[] = []): void {
    const prevRooms = this.store.getSnapshot().rooms;
    this.trackGroupMemberActivity(prevRooms, rooms);
    const sorted = sortRooms(rooms);
    const prevLastRead = this.store.getSnapshot().lastReadSeqByRoom;
    let nextLastRead: Record<string, number> | null = null;
    for (const room of sorted) {
      const recorded = prevLastRead[room.roomId];
      if (recorded === undefined || (this.isViewingRoom(room.roomId) && recorded < room.lastSeq)) {
        nextLastRead ??= { ...prevLastRead };
        nextLastRead[room.roomId] = room.lastSeq;
      }
    }
    this.store.update((draft) => {
      draft.rooms = sorted;
      draft.listStatus = "ready";
      draft.listError = null;
      draft.failedHostIds = [...failedHostIds];
      if (nextLastRead !== null) draft.lastReadSeqByRoom = nextLastRead;
      if (
        draft.returnToGroupRoomId !== null &&
        !sorted.some((room) => room.roomId === draft.returnToGroupRoomId)
      ) {
        draft.returnToGroupRoomId = null;
        draft.returnToGroupThreadId = null;
      }
    });
    if (nextLastRead !== null) writePersistedLastReadSeq(nextLastRead);
    this.syncSidebarRooms(sorted);
    this.syncSidebarStatus();
  }

  private upsertRoom(room: GroupRoom): void {
    const current = this.store.getSnapshot().rooms;
    const existing = current.find((item) => item.roomId === room.roomId);
    const merged = mergeRoomSnapshot(existing, room);
    this.trackGroupMemberActivity(current, [merged]);
    const next = sortRooms([...current.filter((item) => item.roomId !== merged.roomId), merged]);
    const prevLastRead = this.store.getSnapshot().lastReadSeqByRoom;
    const recorded = prevLastRead[merged.roomId];
    const shouldAdvanceRead =
      recorded === undefined || (this.isViewingRoom(merged.roomId) && recorded < merged.lastSeq);
    const nextLastRead = shouldAdvanceRead
      ? { ...prevLastRead, [merged.roomId]: merged.lastSeq }
      : null;
    let statusChanged = false;
    this.store.update((draft) => {
      draft.rooms = next;
      if (draft.listStatus !== "ready") {
        draft.listStatus = "ready";
        draft.listError = null;
        statusChanged = true;
      }
      if (nextLastRead !== null) draft.lastReadSeqByRoom = nextLastRead;
    });
    if (nextLastRead !== null) writePersistedLastReadSeq(nextLastRead);
    this.syncSidebarRooms(next);
    if (statusChanged) this.syncSidebarStatus();
  }

  private removeRoomLocal(roomId: string): void {
    this.deletedRoomIds.add(roomId);
    this.leaderQueue.clearRoom(roomId);
    this.leaderErrorRawByRoom.delete(roomId);
    this.notifiedLeaderErrorSeqByRoom.delete(roomId);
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
      const { [roomId]: _removedMore, ...restMore } = draft.hasMoreByRoom;
      const { [roomId]: _removedStopError, ...restStopError } = draft.stopErrorByRoom;
      draft.messagesByRoom = restMsgs;
      draft.hasMoreByRoom = restMore;
      draft.stopErrorByRoom = restStopError;
    });
    if (removedReadEntry) writePersistedLastReadSeq(restLastRead);
    this.scrollStateByRoom.delete(roomId);
    this.syncSidebarRooms(next);
  }
}
