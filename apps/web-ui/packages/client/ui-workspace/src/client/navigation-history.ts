/**
 * Global Back/Forward history over the main view: the current Session, a
 * global main panel, or a panel's registered sub view. Pure state; the
 * controller in navigation-history-controller.ts observes committed
 * navigation and applies traversals.
 */
import type { SessionTarget } from "@deepseek-ai/dsh-api-session-controller/client";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";

/** Most entries kept; the oldest are dropped first. */
export const NAVIGATION_HISTORY_LIMIT = 50;

/** One place the main view can show. */
export type NavigationLocation =
  /** No Session selected (the New Session view). */
  | { readonly kind: "home" }
  | { readonly kind: "session"; readonly target: SessionTarget }
  | {
      readonly kind: "panel";
      readonly panelId: MainPanelId;
      /** Registered sub view key, or null for the panel's landing view. */
      readonly subView: string | null;
    };

/** How an observed navigation enters the history. */
export type NavigationRecordMode = "push" | "replace";

/** Whether the Back and Forward controls have a target. */
export interface NavigationHistoryState {
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}

/** @returns a key that is equal for locations showing the same view. */
export function navigationLocationKey(location: NavigationLocation): string {
  switch (location.kind) {
    case "home":
      return "home";
    case "session": {
      const { target } = location;
      return typeof target === "string"
        ? `session:${target}`
        : `subagent:${target.parentSessionId}:${target.childSessionId}`;
    }
    case "panel":
      return location.subView === null
        ? `panel:${location.panelId}`
        : `panel:${location.panelId}:${location.subView}`;
  }
}

/**
 * Entry list with a cursor at the shown location and an optional pending
 * traversal target. A traversal moves the cursor only when the target is
 * observed, so asynchronous Session opens cannot be mistaken for new
 * navigation, and an interrupted traversal leaves the shown entry current.
 */
export class NavigationHistory {
  private entries: NavigationLocation[];
  private cursor = 0;
  private pending: number | undefined;
  /** Maps entries collapsed into an adjacent duplicate to their surviving entry. */
  private readonly mergedInto = new WeakMap<NavigationLocation, NavigationLocation>();

  constructor(
    initial: NavigationLocation,
    private readonly limit = NAVIGATION_HISTORY_LIMIT,
  ) {
    this.entries = [initial];
  }

  /** Back/Forward availability, counted from a pending traversal target. */
  get state(): NavigationHistoryState {
    const base = this.pending ?? this.cursor;
    return { canGoBack: base > 0, canGoForward: base < this.entries.length - 1 };
  }

  /** Location currently shown. */
  get current(): NavigationLocation {
    return this.entries[this.cursor] as NavigationLocation;
  }

  /** Target of an unfinished traversal. */
  get pendingTarget(): NavigationLocation | undefined {
    return this.pending === undefined ? undefined : this.entries[this.pending];
  }

  /** Entries oldest first, for inspection. */
  get list(): readonly NavigationLocation[] {
    return this.entries;
  }

  /** Index of the shown entry. */
  get index(): number {
    return this.cursor;
  }

  /**
   * Record a committed main-view location.
   * Reaching the pending target completes the traversal. `push` is new
   * navigation: it ends the traversal and drops Forward entries. `replace`
   * rewrites the shown entry and keeps an unfinished traversal, since the
   * owner of the shown view, not the user, changed it.
   */
  commit(location: NavigationLocation, mode: NavigationRecordMode): void {
    const key = navigationLocationKey(location);
    if (this.pending !== undefined) {
      if (key === navigationLocationKey(this.entries[this.pending] as NavigationLocation)) {
        this.cursor = this.pending;
        this.pending = undefined;
        return;
      }
    }
    if (key === navigationLocationKey(this.current)) return;
    if (mode === "replace") {
      this.mergedInto.delete(location);
      this.entries[this.cursor] = location;
      this.rebuild(() => true);
      return;
    }
    this.pending = undefined;
    this.mergedInto.delete(location);
    this.entries.splice(this.cursor + 1);
    this.entries.push(location);
    if (this.entries.length > this.limit) {
      this.entries.splice(0, this.entries.length - this.limit);
    }
    this.cursor = this.entries.length - 1;
  }

  /**
   * Start a traversal one valid entry away from the pending target (or the
   * shown entry). Invalid entries passed over are removed.
   * @returns the location to show, or undefined when there is nothing to do.
   */
  traverse(
    direction: -1 | 1,
    isValid: (location: NavigationLocation) => boolean,
  ): NavigationLocation | undefined {
    const hadPending = this.pending !== undefined;
    // Each pass removes at least one entry or ends, so this terminates.
    for (;;) {
      const dropped = new Set<number>();
      let target: NavigationLocation | undefined;
      for (
        let index = (this.pending ?? this.cursor) + direction;
        index >= 0 && index < this.entries.length;
        index += direction
      ) {
        const entry = this.entries[index] as NavigationLocation;
        if (index === this.cursor || isValid(entry)) {
          target = entry;
          break;
        }
        dropped.add(index);
      }
      const resolve = this.rebuild((_, index) => !dropped.has(index));
      if (target === undefined) return undefined;
      const index = this.entries.indexOf(resolve(target));
      if (index !== this.cursor) {
        this.pending = index;
        return this.entries[index];
      }
      this.pending = undefined;
      // Returning to the shown entry still has to cancel the unfinished traversal.
      if (hadPending) return this.current;
      // Removing invalid entries merged the target into the shown entry; keep going.
      if (dropped.size === 0) return undefined;
    }
  }

  /**
   * Abandon an unfinished traversal; the shown entry stays current.
   * @returns the abandoned target, if any.
   */
  cancelPending(): NavigationLocation | undefined {
    const target = this.pendingTarget;
    this.pending = undefined;
    return target;
  }

  /**
   * Restart a traversal toward an entry still in the history, such as one whose
   * Session failed to open.
   * @returns false when the entry is gone or is the shown entry.
   */
  resume(target: NavigationLocation): boolean {
    const index = this.entries.indexOf(this.resolve(target));
    if (index < 0 || index === this.cursor) return false;
    this.pending = index;
    return true;
  }

  /**
   * Remove the target of an unfinished traversal that turned out not to be showable.
   * When `direction` is given, keep the scan anchored on the entry just before the
   * removed target so the next traversal in that direction continues past it.
   */
  discardPending(direction?: -1 | 1): void {
    const pending = this.pending;
    if (pending === undefined) return;
    const anchor = direction === undefined ? undefined : this.entries[pending - direction];
    this.rebuild((_, index) => index !== pending);
    if (anchor === undefined) return;
    const index = this.entries.indexOf(this.resolve(anchor));
    this.pending = index < 0 || index === this.cursor ? undefined : index;
  }

  /**
   * Remove entries that can no longer be shown. The shown entry stays: the
   * view owner falls back from it, and that fallback replaces it.
   * @returns whether the history changed.
   */
  prune(isValid: (location: NavigationLocation) => boolean): boolean {
    const before = this.entries.length;
    const pending = this.pending;
    this.rebuild((entry, index) => index === this.cursor || isValid(entry));
    return this.entries.length !== before || this.pending !== pending;
  }

  private resolve(entry: NavigationLocation): NavigationLocation {
    let resolved = entry;
    const seen = new Set<NavigationLocation>();
    while (!seen.has(resolved)) {
      seen.add(resolved);
      const next = this.mergedInto.get(resolved);
      if (next === undefined) break;
      resolved = next;
    }
    return resolved;
  }

  /**
   * Keep the selected entries and merge adjacent duplicates, keeping the
   * cursor and pending target on the surviving entry.
   * @returns a mapping from an old entry to the entry that now stands for it.
   */
  private rebuild(
    keep: (entry: NavigationLocation, index: number) => boolean,
  ): (entry: NavigationLocation) => NavigationLocation {
    const current = this.current;
    const pending = this.pendingTarget;
    const next: NavigationLocation[] = [];
    for (const [index, entry] of this.entries.entries()) {
      if (!keep(entry, index)) continue;
      const last = next.at(-1);
      if (last !== undefined && navigationLocationKey(last) === navigationLocationKey(entry)) {
        if (entry !== last) this.mergedInto.set(entry, last);
        continue;
      }
      next.push(entry);
    }
    this.entries = next;
    this.cursor = next.indexOf(this.resolve(current));
    const pendingIndex = pending === undefined ? -1 : next.indexOf(this.resolve(pending));
    this.pending = pendingIndex < 0 || pendingIndex === this.cursor ? undefined : pendingIndex;
    return (entry) => this.resolve(entry);
  }
}
