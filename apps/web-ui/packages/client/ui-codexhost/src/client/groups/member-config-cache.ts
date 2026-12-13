/** Store-scoped SWR cache and in-flight coalescing for Group Room member live configs. */
import type { GroupMemberConfigSnapshot } from "@codexhost/shared-contracts";
import { GroupRequestError, groupsApi } from "./api.ts";
import type { GroupStore } from "./store.ts";

export type RoomMemberConfigCacheStatus = "idle" | "ready" | "unsupported";

export interface RoomMemberConfigCacheSnapshot {
  readonly status: RoomMemberConfigCacheStatus;
  readonly snapshots: Readonly<Record<string, GroupMemberConfigSnapshot>>;
}

interface RoomCacheEntry {
  status: RoomMemberConfigCacheStatus;
  snapshots: Record<string, GroupMemberConfigSnapshot>;
  inFlight: Promise<RoomMemberConfigCacheSnapshot> | null;
  generation: number;
  readonly listeners: Set<() => void>;
}

const EMPTY_SNAPSHOT: RoomMemberConfigCacheSnapshot = {
  status: "idle",
  snapshots: {},
};

export function isUnsupportedMemberConfigError(error: unknown): boolean {
  if (error instanceof GroupRequestError) {
    if (error.code === "groups/unsupported" || error.code === "rpc/method-not-found") return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /unknown group room method|unsupported desktop surface method|method not found|unavailable on this host/iu.test(
    msg,
  );
}

export interface RoomMemberConfigCache {
  getSnapshot(roomId: string): RoomMemberConfigCacheSnapshot;
  subscribe(roomId: string, listener: () => void): () => void;
  inspect(roomId: string, memberId?: string): Promise<RoomMemberConfigCacheSnapshot>;
  prefetch(roomId: string): void;
  invalidate(roomId: string): void;
  patchMember(
    roomId: string,
    memberId: string,
    updater: (current: GroupMemberConfigSnapshot) => GroupMemberConfigSnapshot,
  ): void;
}

export function createRoomMemberConfigCache(
  fetcher: (params: {
    readonly roomId: string;
    readonly memberId?: string;
  }) => Promise<{ readonly members: readonly GroupMemberConfigSnapshot[] }> = (params) =>
    groupsApi.inspectMemberConfig(params),
): RoomMemberConfigCache {
  const rooms = new Map<string, RoomCacheEntry>();

  const ensureEntry = (roomId: string): RoomCacheEntry => {
    let entry = rooms.get(roomId);
    if (!entry) {
      entry = {
        status: "idle",
        snapshots: {},
        inFlight: null,
        generation: 0,
        listeners: new Set(),
      };
      rooms.set(roomId, entry);
    }
    return entry;
  };

  const toSnapshot = (entry: RoomCacheEntry): RoomMemberConfigCacheSnapshot => ({
    status: entry.status,
    snapshots: entry.snapshots,
  });

  const emit = (entry: RoomCacheEntry): void => {
    for (const listener of entry.listeners) {
      listener();
    }
  };

  const inspect = (roomId: string, memberId?: string): Promise<RoomMemberConfigCacheSnapshot> => {
    const entry = ensureEntry(roomId);
    if (memberId === undefined && entry.inFlight !== null) {
      return entry.inFlight;
    }

    const generation = entry.generation;
    const request = fetcher({
      roomId,
      ...(memberId !== undefined ? { memberId } : {}),
    })
      .then((result) => {
        if (entry.generation !== generation) {
          return toSnapshot(entry);
        }
        const next: Record<string, GroupMemberConfigSnapshot> =
          memberId === undefined ? {} : { ...entry.snapshots };
        for (const snapshot of result.members) {
          next[snapshot.memberId] = snapshot;
        }
        entry.snapshots = next;
        entry.status = "ready";
        emit(entry);
        return toSnapshot(entry);
      })
      .catch((error: unknown) => {
        if (entry.generation !== generation) {
          return toSnapshot(entry);
        }
        if (isUnsupportedMemberConfigError(error)) {
          entry.status = "unsupported";
          emit(entry);
          return toSnapshot(entry);
        }
        throw error;
      })
      .finally(() => {
        if (memberId === undefined && entry.inFlight === request) {
          entry.inFlight = null;
        }
      });

    if (memberId === undefined) {
      entry.inFlight = request;
    }
    return request;
  };

  return {
    getSnapshot(roomId: string): RoomMemberConfigCacheSnapshot {
      const entry = rooms.get(roomId);
      return entry ? toSnapshot(entry) : EMPTY_SNAPSHOT;
    },
    subscribe(roomId: string, listener: () => void): () => void {
      const entry = ensureEntry(roomId);
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
      };
    },
    inspect,
    prefetch(roomId: string): void {
      const entry = rooms.get(roomId);
      if (entry?.status === "unsupported") return;
      void inspect(roomId).catch(() => undefined);
    },
    invalidate(roomId: string): void {
      const entry = rooms.get(roomId);
      if (!entry) return;
      entry.generation += 1;
      entry.inFlight = null;
    },
    patchMember(
      roomId: string,
      memberId: string,
      updater: (current: GroupMemberConfigSnapshot) => GroupMemberConfigSnapshot,
    ): void {
      const entry = rooms.get(roomId);
      const current = entry?.snapshots[memberId];
      if (!entry || !current) return;
      entry.snapshots = {
        ...entry.snapshots,
        [memberId]: updater(current),
      };
      emit(entry);
    },
  };
}

const cachesByStore = new WeakMap<GroupStore, RoomMemberConfigCache>();

/** Resolve the store-scoped per-room member config SWR cache so snapshots survive popover unmounts. */
export function getRoomMemberConfigCache(store: GroupStore): RoomMemberConfigCache {
  let cache = cachesByStore.get(store);
  if (!cache) {
    cache = createRoomMemberConfigCache();
    cachesByStore.set(store, cache);
  }
  return cache;
}
