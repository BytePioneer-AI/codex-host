/**
 * Lightweight external store for CodexHost Scheduled Tasks:
 * - Maintains canonical list plus `byThreadId` and `byRoomId` indexes
 * - Subscribes to `codexhost/schedules/changed` for live refreshes
 * - Manages shared create/edit & run-history overlay requests so single-chat and
 *   group-chat quick entries can open drawers in place without leaving the conversation
 */
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import type {
  ScheduleRecord,
  ScheduleRunRecord,
  ScheduleTarget,
  ScheduleTrigger,
} from "@codexhost/shared-contracts/schedules";
import {
  isSchedulesUnsupportedError,
  schedulesApi,
  type ScheduleCreateInput,
  type ScheduleUpdateInput,
} from "./api.ts";

export type SchedulesLoadStatus = "idle" | "loading" | "ready" | "unsupported" | "error";

export interface ScheduleRunsBucket {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly runs: readonly ScheduleRunRecord[];
  readonly error: string | null;
}

export type ScheduleEditorRequest =
  | {
      readonly mode: "create";
      readonly presetTarget?: ScheduleTarget | undefined;
      readonly presetName?: string | undefined;
      readonly presetPrompt?: string | undefined;
      readonly presetTrigger?: ScheduleTrigger | undefined;
      readonly presetSilentNoReply?: boolean | undefined;
      readonly defaultCwd?: string | undefined;
    }
  | {
      readonly mode: "edit";
      readonly schedule: ScheduleRecord;
    };

export interface SchedulesStoreState {
  readonly status: SchedulesLoadStatus;
  readonly error: string | null;
  readonly schedules: readonly ScheduleRecord[];
  readonly byId: ReadonlyMap<string, ScheduleRecord>;
  readonly byThreadId: ReadonlyMap<string, readonly ScheduleRecord[]>;
  readonly byRoomId: ReadonlyMap<string, readonly ScheduleRecord[]>;
  readonly activeCount: number;
  readonly autoPausedCount: number;
  readonly runsByScheduleId: Readonly<Record<string, ScheduleRunsBucket>>;
  readonly busyIds: ReadonlySet<string>;
  readonly editorRequest: ScheduleEditorRequest | null;
  readonly runsDrawerScheduleId: string | null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sortSchedules(items: readonly ScheduleRecord[]): readonly ScheduleRecord[] {
  const rank = (status: ScheduleRecord["status"]): number => {
    switch (status) {
      case "auto_paused":
        return 0;
      case "active":
        return 1;
      case "paused":
        return 2;
      case "completed":
        return 3;
    }
  };
  return [...items].sort((left, right) => {
    const rankDiff = rank(left.status) - rank(right.status);
    if (rankDiff !== 0) return rankDiff;
    if (left.status === "active" && right.status === "active") {
      const leftNext = left.nextRunAt ?? Number.MAX_SAFE_INTEGER;
      const rightNext = right.nextRunAt ?? Number.MAX_SAFE_INTEGER;
      if (leftNext !== rightNext) return leftNext - rightNext;
    }
    if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt;
    return left.id.localeCompare(right.id);
  });
}

function buildIndexes(
  schedules: readonly ScheduleRecord[],
): Pick<
  SchedulesStoreState,
  "byId" | "byThreadId" | "byRoomId" | "activeCount" | "autoPausedCount"
> {
  const byId = new Map<string, ScheduleRecord>();
  const threadBuckets = new Map<string, ScheduleRecord[]>();
  const roomBuckets = new Map<string, ScheduleRecord[]>();
  let activeCount = 0;
  let autoPausedCount = 0;

  const pushThread = (threadId: string | undefined, item: ScheduleRecord): void => {
    if (!threadId) return;
    const list = threadBuckets.get(threadId);
    if (list === undefined) threadBuckets.set(threadId, [item]);
    else list.push(item);
  };

  for (const item of schedules) {
    byId.set(item.id, item);
    if (item.status === "active" && item.enabled) activeCount += 1;
    if (item.status === "auto_paused") autoPausedCount += 1;
    if (item.target.kind === "thread") {
      pushThread(item.target.threadId, item);
    } else if (item.target.kind === "new_thread" && item.target.boundThreadId) {
      pushThread(item.target.boundThreadId, item);
    } else if (item.target.kind === "group") {
      const list = roomBuckets.get(item.target.roomId);
      if (list === undefined) roomBuckets.set(item.target.roomId, [item]);
      else list.push(item);
    }
  }

  return {
    byId,
    byThreadId: threadBuckets,
    byRoomId: roomBuckets,
    activeCount,
    autoPausedCount,
  };
}

const INITIAL_STATE: SchedulesStoreState = {
  status: "idle",
  error: null,
  schedules: [],
  byId: new Map(),
  byThreadId: new Map(),
  byRoomId: new Map(),
  activeCount: 0,
  autoPausedCount: 0,
  runsByScheduleId: {},
  busyIds: new Set(),
  editorRequest: null,
  runsDrawerScheduleId: null,
};

export interface SchedulesStore {
  readonly store: HostObservable<SchedulesStoreState>;
  ensureLoaded(): Promise<readonly ScheduleRecord[]>;
  refresh(): Promise<readonly ScheduleRecord[]>;
  create(input: ScheduleCreateInput): Promise<ScheduleRecord>;
  update(input: ScheduleUpdateInput): Promise<ScheduleRecord>;
  remove(id: string): Promise<void>;
  pause(id: string): Promise<ScheduleRecord>;
  resume(id: string): Promise<ScheduleRecord>;
  runNow(id: string): Promise<void>;
  resetBinding(id: string): Promise<ScheduleRecord>;
  loadRuns(scheduleId: string, limit?: number): Promise<readonly ScheduleRunRecord[]>;
  handleChangedEvent(payload?: {
    readonly scheduleId?: string;
    readonly reason?: string;
    readonly runId?: string;
  }): void;
  handleReconnect(): void;
  openCreateEditor(options?: {
    readonly presetTarget?: ScheduleTarget | undefined;
    readonly presetName?: string | undefined;
    readonly presetPrompt?: string | undefined;
    readonly presetTrigger?: ScheduleTrigger | undefined;
    readonly presetSilentNoReply?: boolean | undefined;
    readonly defaultCwd?: string | undefined;
  }): void;
  openEditEditor(schedule: ScheduleRecord): void;
  closeEditor(): void;
  openRunsDrawer(scheduleId: string): void;
  closeRunsDrawer(): void;
  dispose(): void;
}

export function createSchedulesStore(): SchedulesStore {
  const store = createSnapshotStore<SchedulesStoreState>(INITIAL_STATE);
  let inflightLoad: Promise<readonly ScheduleRecord[]> | null = null;
  let mutationVersion = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingRefreshAll = false;
  const pendingRefreshIds = new Set<string>();
  let disposed = false;

  const setSchedules = (
    items: readonly ScheduleRecord[],
    status: SchedulesLoadStatus = "ready",
  ) => {
    const sorted = sortSchedules(items);
    const indexes = buildIndexes(sorted);
    const prev = store.getSnapshot();
    store.set({
      ...prev,
      status,
      error: null,
      schedules: sorted,
      ...indexes,
    });
  };

  const upsertSchedule = (record: ScheduleRecord): void => {
    mutationVersion += 1;
    const prev = store.getSnapshot();
    const nextList = prev.schedules.some((item) => item.id === record.id)
      ? prev.schedules.map((item) => (item.id === record.id ? record : item))
      : [record, ...prev.schedules];
    setSchedules(nextList, "ready");
  };

  const removeScheduleLocal = (id: string): void => {
    mutationVersion += 1;
    const prev = store.getSnapshot();
    const nextList = prev.schedules.filter((item) => item.id !== id);
    const sorted = sortSchedules(nextList);
    const indexes = buildIndexes(sorted);
    const nextRuns = { ...prev.runsByScheduleId };
    delete nextRuns[id];
    store.set({
      ...prev,
      schedules: sorted,
      ...indexes,
      runsByScheduleId: nextRuns,
      runsDrawerScheduleId: prev.runsDrawerScheduleId === id ? null : prev.runsDrawerScheduleId,
    });
  };

  const withBusy = async <T>(id: string, work: () => Promise<T>): Promise<T> => {
    const addBusy = (): void => {
      const prev = store.getSnapshot();
      const next = new Set(prev.busyIds);
      next.add(id);
      store.set({ ...prev, busyIds: next });
    };
    const clearBusy = (): void => {
      const prev = store.getSnapshot();
      if (!prev.busyIds.has(id)) return;
      const next = new Set(prev.busyIds);
      next.delete(id);
      store.set({ ...prev, busyIds: next });
    };
    addBusy();
    try {
      return await work();
    } finally {
      clearBusy();
    }
  };

  const fetchList = async (markLoading: boolean): Promise<readonly ScheduleRecord[]> => {
    if (inflightLoad !== null) return inflightLoad;
    if (markLoading) {
      const prev = store.getSnapshot();
      if (prev.status === "idle" || prev.status === "error") {
        store.set({ ...prev, status: "loading", error: null });
      }
    }
    const startVersion = mutationVersion;
    let needsRefetch = false;
    inflightLoad = schedulesApi
      .list()
      .then((result) => {
        if (disposed) return [];
        if (mutationVersion !== startVersion) {
          needsRefetch = true;
          return store.getSnapshot().schedules;
        }
        const list = Array.isArray(result.schedules) ? result.schedules : [];
        setSchedules(list, "ready");
        return store.getSnapshot().schedules;
      })
      .catch((error: unknown) => {
        if (disposed) return [];
        if (mutationVersion !== startVersion) {
          needsRefetch = true;
          return store.getSnapshot().schedules;
        }
        const prev = store.getSnapshot();
        if (isSchedulesUnsupportedError(error)) {
          store.set({
            ...prev,
            status: "unsupported",
            error: null,
            schedules: [],
            ...buildIndexes([]),
          });
          return [];
        }
        store.set({
          ...prev,
          status: prev.schedules.length > 0 ? "ready" : "error",
          error: messageOf(error),
        });
        throw error;
      })
      .finally(() => {
        inflightLoad = null;
        if (needsRefetch && !disposed) {
          void fetchList(false).catch(() => undefined);
        }
      });
    return inflightLoad;
  };

  const loadRuns = async (
    scheduleId: string,
    limit = 50,
  ): Promise<readonly ScheduleRunRecord[]> => {
    const prev = store.getSnapshot();
    const existing = prev.runsByScheduleId[scheduleId];
    store.set({
      ...prev,
      runsByScheduleId: {
        ...prev.runsByScheduleId,
        [scheduleId]: {
          status: "loading",
          runs: existing?.runs ?? [],
          error: null,
        },
      },
    });
    try {
      const result = await schedulesApi.listRuns({ scheduleId, limit });
      if (disposed) return [];
      const runs = Array.isArray(result.runs) ? result.runs : [];
      const latest = store.getSnapshot();
      store.set({
        ...latest,
        runsByScheduleId: {
          ...latest.runsByScheduleId,
          [scheduleId]: {
            status: "ready",
            runs,
            error: null,
          },
        },
      });
      return runs;
    } catch (error: unknown) {
      if (disposed) return [];
      const latest = store.getSnapshot();
      const prevBucket = latest.runsByScheduleId[scheduleId];
      store.set({
        ...latest,
        runsByScheduleId: {
          ...latest.runsByScheduleId,
          [scheduleId]: {
            status: "error",
            runs: prevBucket?.runs ?? [],
            error: messageOf(error),
          },
        },
      });
      throw error;
    }
  };

  const scheduleCoalescedRefresh = (changedScheduleId?: string): void => {
    if (disposed) return;
    if (changedScheduleId === undefined) {
      pendingRefreshAll = true;
    } else {
      pendingRefreshIds.add(changedScheduleId);
    }
    if (refreshTimer !== undefined) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      const refreshAll = pendingRefreshAll;
      const changedIds = new Set(pendingRefreshIds);
      pendingRefreshAll = false;
      pendingRefreshIds.clear();
      if (disposed) return;
      void fetchList(false).catch(() => undefined);
      const openRunsId = store.getSnapshot().runsDrawerScheduleId;
      if (openRunsId !== null && (refreshAll || changedIds.has(openRunsId))) {
        void loadRuns(openRunsId).catch(() => undefined);
      }
    }, 120);
  };

  return {
    store,
    ensureLoaded() {
      const status = store.getSnapshot().status;
      if (status === "ready" || status === "unsupported") {
        return Promise.resolve(store.getSnapshot().schedules);
      }
      return fetchList(true);
    },
    refresh() {
      return fetchList(store.getSnapshot().status !== "ready");
    },
    async create(input) {
      const result = await schedulesApi.create(input);
      upsertSchedule(result.schedule);
      return result.schedule;
    },
    async update(input) {
      return withBusy(input.id, async () => {
        const result = await schedulesApi.update(input);
        upsertSchedule(result.schedule);
        return result.schedule;
      });
    },
    async remove(id) {
      await withBusy(id, async () => {
        await schedulesApi.delete({ id });
        removeScheduleLocal(id);
      });
    },
    async pause(id) {
      return withBusy(id, async () => {
        const result = await schedulesApi.pause({ id });
        upsertSchedule(result.schedule);
        return result.schedule;
      });
    },
    async resume(id) {
      return withBusy(id, async () => {
        const result = await schedulesApi.resume({ id });
        upsertSchedule(result.schedule);
        return result.schedule;
      });
    },
    async runNow(id) {
      await withBusy(id, async () => {
        await schedulesApi.runNow({ id });
        scheduleCoalescedRefresh(id);
      });
    },
    async resetBinding(id) {
      return withBusy(id, async () => {
        const result = await schedulesApi.resetBinding({ id });
        upsertSchedule(result.schedule);
        return result.schedule;
      });
    },
    loadRuns,
    handleChangedEvent(payload) {
      scheduleCoalescedRefresh(payload?.scheduleId);
    },
    handleReconnect() {
      if (disposed) return;
      const status = store.getSnapshot().status;
      if (status === "idle") return;
      void fetchList(false).catch(() => undefined);
    },
    openCreateEditor(options) {
      const prev = store.getSnapshot();
      store.set({
        ...prev,
        editorRequest: {
          mode: "create",
          ...(options?.presetTarget !== undefined ? { presetTarget: options.presetTarget } : {}),
          ...(options?.presetName !== undefined ? { presetName: options.presetName } : {}),
          ...(options?.presetPrompt !== undefined ? { presetPrompt: options.presetPrompt } : {}),
          ...(options?.presetTrigger !== undefined ? { presetTrigger: options.presetTrigger } : {}),
          ...(options?.presetSilentNoReply !== undefined
            ? { presetSilentNoReply: options.presetSilentNoReply }
            : {}),
          ...(options?.defaultCwd !== undefined ? { defaultCwd: options.defaultCwd } : {}),
        },
      });
    },
    openEditEditor(schedule) {
      const prev = store.getSnapshot();
      store.set({
        ...prev,
        editorRequest: { mode: "edit", schedule },
      });
    },
    closeEditor() {
      const prev = store.getSnapshot();
      if (prev.editorRequest === null) return;
      store.set({ ...prev, editorRequest: null });
    },
    openRunsDrawer(scheduleId) {
      const prev = store.getSnapshot();
      store.set({ ...prev, runsDrawerScheduleId: scheduleId });
      void loadRuns(scheduleId).catch(() => undefined);
    },
    closeRunsDrawer() {
      const prev = store.getSnapshot();
      if (prev.runsDrawerScheduleId === null) return;
      store.set({ ...prev, runsDrawerScheduleId: null });
    },
    dispose() {
      disposed = true;
      if (refreshTimer !== undefined) {
        clearTimeout(refreshTimer);
        refreshTimer = undefined;
      }
    },
  };
}
