/** Application-icon badge for native shells: sessions needing acknowledgement, counted once per session. */
import type { ShellNotificationBridge } from "./shell-notifications.ts";

export interface BadgeSessionStatus {
  readonly completionUnread: boolean;
  readonly pendingInteraction: unknown;
}

export interface ShellBadgeSource {
  /** Current Session UI status keyed by Session identity. */
  readonly statuses: () => Iterable<readonly [string, BadgeSessionStatus]>;
  /** True for sessions the badge ignores, such as archived or blank ones. */
  readonly isExcluded: (sessionId: string) => boolean;
  readonly isMainView: (sessionId: string) => boolean;
  readonly isFocused: () => boolean;
}

/**
 * Counts sessions with an unread completion, a pending interaction, or a notification that
 * arrived while they were out of view. Archived, blank, and currently viewed sessions do not count.
 */
export function countBadgeSessions(
  source: ShellBadgeSource,
  notified: ReadonlySet<string>,
): number {
  const ids = new Set(notified);
  for (const [sessionId, status] of source.statuses()) {
    if (status.completionUnread || status.pendingInteraction !== undefined) {
      ids.add(sessionId);
    }
  }
  let count = 0;
  for (const sessionId of ids) {
    if (source.isExcluded(sessionId)) continue;
    if (source.isFocused() && source.isMainView(sessionId)) continue;
    count += 1;
  }
  return count;
}

export class ShellBadgeTracker {
  readonly #bridge: ShellNotificationBridge;
  readonly #source: ShellBadgeSource;
  // uiSession marks the selected session read even when the window is in the background.
  // For every other session, rely on uiSession so explicit mark-as-read takes effect.
  readonly #notified = new Set<string>();
  #lastCount = -1;

  constructor(bridge: ShellNotificationBridge, source: ShellBadgeSource) {
    this.#bridge = bridge;
    this.#source = source;
  }

  /** Counts a notification that arrived while its session was not being viewed. */
  record(sessionId: string | undefined): void {
    if (
      sessionId !== undefined &&
      !this.#source.isFocused() &&
      this.#source.isMainView(sessionId)
    ) {
      this.#notified.add(sessionId);
    }
    this.sync();
  }

  /** Pushes the count even when it has not changed, e.g. after the reminder style switched. */
  refresh(): void {
    this.#lastCount = -1;
    this.sync();
  }

  /** Drops sessions the user has viewed and pushes the recount when it changed. */
  readonly sync = (): void => {
    for (const sessionId of this.#notified) {
      if (
        this.#source.isFocused() ||
        !this.#source.isMainView(sessionId) ||
        this.#source.isExcluded(sessionId)
      ) {
        this.#notified.delete(sessionId);
      }
    }
    const count = countBadgeSessions(this.#source, this.#notified);
    if (count === this.#lastCount) return;
    this.#lastCount = count;
    void this.#bridge.setBadgeCount?.(count).catch(() => undefined);
  };
}

let tracker: ShellBadgeTracker | undefined;

/** Starts tracking for the live native shell and returns the function to call when inputs change. */
export function startShellBadge(
  bridge: ShellNotificationBridge,
  source: ShellBadgeSource,
): () => void {
  tracker = new ShellBadgeTracker(bridge, source);
  tracker.sync();
  return tracker.sync;
}

export function stopShellBadge(): void {
  tracker = undefined;
}

/** Reports a `codexhost/notification` that passed the delivery gate, so its session counts. */
export function recordShellBadgeNotification(sessionId: string | undefined): void {
  tracker?.record(sessionId);
}

/** Re-pushes the real count to the shell after a transient preview replaced it. */
export function refreshShellBadge(): void {
  tracker?.refresh();
}
