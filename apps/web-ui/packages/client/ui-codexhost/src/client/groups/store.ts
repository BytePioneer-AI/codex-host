/**
 * Shared client store for Multi-Harness Group Chat rooms, messages, modal overlays,
 * and lightweight `returnToGroupRoomId` navigation memory.
 */
import { createSnapshotStore, type SnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SidebarGroupRoomItem } from "@deepseek-ai/dsh-client-ui-workspace/client";
import type {
  GroupMessage,
  GroupRoom,
  GroupsAddMemberParams,
  GroupsCreateParams,
  GroupsPostMessageParams,
  GroupsUpdateMemberParams,
  GroupsUpdateParams,
} from "@codexhost/shared-contracts";
import { groupsApi } from "./api.ts";
import { deriveSidebarGroupRooms, roomTimestampMs } from "./derive.ts";

const MESSAGE_PAGE_LIMIT = 80;

export interface GroupStoreState {
  readonly rooms: readonly GroupRoom[];
  readonly listStatus: "idle" | "loading" | "ready" | "error";
  readonly listError: string | null;
  readonly activeRoomId: string | null;
  readonly messagesByRoom: Readonly<Record<string, readonly GroupMessage[]>>;
  readonly hasMoreByRoom: Readonly<Record<string, boolean>>;
  readonly loadingRoomId: string | null;
  readonly loadingOlderRoomId: string | null;
  readonly roomError: string | null;
  /** Lightweight navigation memory: set when jumping from a group to a member's native Thread. */
  readonly returnToGroupRoomId: string | null;
  readonly returnToGroupThreadId: string | null;
  /** Overlay modals driven from sidebar rows or group page header. */
  readonly createModalOpen: boolean;
  readonly renameRoomId: string | null;
  readonly deleteRoomId: string | null;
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

export interface GroupStoreCallbacks {
  readonly selectGroupPanel: () => void;
  readonly closeGroupPanelIfActive: () => void;
  readonly openNativeThread: (threadId: string) => void;
}

export class GroupStore {
  readonly store: SnapshotStore<GroupStoreState> = createSnapshotStore<GroupStoreState>({
    rooms: [],
    listStatus: "idle",
    listError: null,
    activeRoomId: null,
    messagesByRoom: {},
    hasMoreByRoom: {},
    loadingRoomId: null,
    loadingOlderRoomId: null,
    roomError: null,
    returnToGroupRoomId: null,
    returnToGroupThreadId: null,
    createModalOpen: false,
    renameRoomId: null,
    deleteRoomId: null,
  });

  readonly sidebarRooms: SnapshotStore<readonly SidebarGroupRoomItem[]> = createSnapshotStore<
    readonly SidebarGroupRoomItem[]
  >([]);

  private listInflight: Promise<readonly GroupRoom[]> | undefined;
  private listStale = false;
  private roomInflight = new Map<string, Promise<void>>();
  private roomStale = new Set<string>();
  private messageWindowGen = new Map<string, number>();

  constructor(private readonly callbacks: GroupStoreCallbacks) {}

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
    const op = groupsApi
      .list({})
      .then(({ rooms }) => {
        this.replaceRooms(rooms);
        return this.store.getSnapshot().rooms;
      })
      .catch((error: unknown) => {
        this.store.update((draft) => {
          draft.listStatus = "error";
          draft.listError = error instanceof Error ? error.message : String(error);
        });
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
    this.store.update((draft) => {
      draft.activeRoomId = roomId;
      draft.roomError = null;
      draft.returnToGroupRoomId = null;
      draft.returnToGroupThreadId = null;
    });
    this.callbacks.selectGroupPanel();
    void this.loadRoom(roomId).catch(() => undefined);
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
    });
    this.openRoom(room.roomId);
    return room;
  }

  async updateRoom(params: GroupsUpdateParams): Promise<GroupRoom> {
    const { room } = await groupsApi.update(params);
    this.upsertRoom(room);
    return room;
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
    const { room, message } = await groupsApi.postMessage(params);
    this.upsertRoom(room);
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
    this.store.update((draft) => {
      draft.returnToGroupRoomId = roomId;
      draft.returnToGroupThreadId = threadId;
    });
    this.callbacks.openNativeThread(threadId);
  }

  /** Return to the originating Group Chat from the top return banner. */
  returnToGroup(): void {
    const roomId = this.store.getSnapshot().returnToGroupRoomId;
    if (roomId === null) return;
    this.openRoom(roomId);
  }

  clearReturnToGroup(): void {
    const state = this.store.getSnapshot();
    if (state.returnToGroupRoomId === null && state.returnToGroupThreadId === null) return;
    this.store.update((draft) => {
      draft.returnToGroupRoomId = null;
      draft.returnToGroupThreadId = null;
    });
  }

  /** Called when the user navigates to another native session outside the return target. */
  reconcileActiveSession(sessionId: string | undefined): void {
    const state = this.store.getSnapshot();
    if (state.returnToGroupRoomId === null) return;
    if (sessionId === undefined) return;
    if (state.returnToGroupThreadId !== null && sessionId !== state.returnToGroupThreadId) {
      this.clearReturnToGroup();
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

  /** Realtime push handler for `codexhost/groups/changed`. */
  handleGroupsChanged(roomId?: string): void {
    void this.refreshRooms().catch(() => undefined);
    const activeRoomId = this.store.getSnapshot().activeRoomId;
    if (activeRoomId !== null && (roomId === undefined || roomId === activeRoomId)) {
      void this.loadRoom(activeRoomId).catch(() => undefined);
    }
  }

  private replaceRooms(rooms: readonly GroupRoom[]): void {
    const sorted = sortRooms(rooms);
    this.store.update((draft) => {
      draft.rooms = sorted;
      draft.listStatus = "ready";
      draft.listError = null;
      if (
        draft.returnToGroupRoomId !== null &&
        !sorted.some((room) => room.roomId === draft.returnToGroupRoomId)
      ) {
        draft.returnToGroupRoomId = null;
        draft.returnToGroupThreadId = null;
      }
    });
    this.sidebarRooms.set(deriveSidebarGroupRooms(sorted));
  }

  private upsertRoom(room: GroupRoom): void {
    const current = this.store.getSnapshot().rooms;
    const next = sortRooms([...current.filter((item) => item.roomId !== room.roomId), room]);
    this.store.update((draft) => {
      draft.rooms = next;
      if (draft.listStatus !== "ready") draft.listStatus = "ready";
    });
    this.sidebarRooms.set(deriveSidebarGroupRooms(next));
  }

  private removeRoomLocal(roomId: string): void {
    const next = this.store.getSnapshot().rooms.filter((item) => item.roomId !== roomId);
    this.store.update((draft) => {
      draft.rooms = next;
      if (draft.activeRoomId === roomId) draft.activeRoomId = null;
      if (draft.returnToGroupRoomId === roomId) {
        draft.returnToGroupRoomId = null;
        draft.returnToGroupThreadId = null;
      }
      if (draft.renameRoomId === roomId) draft.renameRoomId = null;
      if (draft.deleteRoomId === roomId) draft.deleteRoomId = null;
      const { [roomId]: _removedMsgs, ...restMsgs } = draft.messagesByRoom;
      const { [roomId]: _removedMore, ...restMore } = draft.hasMoreByRoom;
      draft.messagesByRoom = restMsgs;
      draft.hasMoreByRoom = restMore;
    });
    this.sidebarRooms.set(deriveSidebarGroupRooms(next));
  }
}
