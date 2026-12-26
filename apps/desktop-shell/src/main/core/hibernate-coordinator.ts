import type { BrowserWindow } from "electron";

import type {
  NotificationSendPayload,
  NotificationStreamHandoffPayload,
} from "../../shared/contracts.js";
import {
  HibernateTimer,
  activeHibernateBlockerNames,
  emptyHibernateBlockers,
  evaluateNotificationTakeoverPrecheck,
  type HibernateBlockers,
} from "./hibernate.js";
import {
  HibernateNotificationBridge,
  type HibernateNotificationEvent,
} from "./hibernate-notifications.js";
import type { ShellPage } from "./types.js";

export const MAX_MEDIA_ACTIVITY_SOURCES = 16;
export const WAKE_HANDOFF_HOLD_MS = 2_500;
export const MAX_WAKE_HANDOFF_QUEUE = 32;
export const DEFAULT_BRIDGE_RECOVERY_MAX_ATTEMPTS = 2;
export const DEFAULT_BRIDGE_RECOVERY_BACKOFF_MS = 1_500;

export interface HibernateDiagnosticsSnapshot {
  readonly state: "idle" | "armed" | "hibernated";
  readonly blockers: readonly string[];
}

export interface HibernateCoordinatorCallbacks {
  readonly getMainWindow: () => BrowserWindow | null;
  readonly isMainWindowVisibleAndFocused: () => boolean;
  readonly getPage: () => ShellPage;
  readonly getHomeLogin: () => string | null;
  readonly setHomeLogin: (loginUrl: string) => void;
  readonly isStopping: () => boolean;
  readonly isNotificationsEnabled: () => boolean;
  readonly isBadgeEnabled: () => boolean;
  readonly hasActiveDownloads: () => boolean;
  readonly hasOpenPreviewWindows: () => boolean;
  readonly hasOpenSessionWindows: () => boolean;
  readonly hasActiveSidebarTab: () => boolean;
  readonly hasMemoryDraft: () => boolean;
  readonly isRemoteHostActive: () => boolean;
  readonly sendNotification: (payload: NotificationSendPayload) => Promise<boolean>;
  readonly finalizeDestroy: (nextPage: ShellPage) => void;
  readonly readLiveWebLogin: () => Promise<string | null>;
  readonly triggerReadinessEnsure: () => void;
  readonly wakeHiddenAfterUnrecoverableBridge: (reason: string) => void;
}

export interface HibernateCoordinatorOptions {
  readonly wakeHandoffHoldMs?: number;
  readonly maxWakeHandoffQueue?: number;
  readonly recoveryMaxAttempts?: number;
  readonly recoveryBackoffMs?: number;
  readonly bridgeOptions?: {
    readonly handshakeTimeoutMs?: number;
    readonly initialReconnectDelayMs?: number;
    readonly maxReconnectDelayMs?: number;
  };
}

interface PendingWakeNotification {
  readonly event: HibernateNotificationEvent;
  readonly timer: NodeJS.Timeout;
}

/**
 * Matches an SSE notification against the Web UI's active foreground target.
 * Group notifications (carrying `roomId`) only match `viewingRoomId`; 1:1 thread
 * notifications only match `viewingSessionId` when no group room is covering the view.
 */
export function matchesWakeViewingTarget(
  event: HibernateNotificationEvent,
  handoff?: NotificationStreamHandoffPayload | null,
): boolean {
  if (!handoff) {
    return false;
  }
  const viewingRoomId =
    typeof handoff.viewingRoomId === "string" && handoff.viewingRoomId.length > 0
      ? handoff.viewingRoomId
      : null;
  const viewingSessionId =
    typeof handoff.viewingSessionId === "string" && handoff.viewingSessionId.length > 0
      ? handoff.viewingSessionId
      : null;
  if (typeof event.message.roomId === "string" && event.message.roomId.length > 0) {
    return viewingRoomId !== null && event.message.roomId === viewingRoomId;
  }
  if (typeof event.message.sessionId === "string" && event.message.sessionId.length > 0) {
    return (
      viewingRoomId === null &&
      viewingSessionId !== null &&
      event.message.sessionId === viewingSessionId
    );
  }
  return false;
}

/**
 * Coordinates the 5-minute hidden hibernation countdown, multi-source media-activity
 * blockers, Phase 1 `banner`-only SSE notification takeover, bounded auth/restart
 * recovery, and generation-bound wake handoff with foreground target filtering.
 */
export class HibernateCoordinator {
  private readonly timer = new HibernateTimer();
  private readonly bridge: HibernateNotificationBridge;
  private readonly activeMediaActivities = new Set<string>();
  private readonly pendingWakeNotifications: PendingWakeNotification[] = [];
  private readonly wakeHandoffHoldMs: number;
  private readonly maxWakeHandoffQueue: number;
  private readonly recoveryMaxAttempts: number;
  private readonly recoveryBackoffMs: number;

  private activeWakeHandoffGeneration: number | null = null;
  private recoveryGeneration = 0;
  private recoveryInFlight = false;
  private recoveryAttempts = 0;
  private recoveryTimer: NodeJS.Timeout | null = null;
  private lastRejectedLogin: string | null = null;
  private recoveryResumeCursor: string | null = null;

  constructor(
    private readonly cb: HibernateCoordinatorCallbacks,
    options: HibernateCoordinatorOptions = {},
  ) {
    this.wakeHandoffHoldMs = options.wakeHandoffHoldMs ?? WAKE_HANDOFF_HOLD_MS;
    this.maxWakeHandoffQueue = options.maxWakeHandoffQueue ?? MAX_WAKE_HANDOFF_QUEUE;
    this.recoveryMaxAttempts = options.recoveryMaxAttempts ?? DEFAULT_BRIDGE_RECOVERY_MAX_ATTEMPTS;
    this.recoveryBackoffMs = options.recoveryBackoffMs ?? DEFAULT_BRIDGE_RECOVERY_BACKOFF_MS;
    this.bridge = new HibernateNotificationBridge({
      ...options.bridgeOptions,
      onNotification: (event) => this.handleBridgeNotification(event),
      onAuthRejected: (statusCode, lastCursor) =>
        this.handleBridgeAuthRejected(statusCode, lastCursor ?? null),
    });
  }

  setMediaActivity(source: string, active: boolean): void {
    if (active) {
      if (
        this.activeMediaActivities.has(source) ||
        this.activeMediaActivities.size >= MAX_MEDIA_ACTIVITY_SOURCES
      ) {
        return;
      }
      this.activeMediaActivities.add(source);
    } else {
      this.activeMediaActivities.delete(source);
    }
  }

  clearMediaActivities(): void {
    this.activeMediaActivities.clear();
  }

  hasMediaActivity(): boolean {
    return this.activeMediaActivities.size > 0;
  }

  isTimerArmed(): boolean {
    return this.timer.isArmed();
  }

  cancelTimer(): void {
    this.timer.cancel();
  }

  isAwaitingWakeHandoff(): boolean {
    return this.bridge.isAwaitingWakeHandoff();
  }

  getDiagnostics(): HibernateDiagnosticsSnapshot {
    if (this.cb.getPage().kind === "hibernated") {
      return { state: "hibernated", blockers: [] };
    }
    const win = this.cb.getMainWindow();
    const blockers = activeHibernateBlockerNames(
      this.buildBlockers(win, this.cb.isNotificationsEnabled() && this.cb.isBadgeEnabled()),
    );
    return { state: this.timer.isArmed() ? "armed" : "idle", blockers };
  }

  buildBlockers(win: BrowserWindow | null, notificationsBlocked: boolean): HibernateBlockers {
    return emptyHibernateBlockers({
      visible: win ? win.isVisible() : false,
      stopping: this.cb.isStopping(),
      notifications: notificationsBlocked,
      downloads: this.cb.hasActiveDownloads(),
      preview: this.cb.hasOpenPreviewWindows(),
      sessionWindow: this.cb.hasOpenSessionWindows(),
      sidebar: this.cb.hasActiveSidebarTab(),
      memoryDraft: this.cb.hasMemoryDraft(),
      mediaActivity: this.hasMediaActivity(),
      remote: this.cb.isRemoteHostActive(),
    });
  }

  scheduleHibernate(): void {
    this.timer.schedule((generation) => {
      const win = this.cb.getMainWindow();
      if (!win || win.isDestroyed()) {
        return;
      }

      // Phase 1 hibernation allows banner-only notifications via SSE takeover; badge/both remain blocked.
      if (!this.cb.isNotificationsEnabled() || this.cb.isBadgeEnabled()) {
        const blockers = this.buildBlockers(win, this.cb.isNotificationsEnabled());
        const result = this.timer.evaluateExpire(generation, this.cb.getPage(), blockers);
        if (result.action === "cancel") {
          return;
        }
        if (result.action === "retry") {
          this.scheduleHibernate();
          return;
        }
        this.resetRecoveryState();
        this.cb.finalizeDestroy(result.nextPage);
        return;
      }

      if (!this.timer.isCurrentGeneration(generation)) {
        return;
      }
      const homeLogin = this.cb.getHomeLogin();
      const precheck = evaluateNotificationTakeoverPrecheck(
        this.cb.getPage(),
        this.buildBlockers(win, false),
        Boolean(homeLogin),
      );
      if (precheck === "cancel") {
        this.timer.cancel();
        return;
      }
      if (precheck === "retry" || !homeLogin) {
        this.scheduleHibernate();
        return;
      }
      void this.completeHibernateWithNotificationTakeover(generation, win, homeLogin);
    });
  }

  onNotificationFlagsChanged(enabled: boolean, badgeEnabled: boolean): void {
    if (!enabled || badgeEnabled) {
      this.stopNotifications();
    }
  }

  onMainWindowVisible(): void {
    this.timer.cancel();
    if (!this.isWakeHandoffPending()) {
      this.resetRecoveryState();
    }
    if (!this.bridge.isAwaitingWakeHandoff() && !this.isWakeHandoffPending()) {
      this.stopNotifications();
    }
  }

  onMainWindowHidden(canHibernate: boolean): void {
    this.flushPendingWakeNotifications();
    if (canHibernate) {
      this.scheduleHibernate();
    } else {
      this.timer.cancel();
      if (this.cb.getPage().kind !== "hibernated") {
        this.stopNotifications();
      }
    }
  }

  onMainWindowVisibilityChanged(): void {
    if (!this.cb.isMainWindowVisibleAndFocused()) {
      this.flushPendingWakeNotifications();
    }
  }

  onLeftLocalWebPage(): void {
    this.flushPendingWakeNotifications();
    this.stopNotifications();
  }

  beginWakeHandoff(): number | null {
    this.resetRecoveryState();
    const generation = this.bridge.beginWakeHandoff();
    this.activeWakeHandoffGeneration = generation;
    return generation;
  }

  completeWakeHandoff(handoff?: NotificationStreamHandoffPayload): boolean {
    if (this.bridge.isAwaitingWakeHandoff()) {
      const completed = this.bridge.completeWakeHandoff(
        this.activeWakeHandoffGeneration ?? undefined,
      );
      if (!completed) {
        return false;
      }
      this.resetRecoveryState();
      this.activeWakeHandoffGeneration = null;
      this.drainPendingWakeNotifications(handoff);
      return true;
    }
    if (this.activeWakeHandoffGeneration !== null) {
      this.bridge.stopAndRelease(this.cb.getHomeLogin());
      this.resetRecoveryState();
      this.activeWakeHandoffGeneration = null;
      this.drainPendingWakeNotifications(handoff);
      return true;
    }
    return false;
  }

  handleHibernatedWebConnected(previousLogin: string | null, nextLogin: string): void {
    if (!this.canRunHibernatedBridge()) {
      return;
    }
    if (previousLogin !== nextLogin) {
      this.lastRejectedLogin = null;
    }
    if (previousLogin === nextLogin && this.bridge.isActive()) {
      return;
    }
    const resumeCursor = this.recoveryResumeCursor ?? this.bridge.getLastCursor();
    void this.restartHibernatedBridge(nextLogin, resumeCursor);
  }

  stopNotifications(): void {
    this.resetRecoveryState();
    this.activeWakeHandoffGeneration = null;
    this.clearPendingWakeNotifications();
    this.bridge.stop();
  }

  dispose(): void {
    this.timer.cancel();
    this.stopNotifications();
    this.activeMediaActivities.clear();
  }

  private isBannerNotificationMode(): boolean {
    return this.cb.isNotificationsEnabled() && !this.cb.isBadgeEnabled();
  }

  private canRunHibernatedBridge(): boolean {
    return (
      !this.cb.isStopping() &&
      this.cb.getPage().kind === "hibernated" &&
      this.isBannerNotificationMode()
    );
  }

  private isWakeHandoffPending(): boolean {
    const kind = this.cb.getPage().kind;
    return (
      !this.cb.isStopping() &&
      (kind === "loading" || kind === "web") &&
      this.activeWakeHandoffGeneration !== null &&
      this.isBannerNotificationMode()
    );
  }

  private canRecoverBridge(): boolean {
    return this.canRunHibernatedBridge() || this.isWakeHandoffPending();
  }

  private resetRecoveryState(): void {
    this.recoveryGeneration += 1;
    this.recoveryAttempts = 0;
    this.lastRejectedLogin = null;
    this.recoveryResumeCursor = null;
    if (this.recoveryTimer !== null) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }

  private async completeHibernateWithNotificationTakeover(
    generation: number,
    expectedWin: BrowserWindow,
    loginUrl: string,
  ): Promise<void> {
    const started = await this.bridge.start(loginUrl);
    if (!started.ok) {
      this.bridge.stop();
      if (this.timer.isCurrentGeneration(generation)) {
        this.scheduleHibernate();
      }
      return;
    }
    const currentWin = this.cb.getMainWindow();
    if (
      !this.timer.isCurrentGeneration(generation) ||
      !currentWin ||
      currentWin !== expectedWin ||
      currentWin.isDestroyed()
    ) {
      this.bridge.stop();
      return;
    }
    const notificationsBlocked = this.cb.isNotificationsEnabled() && this.cb.isBadgeEnabled();
    if (!this.cb.isNotificationsEnabled() || this.cb.isBadgeEnabled()) {
      this.bridge.stop();
    } else if (this.cb.getHomeLogin() !== loginUrl) {
      this.bridge.stop();
      this.scheduleHibernate();
      return;
    }
    const recheck = this.timer.evaluateExpire(
      generation,
      this.cb.getPage(),
      this.buildBlockers(currentWin, notificationsBlocked),
    );
    if (recheck.action !== "destroy") {
      this.bridge.stop();
      if (recheck.action === "retry") {
        this.scheduleHibernate();
      }
      return;
    }
    this.resetRecoveryState();
    this.cb.finalizeDestroy(recheck.nextPage);
  }

  private async restartHibernatedBridge(
    loginUrl: string,
    resumeCursor: string | null = null,
  ): Promise<void> {
    if (resumeCursor) {
      this.recoveryResumeCursor = resumeCursor;
    }
    const gen = this.recoveryGeneration;
    const effectiveCursor = this.recoveryResumeCursor;
    const started = await this.bridge.start(
      loginUrl,
      effectiveCursor ? { resumeCursor: effectiveCursor } : undefined,
    );
    if (gen !== this.recoveryGeneration) {
      if (started.ok && this.cb.getPage().kind !== "hibernated") {
        this.bridge.stop();
      }
      return;
    }
    if (started.ok) {
      this.recoveryAttempts = 0;
      this.lastRejectedLogin = null;
      this.recoveryResumeCursor = null;
      if (this.recoveryTimer !== null) {
        clearTimeout(this.recoveryTimer);
        this.recoveryTimer = null;
      }
      return;
    }
    if (!this.canRunHibernatedBridge() || started.reason === "stopped") {
      return;
    }
    if (started.reason === "http_401" || started.reason === "http_403") {
      this.lastRejectedLogin = loginUrl;
    }
    this.scheduleBridgeRecovery(`restart_${started.reason}`, 0);
  }

  private handleBridgeAuthRejected(statusCode: number, lastCursor: string | null): void {
    if (!this.canRecoverBridge()) {
      return;
    }
    if (lastCursor) {
      this.recoveryResumeCursor = lastCursor;
    }
    this.lastRejectedLogin = this.cb.getHomeLogin();
    this.scheduleBridgeRecovery(`auth_${String(statusCode)}`, 0);
  }

  private scheduleBridgeRecovery(reason: string, delayMs: number): void {
    if (!this.canRecoverBridge()) {
      return;
    }
    if (this.recoveryTimer !== null) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (delayMs <= 0) {
      void this.runBridgeRecovery(reason);
      return;
    }
    const gen = this.recoveryGeneration;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      if (gen !== this.recoveryGeneration) {
        return;
      }
      void this.runBridgeRecovery(reason);
    }, delayMs);
    this.recoveryTimer.unref?.();
  }

  private async runBridgeRecovery(reason: string): Promise<void> {
    if (this.recoveryInFlight || !this.canRecoverBridge()) {
      return;
    }
    this.recoveryInFlight = true;
    const gen = this.recoveryGeneration;
    let nextRetryDelayMs: number | null = null;
    let shouldWakeUnrecoverable = false;
    let exhaustedDuringWake = false;

    try {
      const liveLogin = await this.cb.readLiveWebLogin().catch(() => null);
      if (gen !== this.recoveryGeneration || !this.canRecoverBridge()) {
        return;
      }
      if (this.bridge.isActive()) {
        this.recoveryAttempts = 0;
        this.lastRejectedLogin = null;
        this.recoveryResumeCursor = null;
        return;
      }

      if (liveLogin && liveLogin !== this.lastRejectedLogin) {
        this.cb.setHomeLogin(liveLogin);
        const preserveWakeHandoff = this.isWakeHandoffPending();
        const startPromise = this.bridge.start(liveLogin, {
          ...(this.recoveryResumeCursor ? { resumeCursor: this.recoveryResumeCursor } : {}),
          ...(preserveWakeHandoff ? { awaitingWakeHandoff: true } : {}),
        });
        if (preserveWakeHandoff && this.bridge.isAwaitingWakeHandoff()) {
          this.activeWakeHandoffGeneration = this.bridge.getWakeHandoffGeneration();
        }
        const started = await startPromise;
        if (gen !== this.recoveryGeneration || !this.canRecoverBridge()) {
          if (started.ok) {
            this.bridge.stop();
          }
          return;
        }
        if (started.ok) {
          this.recoveryAttempts = 0;
          this.lastRejectedLogin = null;
          this.recoveryResumeCursor = null;
          if (preserveWakeHandoff && this.bridge.isAwaitingWakeHandoff()) {
            this.activeWakeHandoffGeneration = this.bridge.getWakeHandoffGeneration();
          }
          return;
        }
        if (started.reason === "http_401" || started.reason === "http_403") {
          this.lastRejectedLogin = liveLogin;
        }
      }

      if (!this.canRecoverBridge()) {
        return;
      }
      if (this.recoveryAttempts < this.recoveryMaxAttempts) {
        this.recoveryAttempts += 1;
        this.cb.triggerReadinessEnsure();
        nextRetryDelayMs = this.recoveryBackoffMs * this.recoveryAttempts;
      } else {
        this.recoveryAttempts = 0;
        if (this.cb.getPage().kind === "hibernated") {
          shouldWakeUnrecoverable = true;
        } else {
          exhaustedDuringWake = true;
        }
      }
    } finally {
      this.recoveryInFlight = false;
    }

    if (gen !== this.recoveryGeneration || !this.canRecoverBridge()) {
      return;
    }
    if (shouldWakeUnrecoverable) {
      this.cb.wakeHiddenAfterUnrecoverableBridge(reason);
    } else if (exhaustedDuringWake) {
      this.activeWakeHandoffGeneration = null;
      this.recoveryResumeCursor = null;
      this.flushPendingWakeNotifications();
    } else if (nextRetryDelayMs !== null) {
      this.scheduleBridgeRecovery(reason, nextRetryDelayMs);
    }
  }

  private handleBridgeNotification(event: HibernateNotificationEvent): void {
    if (!this.isBannerNotificationMode()) {
      return;
    }
    const awaitingHandoff = this.bridge.isAwaitingWakeHandoff() || this.isWakeHandoffPending();
    if (!awaitingHandoff || !this.cb.isMainWindowVisibleAndFocused()) {
      this.deliverNotification(event);
      return;
    }
    if (this.pendingWakeNotifications.length >= this.maxWakeHandoffQueue) {
      const oldest = this.pendingWakeNotifications.shift();
      if (oldest) {
        clearTimeout(oldest.timer);
        this.deliverNotification(oldest.event);
      }
    }
    const entry: PendingWakeNotification = {
      event,
      timer: setTimeout(() => {
        const index = this.pendingWakeNotifications.indexOf(entry);
        if (index !== -1) {
          this.pendingWakeNotifications.splice(index, 1);
        }
        if (this.isBannerNotificationMode()) {
          this.deliverNotification(entry.event);
        }
      }, this.wakeHandoffHoldMs),
    };
    entry.timer.unref?.();
    this.pendingWakeNotifications.push(entry);
  }

  private drainPendingWakeNotifications(handoff?: NotificationStreamHandoffPayload): void {
    if (this.pendingWakeNotifications.length === 0) {
      return;
    }
    const queued = this.pendingWakeNotifications.splice(0);
    for (const entry of queued) {
      clearTimeout(entry.timer);
    }
    if (!this.isBannerNotificationMode()) {
      return;
    }
    const stillFocused = this.cb.isMainWindowVisibleAndFocused();
    for (const entry of queued) {
      if (stillFocused && matchesWakeViewingTarget(entry.event, handoff)) {
        continue;
      }
      this.deliverNotification(entry.event);
    }
  }

  private flushPendingWakeNotifications(): void {
    if (this.pendingWakeNotifications.length === 0) {
      return;
    }
    const queued = this.pendingWakeNotifications.splice(0);
    for (const entry of queued) {
      clearTimeout(entry.timer);
    }
    if (!this.isBannerNotificationMode()) {
      return;
    }
    for (const entry of queued) {
      this.deliverNotification(entry.event);
    }
  }

  private clearPendingWakeNotifications(): void {
    for (const entry of this.pendingWakeNotifications.splice(0)) {
      clearTimeout(entry.timer);
    }
  }

  private deliverNotification(event: HibernateNotificationEvent): void {
    void this.cb
      .sendNotification({
        title: event.message.title,
        body: event.message.body,
        kind: event.message.kind,
        tag: event.message.tag ?? null,
        sessionId: event.message.sessionId ?? null,
        roomId: event.message.roomId ?? null,
        eventId: event.eventId,
      })
      .catch(() => undefined);
  }
}
