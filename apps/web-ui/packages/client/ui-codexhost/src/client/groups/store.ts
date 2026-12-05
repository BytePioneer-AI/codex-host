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
  GroupTask,
  GroupsAddMemberParams,
  GroupsCreateParams,
  GroupsCreateTaskParams,
  GroupsDeleteTaskParams,
  GroupsPostMessageParams,
  GroupsReadMemoryResult,
  GroupsUpdateMemberParams,
  GroupsUpdateMemoryParams,
  GroupsUpdateMemoryResult,
  GroupsUpdateParams,
  GroupsUpdateTaskParams,
} from "@codexhost/shared-contracts";
import { groupsApi } from "./api.ts";
import { deriveSidebarGroupRooms, roomTimestampMs } from "./derive.ts";

const MESSAGE_PAGE_LIMIT = 80;
const LAST_READ_STORAGE_KEY = "codexhost.groups.lastReadSeq.v1";
const SHOW_IN_SIDEBAR_STORAGE_KEY = "codexhost.groups.showInSidebar.v1";
const TASK_BOARD_OPEN_STORAGE_KEY = "codexhost.groups.taskBoardOpen.v1";
const WAKE_SUPPRESS_TTL_MS = 30 * 60_000;
const REPLY_SUPPRESS_GRACE_MS = 15_000;

function readPersistedTaskBoardOpen(): boolean {
  try {
    if (typeof window === "undefined") return false;
    const raw = window.localStorage.getItem(TASK_BOARD_OPEN_STORAGE_KEY);
    return raw === "true" || raw === "1";
  } catch {
    return false;
  }
}

function writePersistedTaskBoardOpen(open: boolean): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(TASK_BOARD_OPEN_STORAGE_KEY, open ? "true" : "false");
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

export interface GroupStoreState {
  readonly rooms: readonly GroupRoom[];
  readonly listStatus: "idle" | "loading" | "ready" | "error";
  readonly listError: string | null;
  readonly failedHostIds: readonly string[];
  readonly activeRoomId: string | null;
  readonly lastReadSeqByRoom: Readonly<Record<string, number>>;
  readonly messagesByRoom: Readonly<Record<string, readonly GroupMessage[]>>;
  readonly hasMoreByRoom: Readonly<Record<string, boolean>>;
  readonly tasksByRoom: Readonly<Record<string, readonly GroupTask[]>>;
  readonly boardVersionByRoom: Readonly<Record<string, number>>;
  readonly loadingTasksRoomId: string | null;
  readonly tasksErrorByRoom: Readonly<Record<string, string | null>>;
  readonly taskBoardOpen: boolean;
  readonly loadingRoomId: string | null;
  readonly loadingOlderRoomId: string | null;
  readonly roomError: string | null;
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
    const newerMemory = incoming.memoryVersion > existing.memoryVersion;
    const newerBoard = incoming.boardVersion > existing.boardVersion;
    if (newerMemory || newerBoard) {
      return {
        ...existing,
        ...(newerMemory ? { memoryVersion: incoming.memoryVersion } : {}),
        ...(newerBoard
          ? {
              boardVersion: incoming.boardVersion,
              ...(incoming.boardSha256 !== undefined ? { boardSha256: incoming.boardSha256 } : {}),
            }
          : {}),
        updatedAt:
          roomTimestampMs(incoming.updatedAt) > roomTimestampMs(existing.updatedAt)
            ? incoming.updatedAt
            : existing.updatedAt,
      };
    }
    return existing;
  }
  const preserveMemory = incoming.memoryVersion < existing.memoryVersion;
  const preserveBoard = incoming.boardVersion < existing.boardVersion;
  if (preserveMemory || preserveBoard) {
    return {
      ...incoming,
      ...(preserveMemory ? { memoryVersion: existing.memoryVersion } : {}),
      ...(preserveBoard
        ? {
            boardVersion: existing.boardVersion,
            ...(existing.boardSha256 !== undefined ? { boardSha256: existing.boardSha256 } : {}),
          }
        : {}),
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

/**
 * Prune historical task deletion watermarks and entity versions covered by an authoritative full
 * snapshot once no single-task mutations remain in flight for the room.
 * Returns whether pruning ran so callers can drop empty deletion maps cleanly.
 */
export function pruneSettledTaskWatermarks(options: {
  readonly boardVersion: number;
  readonly activeTaskIds: ReadonlySet<string>;
  readonly deletedVersions: Map<string, number>;
  readonly entityVersions: Map<string, number>;
  readonly hasInFlightMutations: boolean;
}): boolean {
  if (options.hasInFlightMutations) return false;
  for (const [taskId, deletedVer] of options.deletedVersions) {
    if (deletedVer <= options.boardVersion && !options.activeTaskIds.has(taskId)) {
      options.deletedVersions.delete(taskId);
    }
  }
  for (const [knownTaskId, knownVer] of options.entityVersions) {
    if (knownVer <= options.boardVersion && !options.activeTaskIds.has(knownTaskId)) {
      options.entityVersions.delete(knownTaskId);
    }
  }
  return true;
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
    tasksByRoom: {},
    boardVersionByRoom: {},
    loadingTasksRoomId: null,
    tasksErrorByRoom: {},
    taskBoardOpen: readPersistedTaskBoardOpen(),
    loadingRoomId: null,
    loadingOlderRoomId: null,
    roomError: null,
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
  private roomInflight = new Map<string, Promise<void>>();
  private roomStale = new Set<string>();
  private tasksInflight = new Map<string, Promise<readonly GroupTask[]>>();
  private tasksStale = new Set<string>();
  /** Per-room per-task committed boardVersion so out-of-order single-task writes cannot regress newer edits. */
  private taskEntityVersionByRoom = new Map<string, Map<string, number>>();
  /** Per-room deleted task boardVersions so stale create/update responses cannot resurrect removed tasks. */
  private deletedTaskVersionByRoom = new Map<string, Map<string, number>>();
  /** Highest boardVersion observed from an authoritative full `listTasks` snapshot per room. */
  private lastFullSnapshotVersionByRoom = new Map<string, number>();
  /** Active in-flight single-task mutations per room; watermarks are pruned only when zero. */
  private inFlightTaskMutationsByRoom = new Map<string, number>();
  private messageWindowGen = new Map<string, number>();
  private hideToastCounter = 0;
  private noticeToastCounter = 0;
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
    this.store.update((draft) => {
      if (draft.listStatus !== "ready") draft.listStatus = "loading";
      draft.listError = null;
    });
    this.syncSidebarStatus();
    const op = groupsApi
      .list({})
      .then(({ rooms, failedHostIds }) => {
        this.replaceRooms(rooms, failedHostIds ?? []);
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
    void this.loadTasks(roomId).catch(() => undefined);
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
    this.store.update((draft) => {
      if (draft.messagesByRoom[roomId] === undefined) {
        draft.loadingRoomId = roomId;
      }
      draft.roomError = null;
    });
    const op = groupsApi
      .get({ roomId, limit: MESSAGE_PAGE_LIMIT })
      .then(({ room, messages, hasMore }) => {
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
    this.upsertRoom(room);
    this.store.update((draft) => {
      draft.createModalOpen = false;
      draft.messagesByRoom = { ...draft.messagesByRoom, [room.roomId]: [] };
      draft.hasMoreByRoom = { ...draft.hasMoreByRoom, [room.roomId]: false };
      draft.tasksByRoom = { ...draft.tasksByRoom, [room.roomId]: [] };
      draft.boardVersionByRoom = { ...draft.boardVersionByRoom, [room.roomId]: room.boardVersion };
      draft.tasksErrorByRoom = { ...draft.tasksErrorByRoom, [room.roomId]: null };
    });
    this.openRoom(room.roomId);
    return room;
  }

  async updateRoom(params: GroupsUpdateParams): Promise<GroupRoom> {
    const { room } = await groupsApi.update(params);
    this.upsertRoom(room);
    return room;
  }

  readMemory(roomId: string): Promise<GroupsReadMemoryResult> {
    return groupsApi.readMemory({ roomId });
  }

  async updateMemory(params: GroupsUpdateMemoryParams): Promise<GroupsUpdateMemoryResult> {
    const result = await groupsApi.updateMemory(params);
    this.upsertRoom(result.room);
    return result;
  }

  setTaskBoardOpen(open: boolean): void {
    const prev = this.store.getSnapshot().taskBoardOpen;
    writePersistedTaskBoardOpen(open);
    if (prev !== open) {
      this.store.update((draft) => {
        draft.taskBoardOpen = open;
      });
    }
    if (open) {
      const activeRoomId = this.store.getSnapshot().activeRoomId;
      if (activeRoomId !== null) {
        void this.loadTasks(activeRoomId).catch(() => undefined);
      }
    }
  }

  toggleTaskBoard(): void {
    this.setTaskBoardOpen(!this.store.getSnapshot().taskBoardOpen);
  }

  loadTasks(
    roomId: string,
    options?: { readonly dedupeInflight?: boolean | undefined },
  ): Promise<readonly GroupTask[]> {
    const existing = this.tasksInflight.get(roomId);
    if (existing !== undefined) {
      if (options?.dedupeInflight !== true) {
        this.tasksStale.add(roomId);
      }
      return existing;
    }
    this.tasksStale.delete(roomId);
    this.store.update((draft) => {
      if (draft.tasksByRoom[roomId] === undefined) {
        draft.loadingTasksRoomId = roomId;
      }
      if (draft.tasksErrorByRoom[roomId] !== null) {
        draft.tasksErrorByRoom = { ...draft.tasksErrorByRoom, [roomId]: null };
      }
    });
    const op = groupsApi
      .listTasks({ roomId })
      .then(({ tasks, boardVersion }) => {
        let shouldResync = false;
        this.store.update((draft) => {
          const currentVersion = draft.boardVersionByRoom[roomId];
          if (currentVersion !== undefined && boardVersion < currentVersion) {
            // A newer mutation or snapshot already committed while this listTasks request was in flight.
            if (draft.loadingTasksRoomId === roomId) draft.loadingTasksRoomId = null;
            shouldResync = true;
            return;
          }
          const entityVersions =
            this.taskEntityVersionByRoom.get(roomId) ?? new Map<string, number>();
          this.taskEntityVersionByRoom.set(roomId, entityVersions);
          const deletedVersions =
            this.deletedTaskVersionByRoom.get(roomId) ?? new Map<string, number>();
          // Advance deletion watermarks up to the full snapshot version instead of clearing them,
          // so delayed pre-delete updateTask responses cannot resurrect a deleted task.
          for (const [taskId, deletedVer] of deletedVersions) {
            if (deletedVer < boardVersion) {
              deletedVersions.set(taskId, boardVersion);
            }
          }
          // Preserve any per-task mutation already committed at a strictly newer boardVersion,
          // and drop tasks deleted at a strictly newer boardVersion.
          const mergedById = new Map<string, GroupTask>();
          const snapshotTaskIds = new Set<string>();
          for (const item of tasks) {
            snapshotTaskIds.add(item.taskId);
            const deletedVer = deletedVersions.get(item.taskId);
            if (deletedVer !== undefined && deletedVer > boardVersion) continue;
            mergedById.set(item.taskId, item);
            const knownVer = entityVersions.get(item.taskId) ?? -1;
            if (boardVersion >= knownVer) entityVersions.set(item.taskId, boardVersion);
          }
          // For previously known tasks absent from this full snapshot at `<= boardVersion`,
          // record a deletion watermark at `boardVersion` so older in-flight deltas cannot resurrect them.
          for (const [knownTaskId, knownVer] of entityVersions) {
            if (!snapshotTaskIds.has(knownTaskId) && knownVer <= boardVersion) {
              const prevDeletedVer = deletedVersions.get(knownTaskId) ?? -1;
              if (boardVersion > prevDeletedVer) {
                deletedVersions.set(knownTaskId, boardVersion);
              }
            }
          }
          if (deletedVersions.size > 0) {
            this.deletedTaskVersionByRoom.set(roomId, deletedVersions);
          }
          const prevTasks = draft.tasksByRoom[roomId] ?? [];
          for (const prevItem of prevTasks) {
            const knownVer = entityVersions.get(prevItem.taskId);
            if (knownVer !== undefined && knownVer > boardVersion) {
              const deletedVer = deletedVersions.get(prevItem.taskId);
              if (deletedVer === undefined || deletedVer < knownVer) {
                mergedById.set(prevItem.taskId, prevItem);
              }
            }
          }
          const prevFullSnapshotVer = this.lastFullSnapshotVersionByRoom.get(roomId) ?? -1;
          if (boardVersion > prevFullSnapshotVer) {
            this.lastFullSnapshotVersionByRoom.set(roomId, boardVersion);
          }
          const activeTaskIds = new Set(mergedById.keys());
          if (
            pruneSettledTaskWatermarks({
              boardVersion,
              activeTaskIds,
              deletedVersions,
              entityVersions,
              hasInFlightMutations: (this.inFlightTaskMutationsByRoom.get(roomId) ?? 0) > 0,
            }) &&
            deletedVersions.size === 0
          ) {
            this.deletedTaskVersionByRoom.delete(roomId);
          }
          const nextTasks = [...mergedById.values()].sort((a, b) => a.shortId - b.shortId);
          draft.tasksByRoom = { ...draft.tasksByRoom, [roomId]: nextTasks };
          draft.boardVersionByRoom = {
            ...draft.boardVersionByRoom,
            [roomId]: Math.max(currentVersion ?? 0, boardVersion),
          };
          draft.tasksErrorByRoom = { ...draft.tasksErrorByRoom, [roomId]: null };
          if (draft.loadingTasksRoomId === roomId) draft.loadingTasksRoomId = null;
        });
        if (shouldResync) {
          this.tasksStale.add(roomId);
        }
        return this.store.getSnapshot().tasksByRoom[roomId] ?? tasks;
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.store.update((draft) => {
          if (draft.loadingTasksRoomId === roomId) draft.loadingTasksRoomId = null;
          draft.tasksErrorByRoom = { ...draft.tasksErrorByRoom, [roomId]: message };
        });
        throw error;
      })
      .finally(() => {
        this.tasksInflight.delete(roomId);
        if (this.tasksStale.has(roomId)) {
          this.tasksStale.delete(roomId);
          void this.loadTasks(roomId).catch(() => undefined);
        }
      });
    this.tasksInflight.set(roomId, op);
    return op;
  }

  private commitTaskDelta(roomId: string, boardVersion: number, task: GroupTask): void {
    const entityVersions = this.taskEntityVersionByRoom.get(roomId) ?? new Map<string, number>();
    this.taskEntityVersionByRoom.set(roomId, entityVersions);
    const deletedVer = this.deletedTaskVersionByRoom.get(roomId)?.get(task.taskId);
    if (deletedVer !== undefined && deletedVer >= boardVersion) {
      this.store.update((draft) => {
        const currentVersion = draft.boardVersionByRoom[roomId] ?? 0;
        if (boardVersion > currentVersion) {
          draft.boardVersionByRoom = { ...draft.boardVersionByRoom, [roomId]: boardVersion };
        }
      });
      return;
    }
    const existingEntityVer = entityVersions.get(task.taskId);
    const lastFullSnapshotVer = this.lastFullSnapshotVersionByRoom.get(roomId);
    if (
      lastFullSnapshotVer !== undefined &&
      boardVersion <= lastFullSnapshotVer &&
      existingEntityVer === undefined
    ) {
      // An authoritative full snapshot at >= boardVersion already omitted this task
      // (e.g. it was created and deleted before this delayed create/update response arrived).
      return;
    }
    if (existingEntityVer !== undefined && existingEntityVer > boardVersion) {
      // Stale response for the same task; keep newer task state without dropping unrelated tasks.
      this.store.update((draft) => {
        const currentVersion = draft.boardVersionByRoom[roomId] ?? 0;
        if (boardVersion > currentVersion) {
          draft.boardVersionByRoom = { ...draft.boardVersionByRoom, [roomId]: boardVersion };
        }
      });
      return;
    }
    entityVersions.set(task.taskId, boardVersion);
    this.store.update((draft) => {
      const prev = draft.tasksByRoom[roomId] ?? [];
      const exists = prev.some((item) => item.taskId === task.taskId);
      const next = exists
        ? prev.map((item) => (item.taskId === task.taskId ? task : item))
        : [...prev, task].sort((a, b) => a.shortId - b.shortId);
      const currentVersion = draft.boardVersionByRoom[roomId] ?? 0;
      draft.tasksByRoom = { ...draft.tasksByRoom, [roomId]: next };
      draft.boardVersionByRoom = {
        ...draft.boardVersionByRoom,
        [roomId]: Math.max(currentVersion, boardVersion),
      };
      draft.tasksErrorByRoom = { ...draft.tasksErrorByRoom, [roomId]: null };
    });
  }

  private async trackTaskMutation<T>(roomId: string, run: () => Promise<T>): Promise<T> {
    const prev = this.inFlightTaskMutationsByRoom.get(roomId) ?? 0;
    this.inFlightTaskMutationsByRoom.set(roomId, prev + 1);
    try {
      return await run();
    } finally {
      const remaining = (this.inFlightTaskMutationsByRoom.get(roomId) ?? 1) - 1;
      if (remaining <= 0) this.inFlightTaskMutationsByRoom.delete(roomId);
      else this.inFlightTaskMutationsByRoom.set(roomId, remaining);
    }
  }

  async createTask(params: GroupsCreateTaskParams): Promise<GroupTask> {
    return this.trackTaskMutation(params.roomId, async () => {
      const { room, boardVersion, task } = await groupsApi.createTask(params);
      this.commitTaskDelta(room.roomId, boardVersion, task);
      this.upsertRoom(room);
      return task;
    });
  }

  async updateTask(params: GroupsUpdateTaskParams): Promise<GroupTask> {
    return this.trackTaskMutation(params.roomId, async () => {
      const { room, boardVersion, task } = await groupsApi.updateTask(params);
      this.commitTaskDelta(room.roomId, boardVersion, task);
      this.upsertRoom(room);
      return task;
    });
  }

  async deleteTask(params: GroupsDeleteTaskParams): Promise<boolean> {
    return this.trackTaskMutation(params.roomId, async () => {
      const { room, boardVersion, deleted } = await groupsApi.deleteTask(params);
      if (deleted) {
        const deletedVersions =
          this.deletedTaskVersionByRoom.get(room.roomId) ?? new Map<string, number>();
        this.deletedTaskVersionByRoom.set(room.roomId, deletedVersions);
        const prevDeletedVer = deletedVersions.get(params.taskId) ?? -1;
        deletedVersions.set(params.taskId, Math.max(prevDeletedVer, boardVersion));
        const entityVer = this.taskEntityVersionByRoom.get(room.roomId)?.get(params.taskId);
        this.store.update((draft) => {
          const currentVersion = draft.boardVersionByRoom[room.roomId] ?? 0;
          if (entityVer === undefined || entityVer <= boardVersion) {
            const prev = draft.tasksByRoom[room.roomId] ?? [];
            draft.tasksByRoom = {
              ...draft.tasksByRoom,
              [room.roomId]: prev.filter((item) => item.taskId !== params.taskId),
            };
          }
          draft.boardVersionByRoom = {
            ...draft.boardVersionByRoom,
            [room.roomId]: Math.max(currentVersion, boardVersion),
          };
          draft.tasksErrorByRoom = { ...draft.tasksErrorByRoom, [room.roomId]: null };
        });
      }
      this.upsertRoom(room);
      return deleted;
    });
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
      void this.loadTasks(activeRoomId).catch(() => undefined);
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
    const activeRoomId = this.store.getSnapshot().activeRoomId;
    if (activeRoomId !== null) {
      const activeRoom = sorted.find((room) => room.roomId === activeRoomId);
      const cachedVersion = this.store.getSnapshot().boardVersionByRoom[activeRoomId];
      if (
        activeRoom !== undefined &&
        cachedVersion !== undefined &&
        activeRoom.boardVersion > cachedVersion
      ) {
        void this.loadTasks(activeRoomId).catch(() => undefined);
      }
    }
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
    const snapshot = this.store.getSnapshot();
    const cachedVersion = snapshot.boardVersionByRoom[merged.roomId];
    if (
      snapshot.activeRoomId === merged.roomId &&
      cachedVersion !== undefined &&
      merged.boardVersion > cachedVersion
    ) {
      void this.loadTasks(merged.roomId).catch(() => undefined);
    }
  }

  private removeRoomLocal(roomId: string): void {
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
      const { [roomId]: _removedTasks, ...restTasks } = draft.tasksByRoom;
      const { [roomId]: _removedBoardVer, ...restBoardVer } = draft.boardVersionByRoom;
      const { [roomId]: _removedTasksErr, ...restTasksErr } = draft.tasksErrorByRoom;
      draft.messagesByRoom = restMsgs;
      draft.hasMoreByRoom = restMore;
      draft.tasksByRoom = restTasks;
      draft.boardVersionByRoom = restBoardVer;
      draft.tasksErrorByRoom = restTasksErr;
      if (draft.loadingTasksRoomId === roomId) draft.loadingTasksRoomId = null;
    });
    if (removedReadEntry) writePersistedLastReadSeq(restLastRead);
    this.scrollStateByRoom.delete(roomId);
    this.taskEntityVersionByRoom.delete(roomId);
    this.deletedTaskVersionByRoom.delete(roomId);
    this.lastFullSnapshotVersionByRoom.delete(roomId);
    this.inFlightTaskMutationsByRoom.delete(roomId);
    this.tasksStale.delete(roomId);
    this.syncSidebarRooms(next);
  }
}
