/** Live split-pane session retention, unmount-safe retirement, and mainView synchronization. */
import type { ISessions, SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { createSnapshotStore, type ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import {
  closePane,
  createInitialSplitState,
  equalizePaneWeights,
  focusPane,
  openInSplit,
  pruneInvalidPanes,
  replacePaneSession,
  resizeAdjacentPanes,
  selectVisiblePanes,
  syncMainSession,
  type SplitDropIntent,
  type SplitPaneId,
  type SplitPaneState,
} from "./state.ts";
import type { SplitWorkspaceSummary } from "../service.ts";

declare module "@deepseek-ai/dsh-api-session-controller/client" {
  interface SessionReferenceSourceMap {
    splitPane: unknown;
  }
}

/** One rendered split pane with its retained framework SessionReference when split. */
export interface SplitPaneView {
  readonly id: SplitPaneId;
  readonly sessionId: SessionId | undefined;
  readonly weight: number;
  readonly focused: boolean;
  /** Explicit SessionProvider target when >= 2 panes are open; undefined in single-pane mode. */
  readonly reference: SessionReference | undefined;
}

/** Observable snapshot consumed by `ConversationPanel`. */
export interface SplitPaneWorkspaceSnapshot {
  readonly panes: readonly SplitPaneView[];
  readonly focusedPaneId: SplitPaneId;
}

/** Safe reference wrapper: defers `reference.release()` until React unmounts `<SessionProvider>`. */
class RetainedSplitSession {
  readonly reference: SessionReference;
  private mounts = 0;
  private retired = false;
  private disposed = false;

  constructor(
    readonly sessionId: SessionId,
    sessions: ISessions,
    private readonly onDispose: (entry: RetainedSplitSession) => void,
  ) {
    this.reference = sessions.retain(sessionId, { source: "splitPane" });
    void this.reference.ready.catch((error: unknown) => {
      console.error("Split pane Session opening failed:", error);
    });
  }

  mount(): () => void {
    this.mounts += 1;
    return () => {
      this.mounts -= 1;
      if (this.retired && this.mounts === 0) this.dispose();
    };
  }

  retire(): void {
    this.retired = true;
    if (this.mounts === 0) this.dispose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.retired = true;
    this.onDispose(this);
    this.reference.release();
  }
}

export interface SplitPaneControllerDeps {
  readonly sessions: ISessions;
  readonly openMainSession: (sessionId: SessionId) => void;
  readonly isArchived?: (sessionId: SessionId) => boolean;
}

function equalVisibleWorkspace(left: SplitWorkspaceSummary, right: SplitWorkspaceSummary): boolean {
  return (
    left.focusedPaneId === right.focusedPaneId &&
    left.panes.length === right.panes.length &&
    left.panes.every((pane, index) => {
      const other = right.panes[index];
      return (
        other !== undefined &&
        pane.id === other.id &&
        pane.sessionId === other.sessionId &&
        pane.focused === other.focused
      );
    })
  );
}

/** Owns split-pane state, per-pane SessionReferences, and bidirectional mainView sync. */
export class SplitPaneController {
  private state: SplitPaneState;
  private readonly retainedBySession = new Map<SessionId, RetainedSplitSession>();
  private readonly retainedByReference = new Map<SessionReference, RetainedSplitSession>();
  private readonly snapshotStore: ReturnType<
    typeof createSnapshotStore<SplitPaneWorkspaceSnapshot>
  >;
  private readonly visibleWorkspaceStore: ReturnType<
    typeof createSnapshotStore<SplitWorkspaceSummary>
  >;
  private readonly maxPanesStore = createSnapshotStore<number>(1);
  private lastMainSessionId: SessionId | undefined;
  private maxPanes = 1;
  private committing = false;
  private closed = false;

  constructor(private readonly deps: SplitPaneControllerDeps) {
    const initialMain = this.readMainSessionId();
    this.lastMainSessionId = initialMain;
    this.state = createInitialSplitState(initialMain);
    this.snapshotStore = createSnapshotStore<SplitPaneWorkspaceSnapshot>(this.buildSnapshot());
    this.visibleWorkspaceStore = createSnapshotStore<SplitWorkspaceSummary>(
      this.buildVisibleWorkspaceSnapshot(),
    );
  }

  /** Observable split workspace snapshot for React subscribers. */
  get snapshot(): ObservableSnapshot<SplitPaneWorkspaceSnapshot> {
    return this.snapshotStore;
  }

  /** Observable viewport-capped visible split panes for cross-plugin consumers. */
  get visibleWorkspaceSnapshot(): ObservableSnapshot<SplitWorkspaceSummary> {
    return this.visibleWorkspaceStore;
  }

  /** Observable container-derived maximum pane count for split entry points. */
  get maxPanesSnapshot(): ObservableSnapshot<number> {
    return this.maxPanesStore;
  }

  /** Current container-derived maximum pane count (updated by `ConversationPanel`). */
  setMaxPanes(maxPanes: number): void {
    const next = Math.max(1, Math.floor(maxPanes));
    if (next === this.maxPanes) return;
    this.maxPanes = next;
    this.maxPanesStore.set(next);
    this.publishVisibleWorkspace();
  }

  /** Current maximum pane count derived from the last measured workspace width. */
  getMaxPanes(): number {
    return this.maxPanes;
  }

  /** Reconcile against `sessions.list` changes (external navigation, archive, removal). */
  reconcileSessions(): void {
    if (this.closed || this.committing) return;
    const list = this.deps.sessions.list.getSnapshot();
    const isArchived = this.deps.isArchived;

    const previousState = this.state;
    const previousFocusedId = previousState.panes.find(
      (pane) => pane.id === previousState.focusedPaneId,
    )?.sessionId;

    const isSessionValid = (id: SessionId): boolean => {
      if (isArchived?.(id) === true) return false;
      const summary = list.byId[id];
      if (summary === undefined) return false;
      const binding = this.deps.sessions.binding(id);
      return binding?.session.getSnapshot().removed !== true;
    };

    let next = previousState;
    if (list.phase === "ready" && next.panes.length > 1) {
      next = pruneInvalidPanes(next, isSessionValid);
    }

    const prunedFocused =
      next !== previousState &&
      previousFocusedId !== undefined &&
      !isSessionValid(previousFocusedId);
    const nextFocusedId = next.panes.find((pane) => pane.id === next.focusedPaneId)?.sessionId;

    if (prunedFocused && nextFocusedId !== undefined) {
      // The focused split pane was archived or deleted; keep the promoted surviving pane
      // intact and align mainView to it instead of overwriting it with stale/cleared mainId.
      this.lastMainSessionId = nextFocusedId;
      this.commit(next, { syncMain: true });
      return;
    }

    const mainId = this.readMainSessionId();
    if (mainId !== undefined && isArchived?.(mainId) === true) {
      this.commit(next, { syncMain: false });
      return;
    }

    if (mainId !== this.lastMainSessionId) {
      this.lastMainSessionId = mainId;
      next = syncMainSession(next, mainId);
    } else if (next.panes.length === 1 && next.panes[0]?.sessionId !== mainId) {
      next = syncMainSession(next, mainId);
    }

    this.commit(next, { syncMain: false });
  }

  /** Focus a pane and align `mainView` (sidebar highlight, rightbar, shortcuts) with its session. */
  focusPane(paneId: SplitPaneId): void {
    if (this.closed) return;
    const next = focusPane(this.state, paneId);
    this.commit(next, { syncMain: true });
  }

  /** Focus the pane currently hosting `sessionId`, when present. */
  focusSession(sessionId: SessionId): void {
    if (this.closed) return;
    const target = this.state.panes.find((pane) => pane.sessionId === sessionId);
    if (target === undefined) return;
    this.focusPane(target.id);
  }

  /** Whether `sessionId` currently occupies a pane in an active multi-pane split layout. */
  hasSplitSession(sessionId: SessionId): boolean {
    return (
      !this.closed &&
      this.state.panes.length > 1 &&
      this.state.panes.some((pane) => pane.sessionId === sessionId)
    );
  }

  /** Replace a bound draft session id in any open split pane without losing pane layout. */
  replaceSession(sourceId: SessionId, targetId: SessionId): boolean {
    if (this.closed || sourceId === targetId || this.state.panes.length <= 1) return false;
    const next = replacePaneSession(this.state, sourceId, targetId);
    if (next === this.state) return false;
    if (this.lastMainSessionId === sourceId) this.lastMainSessionId = targetId;
    this.commit(next, { syncMain: false });
    return true;
  }

  /** Open a session via drag-to-split or explicit split intent. */
  openInSplit(params: {
    readonly sessionId: SessionId;
    readonly targetPaneId: SplitPaneId;
    readonly intent: SplitDropIntent;
    readonly maxPanes?: number;
  }): void {
    if (this.closed) return;
    if (this.deps.isArchived?.(params.sessionId) === true) return;
    const effectiveMax = params.maxPanes ?? this.maxPanes;
    const next = openInSplit(this.state, {
      sessionId: params.sessionId,
      targetPaneId: params.targetPaneId,
      intent: params.intent,
      maxPanes: effectiveMax,
    });
    this.commit(next, { syncMain: true });
  }

  /** Convenience entry (e.g., sidebar context menu) to open a session side-by-side. */
  openSessionSideBySide(
    sessionId: SessionId,
    intent: "split-left" | "split-right" = "split-right",
  ): void {
    if (this.closed || this.maxPanes < 2) return;
    if (this.deps.isArchived?.(sessionId) === true) return;
    const targetPaneId = this.state.focusedPaneId;
    this.openInSplit({
      sessionId,
      targetPaneId,
      intent,
      maxPanes: this.maxPanes,
    });
  }

  /** Close a split pane and promote its neighbor to focus/mainView. */
  closePane(paneId: SplitPaneId): void {
    if (this.closed) return;
    const next = closePane(this.state, paneId);
    this.commit(next, { syncMain: true });
  }

  /** Resize two adjacent panes smoothly during divider drag. */
  resizeAdjacent(
    leftIndex: number,
    deltaPx: number,
    containerWidth: number,
    visiblePaneIds?: readonly SplitPaneId[],
  ): void {
    if (this.closed) return;
    const next = resizeAdjacentPanes(
      this.state,
      leftIndex,
      deltaPx,
      containerWidth,
      undefined,
      visiblePaneIds,
    );
    if (next === this.state) return;
    this.state = next;
    this.publish();
  }

  /** Reset all split panes to equal widths. */
  equalizeWeights(): void {
    if (this.closed) return;
    const next = equalizePaneWeights(this.state);
    if (next === this.state) return;
    this.state = next;
    this.publish();
  }

  /** Track committed React mounts so retired references only release after unmount. */
  mountReference = (reference: SessionReference): (() => void) => {
    const entry = this.retainedByReference.get(reference);
    if (entry === undefined) return () => {};
    return entry.mount();
  };

  /** Guard React renders against reading a reference already disposed during rapid transitions. */
  isReferenceAlive = (reference: SessionReference): boolean => {
    return this.retainedByReference.has(reference);
  };

  /** Release all retained split references on plugin teardown. */
  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.retainedBySession.clear();
    for (const entry of [...this.retainedByReference.values()]) {
      entry.dispose();
    }
    this.retainedByReference.clear();
  }

  private readMainSessionId(): SessionId | undefined {
    const list = this.deps.sessions.list.getSnapshot();
    const currentFocused = this.state?.panes.find(
      (pane) => pane.id === this.state.focusedPaneId,
    )?.sessionId;
    if (currentFocused !== undefined && (list.byId[currentFocused]?.retainedBy.mainView ?? 0) > 0) {
      return currentFocused;
    }
    return Object.values(list.byId).find((row) => (row.retainedBy.mainView ?? 0) > 0)?.id;
  }

  private commit(next: SplitPaneState, options: { readonly syncMain: boolean }): void {
    if (this.committing) return;
    this.committing = true;
    try {
      const changed = next !== this.state;
      const previousFocusedSession = this.state.panes.find(
        (pane) => pane.id === this.state.focusedPaneId,
      )?.sessionId;

      // Retain all needed pane sessions BEFORE mutating `this.state` so a synchronous
      // retain failure rolls back cleanly without diverging controller state and snapshot.
      const needed = new Set<SessionId>();
      if (next.panes.length > 1) {
        for (const pane of next.panes) {
          if (pane.sessionId !== undefined) needed.add(pane.sessionId);
        }
      }
      const newlyRetained: RetainedSplitSession[] = [];
      try {
        for (const sessionId of needed) {
          if (!this.retainedBySession.has(sessionId)) {
            const entry = new RetainedSplitSession(sessionId, this.deps.sessions, (disposed) => {
              this.retainedByReference.delete(disposed.reference);
              if (this.retainedBySession.get(disposed.sessionId) === disposed) {
                this.retainedBySession.delete(disposed.sessionId);
              }
            });
            newlyRetained.push(entry);
            this.retainedBySession.set(sessionId, entry);
            this.retainedByReference.set(entry.reference, entry);
          }
        }
      } catch (error) {
        for (const entry of newlyRetained) {
          entry.dispose();
        }
        throw error;
      }

      this.state = next;

      const toRetire: RetainedSplitSession[] = [];
      for (const [sessionId, entry] of this.retainedBySession) {
        if (!needed.has(sessionId)) {
          this.retainedBySession.delete(sessionId);
          toRetire.push(entry);
        }
      }

      if (changed || toRetire.length > 0) {
        this.publish();
      }

      // Withdraw references from rendered snapshot FIRST, then retire so active mounts stay valid.
      for (const entry of toRetire) {
        entry.retire();
      }

      const focusedSession = this.state.panes.find(
        (pane) => pane.id === this.state.focusedPaneId,
      )?.sessionId;
      if (
        options.syncMain &&
        focusedSession !== undefined &&
        focusedSession !== this.readMainSessionId() &&
        (focusedSession !== previousFocusedSession || this.readMainSessionId() !== focusedSession)
      ) {
        this.lastMainSessionId = focusedSession;
        this.deps.openMainSession(focusedSession);
      }
    } finally {
      this.committing = false;
    }
  }

  private buildSnapshot(): SplitPaneWorkspaceSnapshot {
    const isSplit = this.state.panes.length > 1;
    return {
      focusedPaneId: this.state.focusedPaneId,
      panes: this.state.panes.map((pane) => ({
        id: pane.id,
        sessionId: pane.sessionId,
        weight: pane.weight,
        focused: pane.id === this.state.focusedPaneId,
        reference:
          isSplit && pane.sessionId !== undefined
            ? this.retainedBySession.get(pane.sessionId)?.reference
            : undefined,
      })),
    };
  }

  private buildVisibleWorkspaceSnapshot(): SplitWorkspaceSummary {
    const visible = selectVisiblePanes(this.state.panes, this.state.focusedPaneId, this.maxPanes);
    return {
      focusedPaneId: this.state.focusedPaneId,
      panes: visible.map((pane) => ({
        id: pane.id,
        sessionId: pane.sessionId,
        focused: pane.id === this.state.focusedPaneId,
      })),
    };
  }

  private publishVisibleWorkspace(): void {
    const next = this.buildVisibleWorkspaceSnapshot();
    if (!equalVisibleWorkspace(this.visibleWorkspaceStore.getSnapshot(), next)) {
      this.visibleWorkspaceStore.set(next);
    }
  }

  private publish(): void {
    this.snapshotStore.set(this.buildSnapshot());
    this.publishVisibleWorkspace();
  }
}
