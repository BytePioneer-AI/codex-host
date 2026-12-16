/** Application-icon badge for native shells: sessions needing acknowledgement, counted once per session. */
import type { ShellNotificationBridge } from "./shell-notifications.ts";

export interface BadgeSessionStatus {
  readonly completionUnread: boolean;
  readonly pendingInteraction: unknown;
}

export interface ShellBadgeSource {
  /** Current Session UI status keyed by Session identity. */
  readonly statuses: () => Iterable<readonly [string, BadgeSessionStatus]>;
  readonly session: (
    sessionId: string,
  ) =>
    { readonly blank?: boolean; readonly retainedBy: { readonly mainView?: number } } | undefined;
  readonly isArchived: (sessionId: string) => boolean;
  readonly isFocused: () => boolean;
  /** `true` while a panel covers the main view and hides its retained sessions. */
  readonly isMainViewCovered?: () => boolean;
}

/** Whether the user can currently see the sessions retained by the main view. */
function isViewingMainView(
  source: Pick<ShellBadgeSource, "isFocused" | "isMainViewCovered">,
): boolean {
  return source.isFocused() && source.isMainViewCovered?.() !== true;
}

/**
 * Whether a panel replaces the conversation in the main area. The layout renders the active
 * panel instead of the sessions whenever one is active, whichever panel it is.
 */
export function isMainViewCoveredByPanel(activePanelId: string | null): boolean {
  return activePanelId !== null;
}

/** Whether the user is currently seeing the session retained by the main view. */
export function isViewingMainSession(
  source: Pick<ShellBadgeSource, "session" | "isFocused" | "isMainViewCovered">,
  sessionId: string,
): boolean {
  return isViewingMainView(source) && isMainView(source.session(sessionId));
}

function isMainView(session: ReturnType<ShellBadgeSource["session"]>): boolean {
  return (session?.retainedBy.mainView ?? 0) > 0;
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
  const viewing = isViewingMainView(source);
  for (const [sessionId, status] of source.statuses()) {
    if (status.completionUnread || status.pendingInteraction !== undefined) {
      ids.add(sessionId);
    }
  }
  let count = 0;
  for (const sessionId of ids) {
    const session = source.session(sessionId);
    if (!session || session.blank === true || source.isArchived(sessionId)) continue;
    if (viewing && isMainView(session)) continue;
    count += 1;
  }
  return count;
}

export class ShellBadgeTracker {
  readonly #bridge: Pick<ShellNotificationBridge, "getState" | "setBadgeCount">;
  readonly #source: ShellBadgeSource;
  // uiSession marks the selected session read even when the window is in the background.
  // For every other session, rely on uiSession so explicit mark-as-read takes effect.
  readonly #notified = new Set<string>();
  #lastCount: number | undefined;
  #active: boolean | undefined;
  #settingsRequest = 0;

  constructor(
    bridge: Pick<ShellNotificationBridge, "getState" | "setBadgeCount">,
    source: ShellBadgeSource,
  ) {
    this.#bridge = bridge;
    this.#source = source;
  }

  /** Counts a notification that arrived while its session was not being seen. */
  record(sessionId: string | undefined): void {
    if (
      sessionId !== undefined &&
      !isViewingMainView(this.#source) &&
      isMainView(this.#source.session(sessionId))
    ) {
      this.#notified.add(sessionId);
    }
    this.sync();
  }

  /** Updates the badge when native notification settings change. */
  async refreshSettings(): Promise<void> {
    if (this.#bridge.setBadgeCount === undefined) return;
    const request = ++this.#settingsRequest;
    const state = await this.#bridge.getState().catch(() => undefined);
    if (state === undefined || request !== this.#settingsRequest) return;
    if (state.badgeSupported !== true) return;
    this.#active = state.enabled && (state.mode === "badge" || state.mode === "both");
    this.sync();
  }

  /** Restores the current count after a preview. */
  refresh(): void {
    this.#lastCount = undefined;
    this.sync();
  }

  /** Drops sessions the user has viewed and pushes the recount when it changed. */
  readonly sync = (): void => {
    const viewing = isViewingMainView(this.#source);
    for (const sessionId of this.#notified) {
      const session = this.#source.session(sessionId);
      if (
        viewing ||
        !isMainView(session) ||
        session?.blank === true ||
        this.#source.isArchived(sessionId)
      ) {
        this.#notified.delete(sessionId);
      }
    }
    if (this.#active === undefined) return;
    const count = this.#active ? countBadgeSessions(this.#source, this.#notified) : 0;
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
  void tracker.refreshSettings();
  return tracker.sync;
}

export function stopShellBadge(): void {
  tracker = undefined;
}

export function refreshShellBadgeSettings(): void {
  void tracker?.refreshSettings();
}

/** Reports a `codexhost/notification` that passed the delivery gate, so its session counts. */
export function recordShellBadgeNotification(sessionId: string | undefined): void {
  tracker?.record(sessionId);
}

/** Re-pushes the real count to the shell after a transient preview replaced it. */
export function refreshShellBadge(): void {
  tracker?.refresh();
}
