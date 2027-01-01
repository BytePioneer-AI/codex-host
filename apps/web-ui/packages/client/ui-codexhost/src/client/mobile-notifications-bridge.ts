/**
 * Unified mobile native-shell notification bridge (`window.__codexhostMobileNotifications`).
 *
 * Syncs APNs registrations (replaying automatically on reconnect), proxies test pushes,
 * routes notification clicks into the Web UI, and streams throttled foreground session
 * state back to the native shell for suppression, badges, and foreground Live Activities.
 */

import { apnsApi } from "./api.ts";
import type { BadgeRoomStatus } from "./shell-badge.ts";
import type {
  ApnsRegistrationSyncPayload,
  MobileForegroundState,
  MobileNotificationsBridge,
  MobileNotificationReceipt,
  ShellNotificationClickPayload,
} from "./shell-notifications.ts";

export interface MobileConnectionState {
  getSnapshot(): string | undefined;
  subscribe(listener: () => void): () => void;
}

export interface MobileSessionStatusEntry {
  readonly running: boolean | undefined;
  readonly pendingInteraction: unknown;
  readonly completionUnread: boolean;
  readonly failed?: boolean;
}

export interface MobileSessionSummary {
  readonly id: string;
  readonly displayTitle?: string;
  readonly running?: boolean;
  readonly blank?: boolean;
  readonly updatedAt?: number;
  readonly failed?: boolean;
  readonly projectionValues?: { readonly threadFailed?: boolean };
  readonly retainedBy: { readonly mainView?: number; readonly splitPane?: number };
}

export interface MobileForegroundSource {
  readonly rooms?: () => readonly Pick<
    BadgeRoomStatus,
    "roomId" | "unread" | "running" | "hasError"
  >[];
  readonly statuses: () => Iterable<readonly [string, MobileSessionStatusEntry]>;
  readonly sessions: () => Readonly<Record<string, MobileSessionSummary | undefined>>;
  readonly isArchived: (sessionId: string) => boolean;
  readonly isGroupMemberSession?: (sessionId: string) => boolean;
  readonly muteGroupMemberNotifications?: () => boolean;
  readonly isFailedSession?: (sessionId: string) => boolean;
  readonly isFailedRoom?: (roomId: string) => boolean;
  readonly activeRoomId: () => string | null;
  readonly isMainViewCovered: () => boolean;
  readonly isVisible: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
}

export interface MobileNotificationsApi {
  register: typeof apnsApi.register;
  unregister: typeof apnsApi.unregister;
  test: typeof apnsApi.test;
}

export interface MobileForegroundCopy {
  readonly needsYou: string;
  readonly running: string;
  readonly runningCount: (count: number) => string;
  readonly completed: string;
}

export interface MobileNotificationsBridgeOptions {
  readonly bridge: MobileNotificationsBridge;
  readonly connection: MobileConnectionState;
  readonly openNotification: (
    payload: ShellNotificationClickPayload,
    receipt?: (result: MobileNotificationReceipt) => void,
  ) => void;
  readonly api?: MobileNotificationsApi;
  readonly foregroundSource?: MobileForegroundSource;
  readonly getForegroundCopy?: () => MobileForegroundCopy;
  readonly subscribeLocale?: (listener: () => void) => () => void;
  readonly throttleMs?: number;
}

const DEFAULT_THROTTLE_MS = 300;
const DEFAULT_FOREGROUND_COPY: MobileForegroundCopy = {
  needsYou: "等待处理",
  running: "运行中",
  runningCount: (count) => `${String(count)} 个任务运行中`,
  completed: "已完成",
};

function isUnregisterPayload(payload: ApnsRegistrationSyncPayload): boolean {
  return (
    payload.action === "unregister" ||
    payload.preferences === undefined ||
    payload.environment === undefined
  );
}

/** Computes the foreground snapshot consumed by the mobile native shell. */
export function computeMobileForegroundState(
  source: MobileForegroundSource,
  wasActive: boolean,
  copy: MobileForegroundCopy = DEFAULT_FOREGROUND_COPY,
): { readonly state: MobileForegroundState; readonly active: boolean } {
  const visible = source.isVisible();
  const activeRoomId = visible ? source.activeRoomId() : null;
  const sessions = source.sessions();
  const mainSession = Object.values(sessions).find(
    (entry) => entry !== undefined && (entry.retainedBy.mainView ?? 0) > 0,
  );
  const activeSessionId =
    visible && activeRoomId === null && !source.isMainViewCovered()
      ? (mainSession?.id ?? null)
      : null;

  const muteGroupMembers = source.muteGroupMemberNotifications?.() === true;
  let unreadCount = 0;
  for (const room of source.rooms?.() ?? []) {
    const roomFailed = room.hasError === true || source.isFailedRoom?.(room.roomId) === true;
    if (muteGroupMembers && room.running === true && !roomFailed) continue;
    if ((room.unread || roomFailed) && room.roomId !== activeRoomId) unreadCount += 1;
  }
  let runningCount = 0;
  let pendingCount = 0;
  let primaryPending: MobileSessionSummary | undefined;
  let primaryRunning: MobileSessionSummary | undefined;

  const seenStatusIds = new Set<string>();
  const statusMap = new Map<string, MobileSessionStatusEntry>();
  for (const [id, status] of source.statuses()) {
    seenStatusIds.add(id);
    statusMap.set(id, status);
  }
  for (const id of Object.keys(sessions)) {
    seenStatusIds.add(id);
  }

  for (const sessionId of seenStatusIds) {
    const summary = sessions[sessionId];
    if (summary === undefined || summary.blank === true || source.isArchived(sessionId)) continue;
    const status = statusMap.get(sessionId);
    const isRunning = (status?.running ?? summary.running) === true;
    const hasPending = status?.pendingInteraction !== undefined;
    const isFailed =
      status?.failed === true ||
      summary.failed === true ||
      summary.projectionValues?.threadFailed === true ||
      source.isFailedSession?.(sessionId) === true;
    const isGroupMember = source.isGroupMemberSession?.(sessionId) === true;
    const suppressMemberCompletion =
      muteGroupMembers &&
      !hasPending &&
      !isFailed &&
      status?.completionUnread === true &&
      isGroupMember;
    const isUnread =
      (status?.completionUnread === true && !suppressMemberCompletion) ||
      hasPending ||
      (muteGroupMembers && isFailed && isGroupMember);

    if (isUnread && sessionId !== activeSessionId) {
      unreadCount += 1;
    }
    if (hasPending) {
      pendingCount += 1;
      if (
        primaryPending === undefined ||
        (summary.updatedAt ?? 0) >= (primaryPending.updatedAt ?? 0)
      ) {
        primaryPending = summary;
      }
    }
    if (isRunning) {
      runningCount += 1;
      if (
        primaryRunning === undefined ||
        (summary.updatedAt ?? 0) >= (primaryRunning.updatedAt ?? 0)
      ) {
        primaryRunning = summary;
      }
    }
  }

  if (pendingCount > 0) {
    return {
      active: true,
      state: {
        activeSessionId,
        activeRoomId,
        unreadCount,
        runningCount,
        pendingCount,
        phase: "needs_you",
        ...(primaryPending?.displayTitle ? { title: primaryPending.displayTitle } : {}),
        subtitle: copy.needsYou,
        ...(primaryPending?.id ? { sessionId: primaryPending.id } : {}),
      },
    };
  }

  if (runningCount > 0) {
    return {
      active: true,
      state: {
        activeSessionId,
        activeRoomId,
        unreadCount,
        runningCount,
        pendingCount: 0,
        phase: "running",
        ...(primaryRunning?.displayTitle ? { title: primaryRunning.displayTitle } : {}),
        subtitle: runningCount > 1 ? copy.runningCount(runningCount) : copy.running,
        ...(primaryRunning?.id ? { sessionId: primaryRunning.id } : {}),
      },
    };
  }

  return {
    active: false,
    state: {
      activeSessionId,
      activeRoomId,
      unreadCount,
      runningCount: 0,
      pendingCount: 0,
      phase: wasActive ? "completed" : "idle",
      ...(wasActive ? { subtitle: copy.completed } : {}),
    },
  };
}

/** Starts the unified mobile notifications bridge and returns a cleanup callback. */
export function startMobileNotificationsBridge(
  options: MobileNotificationsBridgeOptions,
): () => void {
  const {
    bridge,
    connection,
    openNotification,
    api = apnsApi,
    foregroundSource,
    getForegroundCopy = () => DEFAULT_FOREGROUND_COPY,
    subscribeLocale,
    throttleMs = DEFAULT_THROTTLE_MS,
  } = options;

  let disposed = false;
  let latestRegistration: ApnsRegistrationSyncPayload | undefined;
  let registrationSeq = 0;
  let lastSyncedSeq = 0;
  let syncInFlight = false;
  let activeSyncPromise: Promise<void> | undefined;
  let pendingSyncForce = false;
  let pendingSyncQueued = false;
  let wasConnected = connection.getSnapshot() === "connected";
  let connectionEpoch = 0;
  type PendingClick = {
    payload: ShellNotificationClickPayload;
    confirm?: (result: "opened" | "cancelled") => void;
    state: "queued" | "opening" | "received" | "retry";
  };
  let pendingClick: PendingClick | undefined;

  const isConnected = (): boolean => connection.getSnapshot() === "connected";

  const syncRegistration = (force = false): void => {
    if (disposed || latestRegistration === undefined || !isConnected()) return;
    if (syncInFlight) {
      pendingSyncQueued = true;
      if (force) pendingSyncForce = true;
      return;
    }
    const seq = registrationSeq;
    if (!force && lastSyncedSeq === seq) return;
    const payload = latestRegistration;
    const action: "register" | "unregister" = isUnregisterPayload(payload)
      ? "unregister"
      : "register";
    const requestId =
      typeof payload.requestId === "string" && payload.requestId.trim().length > 0
        ? payload.requestId.trim()
        : undefined;
    syncInFlight = true;
    const run =
      action === "unregister"
        ? api.unregister(payload.deviceId)
        : api.register({
            deviceId: payload.deviceId,
            ...(payload.alertToken === undefined ? {} : { alertToken: payload.alertToken }),
            ...(payload.pushToStartToken === undefined
              ? {}
              : { pushToStartToken: payload.pushToStartToken }),
            ...(payload.activityToken === undefined
              ? {}
              : { activityToken: payload.activityToken }),
            environment: payload.environment!,
            ...(payload.gatewayUrl === undefined ? {} : { gatewayUrl: payload.gatewayUrl }),
            preferences: payload.preferences!,
          });
    const finish = (): void => {
      syncInFlight = false;
      activeSyncPromise = undefined;
      if (disposed) return;
      if (pendingSyncQueued) {
        const nextForce = pendingSyncForce;
        pendingSyncQueued = false;
        pendingSyncForce = false;
        syncRegistration(nextForce);
      } else if (registrationSeq !== lastSyncedSeq && registrationSeq !== seq) {
        syncRegistration(true);
      }
    };
    activeSyncPromise = run.then(
      (result) => {
        if (!disposed) {
          if (seq > lastSyncedSeq) {
            lastSyncedSeq = seq;
          }
          const serverHostId =
            result &&
            typeof result === "object" &&
            "hostId" in result &&
            typeof result.hostId === "string" &&
            result.hostId.trim().length > 0
              ? result.hostId.trim()
              : undefined;
          bridge.reportRegistrationSync?.({
            ok: true,
            action,
            ...(requestId === undefined ? {} : { requestId }),
            ...(serverHostId === undefined ? {} : { hostId: serverHostId }),
          });
        }
        finish();
      },
      (error: unknown) => {
        // Leave `lastSyncedSeq` behind `registrationSeq` so the next reconnect retries.
        if (!disposed) {
          bridge.reportRegistrationSync?.({
            ok: false,
            action,
            ...(requestId === undefined ? {} : { requestId }),
            reason: error instanceof Error ? error.message : String(error),
          });
        }
        finish();
      },
    );
  };

  // A normal session is selected asynchronously. A related thread is confirmed
  // by the sidebar itself, since the main view still shows its parent.
  const confirmVisibleClick = (): void => {
    const click = pendingClick;
    if (click?.state !== "received" || !foregroundSource?.isVisible()) return;
    const { roomId, sessionId } = click.payload;
    const activeRoom = foregroundSource.activeRoomId();
    const visible = roomId
      ? activeRoom === roomId
      : sessionId &&
        activeRoom === null &&
        !foregroundSource.isMainViewCovered() &&
        (foregroundSource.sessions()[sessionId]?.retainedBy.mainView ?? 0) > 0;
    if (visible) {
      pendingClick = undefined;
      click.confirm?.("opened");
    }
  };

  const flushPendingClick = (): void => {
    if (disposed || !pendingClick || pendingClick.state === "opening" || !isConnected()) return;
    if (!pendingClick.confirm) {
      const { payload } = pendingClick;
      pendingClick = undefined;
      openNotification(payload);
      return;
    }
    // Replace the attempt before beginning navigation: aborting the previous
    // navigation can synchronously send a cancellation for the previous attempt.
    const click: PendingClick = { ...pendingClick, state: "opening" };
    pendingClick = click;
    const epoch = connectionEpoch;
    openNotification(click.payload, (result) => {
      if (disposed || pendingClick !== click) return;
      if (result === "opened" || result === "cancelled") {
        pendingClick = undefined;
        click.confirm?.(result);
        return;
      }
      click.state = result;
      confirmVisibleClick();
      // A probe can fail after the reconnect notification has already arrived.
      if (pendingClick === click && epoch !== connectionEpoch) flushPendingClick();
    });
  };

  const unsubscribeConnection = connection.subscribe(() => {
    if (disposed) return;
    const connected = isConnected();
    const reconnected = connected && !wasConnected;
    wasConnected = connected;
    if (!connected) return;
    // Replay latest registration whenever the connection (re)establishes, even if previously synced.
    syncRegistration(reconnected);
    if (reconnected) {
      connectionEpoch++;
      confirmVisibleClick();
      flushPendingClick();
    }
  });

  const unsubscribeRegistration = bridge.onRegistrationChange((payload) => {
    if (disposed) return;
    latestRegistration = payload;
    registrationSeq += 1;
    syncRegistration(true);
  });

  const unsubscribeTest = bridge.onTestRequest((req) => {
    if (disposed) return;
    const runTest = (): void => {
      if (disposed) return;
      void api.test(req.deviceId).then(
        (result) => {
          if (disposed) return;
          bridge.reportTestResult({
            ok: result.sent > 0,
            sent: result.sent,
            ...(result.reason === undefined ? {} : { reason: result.reason }),
          });
        },
        (error: unknown) => {
          if (disposed) return;
          bridge.reportTestResult({
            ok: false,
            sent: 0,
            reason: error instanceof Error ? error.message : String(error),
          });
        },
      );
    };
    if (activeSyncPromise !== undefined) {
      void activeSyncPromise.finally(runTest);
    } else {
      runTest();
    }
  });

  const unsubscribeClick = bridge.onNotificationClick((payload, confirm) => {
    if (disposed) return;
    pendingClick = { payload, confirm, state: "queued" };
    flushPendingClick();
  }, "receipts:v2");

  let unsubscribeForeground: (() => void) | undefined;
  let unsubscribeLocale: (() => void) | undefined;
  let throttleTimer: ReturnType<typeof setTimeout> | undefined;
  let lastEmittedAt = 0;
  let lastSerializedState: string | undefined;
  let wasForegroundActive = false;

  if (bridge.updateForegroundState !== undefined && foregroundSource !== undefined) {
    const updateForeground = bridge.updateForegroundState.bind(bridge);
    const emitForegroundState = (): void => {
      if (disposed) return;
      const { state, active } = computeMobileForegroundState(
        foregroundSource,
        wasForegroundActive,
        getForegroundCopy(),
      );
      wasForegroundActive = active;
      const serialized = JSON.stringify(state);
      if (serialized === lastSerializedState) return;
      lastSerializedState = serialized;
      lastEmittedAt = Date.now();
      updateForeground(state);
    };
    const scheduleForegroundState = (): void => {
      if (disposed) return;
      confirmVisibleClick();
      const elapsed = Date.now() - lastEmittedAt;
      if (throttleMs <= 0 || elapsed >= throttleMs) {
        if (throttleTimer !== undefined) {
          clearTimeout(throttleTimer);
          throttleTimer = undefined;
        }
        emitForegroundState();
        return;
      }
      if (throttleTimer !== undefined) return;
      throttleTimer = setTimeout(() => {
        throttleTimer = undefined;
        emitForegroundState();
      }, throttleMs - elapsed);
    };
    unsubscribeForeground = foregroundSource.subscribe(scheduleForegroundState);
    unsubscribeLocale = subscribeLocale?.(emitForegroundState);
    emitForegroundState();
  }

  return () => {
    disposed = true;
    pendingClick = undefined;
    if (throttleTimer !== undefined) {
      clearTimeout(throttleTimer);
      throttleTimer = undefined;
    }
    unsubscribeLocale?.();
    unsubscribeForeground?.();
    unsubscribeClick();
    unsubscribeTest();
    unsubscribeRegistration();
    unsubscribeConnection();
  };
}

interface Subscribable<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

/** Builds a `MobileForegroundSource` from the Web UI's runtime stores and window focus events. */
export function createMobileForegroundSource(deps: {
  readonly rooms: Subscribable<
    readonly Pick<BadgeRoomStatus, "roomId" | "unread" | "running" | "hasError">[]
  >;
  readonly sessionStatus: Subscribable<Iterable<readonly [string, MobileSessionStatusEntry]>>;
  readonly sessionsList: Subscribable<{
    readonly byId: Readonly<Record<string, MobileSessionSummary | undefined>>;
  }>;
  readonly workspacesList: Subscribable<{ readonly archivedSessionIds: readonly string[] }>;
  readonly panelInfo: Subscribable<{ readonly activePanelId: string | null }>;
  readonly isMainViewCoveredByPanel: (activePanelId: string | null) => boolean;
  readonly isGroupMemberSession?: (sessionId: string) => boolean;
  readonly muteGroupMemberNotifications?: Subscribable<{ readonly muted: boolean }>;
  readonly failedNotifications?: Subscribable<{
    readonly sessions: ReadonlySet<string>;
    readonly rooms: ReadonlySet<string>;
  }>;
  readonly getGroupStore: () =>
    | {
        readonly store: Subscribable<{
          readonly activeRoomId: string | null;
          readonly rooms: readonly { readonly roomId: string }[];
        }>;
        readonly isViewingRoom: (roomId: string) => boolean;
      }
    | undefined;
}): MobileForegroundSource {
  return {
    statuses: () => deps.sessionStatus.getSnapshot(),
    rooms: () => deps.rooms.getSnapshot(),
    sessions: () => deps.sessionsList.getSnapshot().byId,
    isArchived: (sessionId) =>
      deps.workspacesList.getSnapshot().archivedSessionIds.includes(sessionId),
    ...(deps.isGroupMemberSession !== undefined
      ? { isGroupMemberSession: deps.isGroupMemberSession }
      : {}),
    ...(deps.muteGroupMemberNotifications !== undefined
      ? {
          muteGroupMemberNotifications: () =>
            deps.muteGroupMemberNotifications!.getSnapshot().muted,
        }
      : {}),
    ...(deps.failedNotifications !== undefined
      ? {
          isFailedSession: (sessionId) =>
            deps.failedNotifications!.getSnapshot().sessions.has(sessionId),
          isFailedRoom: (roomId) => deps.failedNotifications!.getSnapshot().rooms.has(roomId),
        }
      : {}),
    activeRoomId: () => {
      const groupStore = deps.getGroupStore();
      const snap = groupStore?.store.getSnapshot();
      const roomId = snap?.activeRoomId ?? snap?.rooms[0]?.roomId ?? null;
      return roomId !== null && groupStore?.isViewingRoom(roomId) === true ? roomId : null;
    },
    isMainViewCovered: () =>
      deps.isMainViewCoveredByPanel(deps.panelInfo.getSnapshot().activePanelId),
    isVisible: () => document.visibilityState === "visible" && document.hasFocus(),
    subscribe: (listener) => {
      const offs = [
        deps.sessionStatus.subscribe(listener),
        deps.sessionsList.subscribe(listener),
        deps.workspacesList.subscribe(listener),
        deps.panelInfo.subscribe(listener),
        deps.rooms.subscribe(listener),
        ...(deps.muteGroupMemberNotifications
          ? [deps.muteGroupMemberNotifications.subscribe(listener)]
          : []),
        ...(deps.failedNotifications ? [deps.failedNotifications.subscribe(listener)] : []),
      ];
      window.addEventListener("focus", listener);
      window.addEventListener("blur", listener);
      document.addEventListener("visibilitychange", listener);
      return () => {
        for (const off of offs) off();
        window.removeEventListener("focus", listener);
        window.removeEventListener("blur", listener);
        document.removeEventListener("visibilitychange", listener);
      };
    },
  };
}
