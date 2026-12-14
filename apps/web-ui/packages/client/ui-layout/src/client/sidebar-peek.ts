/**
 * Pure state machine and persistence helpers for desktop collapsed-sidebar
 * Hover Peek. Keeps all timing (120ms open / 300ms close), interaction locks
 * (context menu, focused input / rename dialog, session drag), and Escape /
 * immediate-dismiss rules decoupled from React DOM bindings.
 */

export const SIDEBAR_PEEK_STORAGE_KEY = "codexhost.sidebar.hoverPeek";
export const SIDEBAR_PEEK_OPEN_DELAY_MS = 120;
export const SIDEBAR_PEEK_CLOSE_DELAY_MS = 300;

export type SidebarPeekLockReason = "context-menu" | "focus-input" | "session-drag";

export interface SidebarPeekSnapshot {
  readonly open: boolean;
  readonly locked: boolean;
  readonly locks: ReadonlySet<SidebarPeekLockReason>;
}

export interface SidebarPeekTimers {
  readonly setTimeout: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface SidebarPeekMachineOptions {
  readonly openDelayMs?: number;
  readonly closeDelayMs?: number;
  readonly timers?: SidebarPeekTimers;
  readonly onChange?: (snapshot: SidebarPeekSnapshot) => void;
}

export interface SidebarPeekMachine {
  getSnapshot(): SidebarPeekSnapshot;
  setEnabled(enabled: boolean): void;
  pointerEnterTrigger(): void;
  pointerEnterSurface(): void;
  pointerLeave(): void;
  setLock(
    reason: SidebarPeekLockReason,
    active: boolean,
    options?: { readonly pointerInside?: boolean },
  ): void;
  closeImmediate(): void;
  handleEscape(): boolean;
  dispose(): void;
}

const DEFAULT_TIMERS: SidebarPeekTimers = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => {
    globalThis.clearTimeout(handle);
  },
};

/** Read persisted Hover Peek preference (defaults to enabled). */
export function readSidebarPeekEnabled(
  storage: Pick<Storage, "getItem"> | undefined = typeof window !== "undefined"
    ? window.localStorage
    : undefined,
): boolean {
  try {
    return storage?.getItem(SIDEBAR_PEEK_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

/** Persist Hover Peek preference to localStorage. */
export function writeSidebarPeekEnabled(
  enabled: boolean,
  storage: Pick<Storage, "setItem"> | undefined = typeof window !== "undefined"
    ? window.localStorage
    : undefined,
): void {
  try {
    storage?.setItem(SIDEBAR_PEEK_STORAGE_KEY, enabled ? "true" : "false");
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
}

/**
 * Create a self-contained Hover Peek state machine.
 *
 * - Hovering the collapsed rail or top-left expand button opens peek after `openDelayMs` (120ms).
 * - Leaving the rail/peek surface closes peek after `closeDelayMs` (300ms) unless locked.
 * - Active locks (`context-menu`, `focus-input`, `session-drag`) prevent auto-close;
 *   releasing the final lock resumes the 300ms close timer if the pointer is outside.
 * - Switching sessions, pressing Escape, or disabling peek closes immediately.
 */
export function createSidebarPeekMachine(
  options: SidebarPeekMachineOptions = {},
): SidebarPeekMachine {
  const openDelayMs = options.openDelayMs ?? SIDEBAR_PEEK_OPEN_DELAY_MS;
  const closeDelayMs = options.closeDelayMs ?? SIDEBAR_PEEK_CLOSE_DELAY_MS;
  const timers = options.timers ?? DEFAULT_TIMERS;
  const onChange = options.onChange;

  let enabled = false;
  let open = false;
  let pointerInside = false;
  let disposed = false;
  const locks = new Set<SidebarPeekLockReason>();
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

  let snapshot: SidebarPeekSnapshot = {
    open: false,
    locked: false,
    locks: new Set<SidebarPeekLockReason>(),
  };

  const emit = (): void => {
    const nextLocked = locks.size > 0;
    const sameLocks =
      snapshot.locks.size === locks.size &&
      Array.from(locks).every((reason) => snapshot.locks.has(reason));
    if (snapshot.open === open && snapshot.locked === nextLocked && sameLocks) {
      return;
    }
    snapshot = {
      open,
      locked: nextLocked,
      locks: new Set(locks),
    };
    onChange?.(snapshot);
  };

  const cancelOpenTimer = (): void => {
    if (openTimer === undefined) return;
    timers.clearTimeout(openTimer);
    openTimer = undefined;
  };

  const cancelCloseTimer = (): void => {
    if (closeTimer === undefined) return;
    timers.clearTimeout(closeTimer);
    closeTimer = undefined;
  };

  const scheduleClose = (): void => {
    if (disposed || !open || pointerInside || locks.size > 0) return;
    if (closeTimer !== undefined) return;
    closeTimer = timers.setTimeout(() => {
      closeTimer = undefined;
      if (disposed || !open || pointerInside || locks.size > 0) return;
      open = false;
      emit();
    }, closeDelayMs);
  };

  const closeImmediate = (): void => {
    cancelOpenTimer();
    cancelCloseTimer();
    pointerInside = false;
    if (!open) return;
    open = false;
    emit();
  };

  return {
    getSnapshot: () => snapshot,

    setEnabled: (nextEnabled) => {
      if (disposed || enabled === nextEnabled) return;
      enabled = nextEnabled;
      if (!enabled) {
        cancelOpenTimer();
        cancelCloseTimer();
        pointerInside = false;
        locks.clear();
        open = false;
        emit();
      }
    },

    pointerEnterTrigger: () => {
      if (disposed || !enabled) return;
      pointerInside = true;
      cancelCloseTimer();
      if (open || openTimer !== undefined) return;
      openTimer = timers.setTimeout(() => {
        openTimer = undefined;
        if (disposed || !enabled || !pointerInside || open) return;
        open = true;
        emit();
      }, openDelayMs);
    },

    pointerEnterSurface: () => {
      if (disposed || !enabled) return;
      pointerInside = true;
      cancelCloseTimer();
    },

    pointerLeave: () => {
      if (disposed) return;
      pointerInside = false;
      cancelOpenTimer();
      if (!open) return;
      if (locks.size > 0) {
        cancelCloseTimer();
        return;
      }
      scheduleClose();
    },

    setLock: (reason, active, lockOptions) => {
      if (disposed) return;
      if (lockOptions?.pointerInside !== undefined) {
        pointerInside = lockOptions.pointerInside;
      }
      if (active) {
        locks.add(reason);
        cancelCloseTimer();
        emit();
        return;
      }
      if (!locks.delete(reason)) return;
      emit();
      if (locks.size === 0 && open && !pointerInside) {
        scheduleClose();
      }
    },

    closeImmediate,

    handleEscape: () => {
      if (disposed || !open) return false;
      closeImmediate();
      return true;
    },

    dispose: () => {
      if (disposed) return;
      disposed = true;
      cancelOpenTimer();
      cancelCloseTimer();
      locks.clear();
    },
  };
}
