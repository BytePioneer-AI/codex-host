/** Application-icon badge for native shells, counted once per session or room. */
import type {
  ShellBadgeNotificationTarget,
  ShellBadgeSession,
  ShellNotificationBridge,
} from "./shell-notifications.ts";

export interface BadgeRoomStatus {
  readonly roomId: string;
  readonly title: string;
  readonly unread: boolean;
  readonly updatedAt: number;
  readonly running?: boolean;
  readonly hasError?: boolean;
}

export interface BadgeSessionStatus {
  readonly completionUnread: boolean;
  readonly pendingInteraction: unknown;
  readonly failed?: boolean;
}

export interface ShellBadgeSource {
  readonly rooms?: () => readonly BadgeRoomStatus[];
  readonly isViewingRoom?: (roomId: string) => boolean;
  readonly isGroupDelegate?: (sessionId: string) => boolean;
  readonly isGroupMemberSession?: (sessionId: string) => boolean;
  readonly muteGroupMemberNotifications?: () => boolean;
  readonly isFailedSession?: (sessionId: string) => boolean;
  readonly isFailedRoom?: (roomId: string) => boolean;
  /** Current Session UI status keyed by Session identity. */
  readonly statuses: () => Iterable<readonly [string, BadgeSessionStatus]>;
  readonly session: (sessionId: string) =>
    | {
        readonly displayTitle: string;
        readonly updatedAt: number;
        readonly blank?: boolean;
        readonly projectionValues?: { readonly threadFailed?: boolean };
        readonly retainedBy: { readonly mainView?: number; readonly splitPane?: number };
      }
    | undefined;
  readonly isArchived: (sessionId: string) => boolean;
  readonly isFocused: () => boolean;
  /** `true` while a panel covers the main view and hides its retained sessions. */
  readonly isMainViewCovered?: () => boolean;
  /** Sessions shown by the split panes the main area currently displays. */
  readonly visibleSplitPaneSessions?: () => ReadonlySet<string>;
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

function isCompletionNotification(kind: string | undefined): boolean {
  return kind === "turn" || kind === "error";
}

function isRoutineTurnNotification(kind: string | undefined): boolean {
  return kind === "turn" || kind === undefined;
}

/**
 * Lists sessions with an unread completion, a pending interaction, or a notification that
 * arrived while they were out of view. Archived, blank, and currently viewed sessions do not count.
 * Sessions waiting for the user come first, then the most recently updated.
 */
export function listBadgeSessions(
  source: ShellBadgeSource,
  notified: ReadonlySet<string>,
  notifiedRooms: ReadonlySet<string> = new Set(),
): ShellBadgeSession[] {
  const ids = new Set(notified);
  const waiting = new Set<string>();
  const viewing = isViewingMainView(source);
  const muteGroupMembers = source.muteGroupMemberNotifications?.() === true;
  const visibleSplitPaneSessions = viewing ? source.visibleSplitPaneSessions?.() : undefined;
  for (const [sessionId, status] of source.statuses()) {
    const hasPending = status.pendingInteraction !== undefined;
    const isFailed =
      status.failed === true ||
      source.isFailedSession?.(sessionId) === true ||
      source.session(sessionId)?.projectionValues?.threadFailed === true;
    const suppressRoutineCompletion =
      muteGroupMembers &&
      !hasPending &&
      !isFailed &&
      status.completionUnread &&
      source.isGroupMemberSession?.(sessionId) === true;
    if ((status.completionUnread && !suppressRoutineCompletion) || hasPending) {
      ids.add(sessionId);
    }
    if (hasPending) waiting.add(sessionId);
  }
  const listed: (ShellBadgeSession & { readonly updatedAt: number })[] = [];
  for (const sessionId of ids) {
    const session = source.session(sessionId);
    if (!session || session.blank === true || source.isArchived(sessionId)) continue;
    if (viewing && (isMainView(session) || visibleSplitPaneSessions?.has(sessionId))) continue;
    listed.push({
      sessionId,
      title: session.displayTitle,
      waiting: waiting.has(sessionId),
      updatedAt: session.updatedAt,
    });
  }
  for (const { roomId, title, unread, updatedAt, running, hasError } of source.rooms?.() ?? []) {
    const roomNotified = notifiedRooms.has(roomId);
    const roomFailed = hasError === true || source.isFailedRoom?.(roomId) === true;
    if (!unread && !roomNotified && !roomFailed) continue;
    if (muteGroupMembers && running === true && !roomNotified && !roomFailed) continue;
    if (source.isFocused() && source.isViewingRoom?.(roomId)) continue;
    listed.push({ roomId, title, waiting: false, updatedAt });
  }
  return listed
    .sort((a, b) => Number(b.waiting) - Number(a.waiting) || b.updatedAt - a.updatedAt)
    .map(({ updatedAt: _, ...target }) => target);
}

export class ShellBadgeTracker {
  readonly #bridge: Pick<ShellNotificationBridge, "getState" | "setBadgeCount">;
  readonly #source: ShellBadgeSource;
  // uiSession marks the selected session read even when the window is in the background.
  // For every other session, rely on uiSession so explicit mark-as-read takes effect.
  // Entries record whether non-completion alerts must survive group-delegate filtering and
  // whether an error-backed entry is linked to `source.isFailedSession` for retry recovery.
  readonly #notified = new Map<
    string,
    { preserveForDelegate: boolean; errorOnly: boolean; errorTracked: boolean }
  >();
  readonly #notifiedRooms = new Map<string, { errorOnly: boolean; errorTracked: boolean }>();
  #lastPushed: string | undefined;
  #active: boolean | undefined;
  #settingsRequest = 0;

  constructor(
    bridge: Pick<ShellNotificationBridge, "getState" | "setBadgeCount">,
    source: ShellBadgeSource,
  ) {
    this.#bridge = bridge;
    this.#source = source;
  }

  /** Counts a notification that arrived while its target was not being seen. */
  record(target: string | ShellBadgeNotificationTarget | undefined): void {
    const { sessionId, roomId, kind } =
      typeof target === "string" ? { sessionId: target } : (target ?? {});
    if (roomId !== undefined) {
      const viewingRoom = this.#source.isFocused() && this.#source.isViewingRoom?.(roomId) === true;
      const backgroundViewed = !this.#source.isFocused() && this.#source.isViewingRoom?.(roomId);
      if (backgroundViewed || (!viewingRoom && kind === "error")) {
        const prev = this.#notifiedRooms.get(roomId);
        const errorOnly = !backgroundViewed && (prev === undefined || prev.errorOnly);
        const errorTracked =
          (prev?.errorTracked ?? false) || this.#source.isFailedRoom?.(roomId) === true;
        this.#notifiedRooms.set(roomId, { errorOnly, errorTracked });
      }
    } else if (sessionId !== undefined) {
      const muteGroupMembers = this.#source.muteGroupMemberNotifications?.() === true;
      const isMutedGroupMember =
        muteGroupMembers && this.#source.isGroupMemberSession?.(sessionId) === true;
      const viewing = isViewingMainView(this.#source);
      const inMainView = isMainView(this.#source.session(sessionId));
      const visibleSplitPane = viewing && this.#source.visibleSplitPaneSessions?.().has(sessionId);
      const recordSession = (preserve: boolean, errorOnly: boolean) => {
        const prev = this.#notified.get(sessionId);
        const tracked =
          (prev?.errorTracked ?? false) ||
          (errorOnly && this.#source.isFailedSession?.(sessionId) === true);
        this.#notified.set(sessionId, {
          preserveForDelegate: (prev?.preserveForDelegate ?? false) || preserve,
          errorOnly: prev === undefined ? errorOnly : prev.errorOnly && errorOnly,
          errorTracked: tracked,
        });
      };
      if (!viewing && inMainView) {
        if (isMutedGroupMember && isRoutineTurnNotification(kind)) {
          this.sync();
          return;
        }
        const completion = isCompletionNotification(kind);
        const preserveForGroupMember = isMutedGroupMember && !isRoutineTurnNotification(kind);
        if (
          preserveForGroupMember ||
          !completion ||
          this.#source.isGroupDelegate?.(sessionId) !== true
        ) {
          recordSession(!completion || preserveForGroupMember, kind === "error");
        }
      } else if (
        isMutedGroupMember &&
        kind === "error" &&
        !visibleSplitPane &&
        !(viewing && inMainView)
      ) {
        recordSession(true, true);
      }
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
    this.#lastPushed = undefined;
    this.sync();
  }

  /** Drops explicitly acknowledged sessions even if they were never viewed in the main area. */
  markRead(sessionIds: Iterable<string>): void {
    let changed = false;
    for (const sessionId of sessionIds) {
      if (this.#notified.delete(sessionId)) changed = true;
    }
    if (changed) this.sync();
  }

  markRoomsRead(roomIds: Iterable<string>): void {
    for (const id of roomIds) this.#notifiedRooms.delete(id);
    this.sync();
  }

  /** Drops targets the user has viewed and pushes the recount when it changed. */
  readonly sync = (): void => {
    const viewing = isViewingMainView(this.#source);
    const muteGroupMembers = this.#source.muteGroupMemberNotifications?.() === true;
    for (const [sessionId, entry] of this.#notified) {
      const session = this.#source.session(sessionId);
      if (entry.errorOnly && this.#source.isFailedSession !== undefined) {
        const failedNow =
          this.#source.isFailedSession(sessionId) ||
          session?.projectionValues?.threadFailed === true;
        if (failedNow) {
          entry.errorTracked = true;
        } else if (entry.errorTracked) {
          this.#notified.delete(sessionId);
          continue;
        }
      }
      if (
        !session ||
        (viewing && isMainView(session)) ||
        session.blank === true ||
        this.#source.isArchived(sessionId) ||
        (!entry.preserveForDelegate &&
          (this.#source.isGroupDelegate?.(sessionId) === true ||
            (muteGroupMembers && this.#source.isGroupMemberSession?.(sessionId) === true)))
      ) {
        this.#notified.delete(sessionId);
      }
    }
    const rooms = this.#source.rooms?.() ?? [];
    for (const [roomId, entry] of this.#notifiedRooms) {
      const room = rooms.find((item) => item.roomId === roomId);
      if (entry.errorOnly && this.#source.isFailedRoom !== undefined) {
        const failedNow = this.#source.isFailedRoom(roomId) || room?.hasError === true;
        if (failedNow) {
          entry.errorTracked = true;
        } else if (entry.errorTracked) {
          this.#notifiedRooms.delete(roomId);
          continue;
        }
      }
      if (!room || (this.#source.isFocused() && this.#source.isViewingRoom?.(roomId))) {
        this.#notifiedRooms.delete(roomId);
      }
    }
    if (this.#active === undefined) return;
    const sessions = this.#active
      ? listBadgeSessions(
          this.#source,
          new Set(this.#notified.keys()),
          new Set(this.#notifiedRooms.keys()),
        )
      : [];
    const pushed = JSON.stringify(sessions);
    if (pushed === this.#lastPushed) return;
    this.#lastPushed = pushed;
    void this.#bridge.setBadgeCount?.(sessions.length, sessions).catch(() => undefined);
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

/** Starts shell badge tracking and wires store/window listeners, returning a single cleanup function. */
export function bindShellBadge(
  bridge: ShellNotificationBridge,
  source: ShellBadgeSource,
  deps: {
    readonly subscribables: readonly (
      { readonly subscribe: (listener: () => void) => () => void } | undefined
    )[];
    readonly onCompletionsRead: (listener: (ids: readonly string[]) => void) => () => void;
  },
): () => void {
  const sync = startShellBadge(bridge, source);
  const offs = [
    ...deps.subscribables.map((item) => item?.subscribe(sync) ?? (() => {})),
    deps.onCompletionsRead(acknowledgeShellBadge),
  ];
  window.addEventListener("focus", sync);
  window.addEventListener("blur", sync);
  document.addEventListener("visibilitychange", sync);
  return () => {
    for (const off of offs) off();
    window.removeEventListener("focus", sync);
    window.removeEventListener("blur", sync);
    document.removeEventListener("visibilitychange", sync);
    stopShellBadge();
  };
}

export function stopShellBadge(): void {
  tracker = undefined;
}

export function refreshShellBadgeSettings(): void {
  void tracker?.refreshSettings();
}

/** Reports a `codexhost/notification` that was not already seen by the user. */
export function recordShellBadgeNotification(
  target: string | ShellBadgeNotificationTarget | undefined,
): void {
  tracker?.record(target);
}

export function acknowledgeShellBadgeRooms(roomIds: Iterable<string>): void {
  tracker?.markRoomsRead(roomIds);
}

/** Clears explicitly marked-read sessions from the notification fallback tracker. */
export function acknowledgeShellBadge(sessionIds: Iterable<string>): void {
  tracker?.markRead(sessionIds);
}

/** Re-pushes the real count to the shell after a transient preview replaced it. */
export function refreshShellBadge(): void {
  tracker?.refresh();
}
