/** Selection and retention policy for independently owned Sidebar Session views. */
import type { ISessions, SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { SidebarSessionView } from "./session-view.ts";

/** The reference is exclusively a framework SessionProvider target, not a business-component service. */
export interface SidebarSessionViewSnapshot {
  readonly sessionId: SessionId;
  readonly reference: SessionReference;
  readonly selected: boolean;
  /** Stable for this View's lifetime, independently of Session injection bindings. */
  readonly retainTab: SidebarSessionView["retainTab"];
}

/** Maximum number of inactive retained Sidebar Session views kept warm in LRU order. */
export const MAX_INACTIVE_RETAINED_SIDEBAR_VIEWS = 2;

/** Time-to-live (ms) for an inactive retained Sidebar Session view after switching away. */
export const INACTIVE_RETAINED_SIDEBAR_VIEW_TTL_MS = 60_000;

export interface SidebarSessionViewsOptions {
  readonly maxInactiveRetained?: number;
  readonly inactiveTtlMs?: number;
}

/** Selects and retires views; the Sidebar plugin's injected dependencies own global teardown. */
export class SidebarSessionViews {
  /** Selected and retained View targets observed by the root renderer. */
  readonly source = createSnapshotStore<readonly SidebarSessionViewSnapshot[]>([]);
  private readonly views = new Map<SessionId, SidebarSessionView>();
  private readonly viewsByReference = new Map<SessionReference, SidebarSessionView>();
  /** Inactive retained views in LRU order (oldest first), with optional TTL timers. */
  private readonly inactiveRetained = new Map<
    SessionId,
    ReturnType<typeof setTimeout> | undefined
  >();
  private readonly maxInactiveRetained: number;
  private readonly inactiveTtlMs: number;
  private selected: SessionId | undefined;
  private closed = false;

  constructor(
    private readonly sessions: ISessions,
    options: SidebarSessionViewsOptions = {},
  ) {
    this.maxInactiveRetained = Math.max(
      0,
      options.maxInactiveRetained ?? MAX_INACTIVE_RETAINED_SIDEBAR_VIEWS,
    );
    this.inactiveTtlMs = Math.max(
      0,
      options.inactiveTtlMs ?? INACTIVE_RETAINED_SIDEBAR_VIEW_TTL_MS,
    );
  }

  /**
   * Change the foreground Session while preserving a bounded LRU of retained background Views.
   * @param sessionId - main selection, or absence.
   */
  select(sessionId: SessionId | undefined): void {
    if (this.closed || this.selected === sessionId) return;
    if (sessionId !== undefined && !this.views.has(sessionId)) {
      const view = new SidebarSessionView(
        sessionId,
        this.sessions,
        (disposed) => {
          this.viewsByReference.delete(disposed.reference);
        },
        (changed) => {
          this.reconcileRetention(changed);
        },
      );
      this.views.set(sessionId, view);
      this.viewsByReference.set(view.reference, view);
    }
    const previous = this.selected;
    this.selected = sessionId;
    if (sessionId !== undefined) {
      this.clearInactiveEntry(sessionId);
    }
    if (previous !== undefined && previous !== sessionId) {
      const previousView = this.views.get(previous);
      if (previousView !== undefined) {
        if (previousView.hasPinnedTabs) {
          this.clearInactiveEntry(previousView.sessionId);
        } else if (previousView.hasRetainedTabs) {
          this.markInactiveRetained(previousView);
        } else {
          this.prune(previousView);
        }
      }
    }
    for (const view of [...this.views.values()]) {
      if (view.sessionId !== this.selected && !view.hasRetainedTabs) {
        this.prune(view);
      }
    }
    this.enforceInactiveLimit();
    this.publish();
  }

  /**
   * Bind a committed root; release retired references after that root unmounts.
   * @param reference - framework target published by this owner.
   * @returns releases this committed mount.
   */
  mount(reference: SessionReference): () => void {
    const view = this.viewsByReference.get(reference);
    if (view === undefined) {
      // A rapid session switch can retire an unmounted view before React commits its layout effect;
      // the newer snapshot is already queued to replace this tree, so treat the stale mount as a no-op.
      return () => {};
    }
    return view.mount();
  }

  /**
   * True while this owner still retains `reference` (not yet disposed).
   * Prevents concurrent renders of stale snapshots from reading a released `reference.binding`.
   */
  isAlive(reference: SessionReference): boolean {
    return this.viewsByReference.has(reference);
  }

  /** Plugin shutdown releases every view, including any awaiting a React unmount. */
  dispose(): void {
    this.closed = true;
    for (const timer of this.inactiveRetained.values()) {
      if (timer !== undefined) clearTimeout(timer);
    }
    this.inactiveRetained.clear();
    this.views.clear();
    this.source.set([]);
    for (const view of this.viewsByReference.values()) view.dispose();
  }

  private clearInactiveEntry(sessionId: SessionId): void {
    const timer = this.inactiveRetained.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    this.inactiveRetained.delete(sessionId);
  }

  private markInactiveRetained(view: SidebarSessionView): void {
    this.clearInactiveEntry(view.sessionId);
    if (this.maxInactiveRetained === 0 || this.inactiveTtlMs === 0) {
      this.evictView(view);
      return;
    }
    const timer = setTimeout(() => {
      if (this.closed || this.selected === view.sessionId) return;
      this.inactiveRetained.delete(view.sessionId);
      if (this.views.get(view.sessionId) === view && !view.hasPinnedTabs) {
        this.evictView(view);
      }
    }, this.inactiveTtlMs);
    (timer as { unref?: () => void }).unref?.();
    this.inactiveRetained.set(view.sessionId, timer);
  }

  private enforceInactiveLimit(): void {
    while (this.inactiveRetained.size > this.maxInactiveRetained) {
      const oldest = this.inactiveRetained.keys().next();
      if (oldest.done) break;
      const sessionId = oldest.value;
      this.clearInactiveEntry(sessionId);
      const view = this.views.get(sessionId);
      if (view !== undefined && sessionId !== this.selected && !view.hasPinnedTabs) {
        this.evictView(view);
      }
    }
  }

  private evictView(view: SidebarSessionView): void {
    if (this.views.get(view.sessionId) !== view) return;
    this.clearInactiveEntry(view.sessionId);
    this.views.delete(view.sessionId);
    // Render targets must be withdrawn before an unmounted view can release its reference.
    this.publish();
    view.retire();
  }

  private reconcileRetention(view: SidebarSessionView): void {
    if (
      this.closed ||
      view.sessionId === this.selected ||
      this.views.get(view.sessionId) !== view
    ) {
      return;
    }
    if (!view.hasRetainedTabs) {
      this.evictView(view);
      return;
    }
    if (view.hasPinnedTabs) {
      this.clearInactiveEntry(view.sessionId);
      return;
    }
    if (!this.inactiveRetained.has(view.sessionId)) {
      this.markInactiveRetained(view);
      this.enforceInactiveLimit();
    }
  }

  private prune(view: SidebarSessionView): void {
    if (
      view.sessionId === this.selected ||
      view.hasRetainedTabs ||
      this.views.get(view.sessionId) !== view
    )
      return;
    this.evictView(view);
  }

  private publish(): void {
    this.source.set(
      [...this.views.values()]
        .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
        .map((view) => ({
          sessionId: view.sessionId,
          reference: view.reference,
          selected: view.sessionId === this.selected,
          retainTab: view.retainTab,
        })),
    );
  }
}
