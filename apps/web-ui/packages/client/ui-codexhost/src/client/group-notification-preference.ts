/** Shared client snapshot for the host-persisted group member notification mute toggle. */
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { isWindowFocused } from "./groups/notification-rooms.ts";
import { callCodexHostPreference } from "./preferences-api.ts";

export interface GroupNotificationPreferenceState {
  readonly muted: boolean;
  readonly available: boolean;
}

const store = createSnapshotStore<GroupNotificationPreferenceState>({
  muted: false,
  available: false,
});

let inflight: Promise<boolean | undefined> | undefined;
let stateVersion = 0;

export const groupNotificationPreference = {
  getSnapshot: (): GroupNotificationPreferenceState => store.getSnapshot(),
  subscribe: (listener: () => void): (() => void) => store.subscribe(listener),
  isMuted: (): boolean => store.getSnapshot().muted,
};

/** Refresh the global group member notification mute preference from the connected Host. */
export async function refreshGroupNotificationPreference(): Promise<boolean | undefined> {
  if (inflight !== undefined) return inflight;
  const version = stateVersion;
  const run = callCodexHostPreference<{ muteGroupMemberNotifications?: unknown }>("get", {})
    .then((prefs) => {
      if (version !== stateVersion) return store.getSnapshot().muted;
      if (typeof prefs?.muteGroupMemberNotifications === "boolean") {
        const muted = prefs.muteGroupMemberNotifications;
        const current = store.getSnapshot();
        if (current.muted !== muted || !current.available) {
          store.set({ muted, available: true });
        }
        return muted;
      }
      return undefined;
    })
    .catch(() => undefined)
    .finally(() => {
      if (inflight === run) inflight = undefined;
    });
  inflight = run;
  return run;
}

/** Persist the global group member notification mute toggle on the connected Host. */
export async function setGroupMemberNotificationsMuted(muted: boolean): Promise<boolean> {
  const mutationVersion = ++stateVersion;
  inflight = undefined;
  await callCodexHostPreference("patch", {
    operation: { kind: "groupMemberNotifications", muted },
  });
  if (mutationVersion === stateVersion) {
    store.set({ muted, available: true });
  }
  return muted;
}

export interface FailedNotificationState {
  readonly sessions: ReadonlySet<string>;
  readonly rooms: ReadonlySet<string>;
}

const failedStore = createSnapshotStore<FailedNotificationState>({
  sessions: new Set(),
  rooms: new Set(),
});

/** Tracks unseen `kind: "error"` notifications so muting routine group completions never hides failures. */
export const failedNotificationTracker = {
  getSnapshot: (): FailedNotificationState => failedStore.getSnapshot(),
  subscribe: (listener: () => void): (() => void) => failedStore.subscribe(listener),
  hasSession: (sessionId: string): boolean => failedStore.getSnapshot().sessions.has(sessionId),
  hasRoom: (roomId: string): boolean => failedStore.getSnapshot().rooms.has(roomId),
  markSession: (sessionId: string): void => {
    const current = failedStore.getSnapshot();
    if (current.sessions.has(sessionId)) return;
    const sessions = new Set(current.sessions);
    sessions.add(sessionId);
    failedStore.set({ ...current, sessions });
  },
  markRoom: (roomId: string): void => {
    const current = failedStore.getSnapshot();
    if (current.rooms.has(roomId)) return;
    const rooms = new Set(current.rooms);
    rooms.add(roomId);
    failedStore.set({ ...current, rooms });
  },
  clearSessions: (sessionIds: Iterable<string>): void => {
    const current = failedStore.getSnapshot();
    if (current.sessions.size === 0) return;
    let changed = false;
    const sessions = new Set(current.sessions);
    for (const id of sessionIds) {
      if (sessions.delete(id)) changed = true;
    }
    if (changed) failedStore.set({ ...current, sessions });
  },
  clearRooms: (roomIds: Iterable<string>): void => {
    const current = failedStore.getSnapshot();
    if (current.rooms.size === 0) return;
    let changed = false;
    const rooms = new Set(current.rooms);
    for (const id of roomIds) {
      if (rooms.delete(id)) changed = true;
    }
    if (changed) failedStore.set({ ...current, rooms });
  },
};

/** Reset module state for deterministic unit tests. */
export function resetGroupNotificationPreferenceForTest(): void {
  inflight = undefined;
  stateVersion = 0;
  store.set({ muted: false, available: false });
  failedStore.set({ sessions: new Set(), rooms: new Set() });
}

interface SubscribableSnapshot<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

/** Wires live `codexhost/notification` failure events and read/running transitions into `failedNotificationTracker`. */
export function watchFailedNotifications(deps: {
  readonly onNotification: (
    listener: (message: {
      readonly kind: string;
      readonly roomId?: string;
      readonly sessionId?: string;
    }) => void,
  ) => () => void;
  readonly uiSession: {
    readonly sessionStatus: SubscribableSnapshot<
      ReadonlyMap<string, { readonly running: boolean | undefined }>
    >;
    readonly onCompletionsRead: (listener: (ids: readonly string[]) => void) => () => void;
    readonly onMainSessionVisible: (listener: (id: string | undefined) => void) => () => void;
  };
  readonly sessionsList: SubscribableSnapshot<{
    readonly byId: Readonly<
      Record<
        string,
        | { readonly running?: boolean; readonly retainedBy: { readonly mainView?: number } }
        | undefined
      >
    >;
  }>;
  readonly workspacesList: SubscribableSnapshot<{ readonly archivedSessionIds: readonly string[] }>;
  readonly rooms: SubscribableSnapshot<
    readonly { readonly roomId: string; readonly unread: boolean }[]
  >;
  readonly isViewingRoom: (roomId: string) => boolean;
  readonly isMainViewCovered: () => boolean;
}): () => void {
  const prevRunning = new Map<string, boolean>();
  const prevRoomUnread = new Map<string, boolean>();
  const reconcile = () => {
    const failed = failedNotificationTracker.getSnapshot();
    if (failed.sessions.size > 0) {
      const list = deps.sessionsList.getSnapshot();
      const statuses = deps.uiSession.sessionStatus.getSnapshot();
      const archived = new Set<string>(deps.workspacesList.getSnapshot().archivedSessionIds);
      const clearIds: string[] = [];
      for (const id of failed.sessions) {
        const summary = list.byId[id];
        const status = statuses.get(id);
        const isRunning = (status?.running ?? summary?.running) === true;
        if (
          summary === undefined ||
          archived.has(id) ||
          (prevRunning.get(id) === false && isRunning)
        ) {
          clearIds.push(id);
          prevRunning.delete(id);
        } else {
          prevRunning.set(id, isRunning);
        }
      }
      if (clearIds.length > 0) failedNotificationTracker.clearSessions(clearIds);
    } else if (prevRunning.size > 0) {
      prevRunning.clear();
    }
    if (failed.rooms.size > 0) {
      const rooms = deps.rooms.getSnapshot();
      const clearRoomIds: string[] = [];
      for (const roomId of failed.rooms) {
        const room = rooms.find((entry) => entry.roomId === roomId);
        const isUnread = room?.unread === true;
        if (
          (rooms.length > 0 && room === undefined) ||
          (prevRoomUnread.get(roomId) === true && !isUnread) ||
          (isWindowFocused() && deps.isViewingRoom(roomId))
        ) {
          clearRoomIds.push(roomId);
          prevRoomUnread.delete(roomId);
        } else {
          prevRoomUnread.set(roomId, isUnread);
        }
      }
      if (clearRoomIds.length > 0) failedNotificationTracker.clearRooms(clearRoomIds);
    } else if (prevRoomUnread.size > 0) {
      prevRoomUnread.clear();
    }
  };
  const offs = [
    deps.onNotification((message) => {
      if (message.kind !== "error") return;
      const focused = isWindowFocused();
      if (typeof message.roomId === "string" && message.roomId.length > 0) {
        if (focused && deps.isViewingRoom(message.roomId)) return;
        const room = deps.rooms.getSnapshot().find((entry) => entry.roomId === message.roomId);
        prevRoomUnread.set(message.roomId, room?.unread === true);
        failedNotificationTracker.markRoom(message.roomId);
        return;
      }
      if (typeof message.sessionId === "string" && message.sessionId.length > 0) {
        const summary = deps.sessionsList.getSnapshot().byId[message.sessionId];
        if (focused && !deps.isMainViewCovered() && (summary?.retainedBy.mainView ?? 0) > 0) return;
        const status = deps.uiSession.sessionStatus.getSnapshot().get(message.sessionId);
        prevRunning.set(message.sessionId, (status?.running ?? summary?.running) === true);
        failedNotificationTracker.markSession(message.sessionId);
      }
    }),
    deps.uiSession.onCompletionsRead((ids) => failedNotificationTracker.clearSessions(ids)),
    deps.uiSession.onMainSessionVisible((id) => {
      if (id !== undefined) failedNotificationTracker.clearSessions([id]);
    }),
    deps.uiSession.sessionStatus.subscribe(reconcile),
    deps.sessionsList.subscribe(reconcile),
    deps.workspacesList.subscribe(reconcile),
    deps.rooms.subscribe(reconcile),
  ];
  return () => {
    for (const off of offs) off();
  };
}

/** True when a live notification banner should be skipped for a muted group member's routine turn. */
export function shouldMuteShellGroupMemberNotification(
  message: { readonly kind: string; readonly roomId?: string; readonly sessionId?: string },
  isGroupMember: (sessionId: string, allowIdleLocalRemoteLeader?: boolean) => boolean,
): boolean {
  return (
    store.getSnapshot().muted &&
    message.kind === "turn" &&
    message.roomId === undefined &&
    message.sessionId !== undefined &&
    isGroupMember(message.sessionId, true)
  );
}
