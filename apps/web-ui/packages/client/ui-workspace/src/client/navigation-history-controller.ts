/**
 * Connects NavigationHistory to the main view. Every committed change to the
 * selected panel, a panel's registered sub view, or the main Session is
 * observed once per task, so the many entry points that navigate need no
 * history calls of their own. Traversals are applied through the same public
 * navigation those entry points use.
 */
import type { SessionTarget } from "@deepseek-ai/dsh-api-session-controller/client";
import { createSnapshotStore, type ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { MainPanelId, PanelInfo } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import type { SubagentAddress } from "@deepseek-ai/dsh-subagent/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  NAVIGATION_HISTORY_LIMIT,
  NavigationHistory,
  navigationLocationKey,
  type NavigationHistoryState,
  type NavigationLocation,
  type NavigationRecordMode,
} from "./navigation-history.ts";

/**
 * A location inside one main panel that Back/Forward should revisit, such as
 * the page selected in the Plugins workspace.
 */
export interface PanelSubView {
  /** Current key, or null for the panel's landing view. */
  getKey(): string | null;
  /** Notify key changes and changes to which keys are valid. */
  subscribe(listener: () => void): () => void;
  /** Show a recorded key; called right after the panel is selected. */
  restore(key: string | null): void;
  /** Whether a recorded key can still be shown; omitted means always. */
  isValid?(key: string): boolean;
  /**
   * True while the owner, not the user, changes the key, such as restoring the
   * page selected before a reload once the page list loads. Those changes
   * replace the current entry.
   */
  isReconciling?(): boolean;
}

/** Main-view facts and actions owned by the Workspace navigation service and the layout. */
export interface NavigationHistoryPort {
  readonly panelInfo: HostObservable<PanelInfo>;
  readonly selection: ObservableSnapshot<{
    readonly sessionId?: SessionId;
    readonly subagentAddress?: SubagentAddress;
  }>;
  /**
   * Session ID resolution; an error ends a traversal waiting for that Session,
   * and retrying that error resumes it.
   */
  readonly opening: ObservableSnapshot<{ readonly state: string; readonly sessionId?: SessionId }>;
  /** New Session creation; the empty view it shows first is not an entry of its own. */
  readonly creating: ObservableSnapshot<{ readonly state: string }>;
  /** True while startup restoration or the layout, not the user, changes the view. */
  isReconciling(): boolean;
  hasMainPanel(panelId: MainPanelId): boolean;
  /** False once a Session is archived or removed. */
  isSessionAvailable(sessionId: SessionId): boolean;
  selectPanel(panelId: MainPanelId | null): void;
  /**
   * Open a Session.
   * @param cancelSignal - aborts when pruning drops this traversal's pending target.
   * @returns the open's navigation signal; it aborts when a later navigation supersedes the open.
   */
  openSession(target: SessionTarget, cancelSignal?: AbortSignal): AbortSignal | void;
  /** Show the New Session view without a selected Session. */
  showHome(): void;
}

/** Back/Forward state and actions for the main view. */
export class NavigationHistoryController {
  readonly state = createSnapshotStore<NavigationHistoryState>({
    canGoBack: false,
    canGoForward: false,
  });
  private history: NavigationHistory | undefined;
  private readonly subViews = new Map<MainPanelId, PanelSubView>();
  private readonly subViewStops = new Map<MainPanelId, () => void>();
  private replaceDepth = 0;
  private batch: NavigationRecordMode | undefined;
  private scheduled = false;
  /** Identifies the latest applied traversal step, so a stale open's abort cannot end a newer one. */
  private traversal = 0;
  /** Aborts the open started by the active traversal when pruning drops its pending target. */
  private pendingOpenAbort: AbortController | undefined;
  /**
   * The empty view left by a New Session that was superseded before it finished.
   * Like the view shown while creating, it is not a location until real navigation replaces it.
   */
  private creationLeftover = false;
  /** Target of a traversal whose Session failed to open, while that error is shown. */
  private failedTarget: NavigationLocation | undefined;

  constructor(private readonly port: NavigationHistoryPort) {}

  /**
   * Seed the history with the shown location and observe navigation.
   * @returns a disposer that stops observing.
   */
  start(): () => void {
    this.history = new NavigationHistory(this.observe());
    const onChange = (): void => {
      this.noteChange();
    };
    const stops = [
      this.port.panelInfo.subscribe(onChange),
      this.port.selection.subscribe(onChange),
      this.port.creating.subscribe(() => {
        const { state } = this.port.creating.getSnapshot();
        // Failure keeps the empty view as a real location; success or cancellation leaves it transient.
        if (state === "creating") this.creationLeftover = true;
        else if (state === "error") this.creationLeftover = false;
        onChange();
      }),
      this.port.opening.subscribe(() => {
        if (this.port.opening.getSnapshot().state !== "error") {
          this.failedTarget = undefined;
          return;
        }
        this.failedTarget = this.history?.cancelPending();
        this.publish();
      }),
    ];
    this.publish();
    return () => {
      for (const stop of stops) stop();
      this.history = undefined;
      this.failedTarget = undefined;
      this.pendingOpenAbort = undefined;
      this.scheduled = false;
      this.batch = undefined;
    };
  }

  /** Show the previous valid location. */
  goBack(): void {
    this.go(-1);
  }

  /** Show the next valid location. */
  goForward(): void {
    this.go(1);
  }

  /**
   * Retry the open that failed during a traversal as that traversal, so
   * landing on it moves the cursor instead of dropping Forward entries.
   * @returns false when the shown error does not belong to a traversal that can resume.
   */
  retryFailedTraversal(): boolean {
    const history = this.history;
    const target = this.failedTarget;
    const opening = this.port.opening.getSnapshot();
    if (
      history === undefined ||
      target?.kind !== "session" ||
      opening.state !== "error" ||
      target.target !== opening.sessionId ||
      !history.resume(target)
    )
      return false;
    this.failedTarget = undefined;
    this.publish();
    this.openTraversal(history, target);
    return true;
  }

  /** Whether an entry shows this Session as a subagent conversation, which outlives its live Agent. */
  holdsSubagent(sessionId: SessionId): boolean {
    return (
      this.history?.list.some(
        (location) =>
          location.kind === "session" &&
          typeof location.target !== "string" &&
          location.target.childSessionId === sessionId,
      ) === true
    );
  }

  /**
   * Run a navigation that stands in for the shown entry instead of adding one,
   * such as continuing a Thread in its successor.
   */
  replacing<T>(run: () => T): T {
    this.replaceDepth += 1;
    try {
      return run();
    } finally {
      this.replaceDepth -= 1;
    }
  }

  /**
   * Record a panel's sub view as part of its history entries.
   * @returns a disposer; entries for keys that are no longer valid are then dropped.
   */
  registerSubView(panelId: MainPanelId, view: PanelSubView): () => void {
    this.subViewStops.get(panelId)?.();
    this.subViews.set(panelId, view);
    const stop = view.subscribe(() => {
      this.prune();
      if (this.port.panelInfo.getSnapshot().activePanelId === panelId)
        this.noteChange(view.isReconciling?.() === true);
    });
    this.subViewStops.set(panelId, stop);
    return () => {
      if (this.subViews.get(panelId) !== view) return;
      stop();
      this.subViews.delete(panelId);
      this.subViewStops.delete(panelId);
      // Keys of an unregistered sub view can no longer be restored.
      this.prune();
    };
  }

  /** Drop entries that can no longer be shown, such as archived Threads or unloaded panels. */
  prune(): void {
    const history = this.history;
    if (history === undefined) return;
    const hadPending = history.pendingTarget !== undefined;
    if (!history.prune((location) => this.isValid(location))) return;
    if (hadPending && history.pendingTarget === undefined) {
      ++this.traversal;
      this.cancelPendingOpen();
    }
    this.publish();
  }

  private go(direction: -1 | 1): void {
    const history = this.history;
    if (history === undefined) return;
    // Commit anything observed but not yet flushed so the step starts from the shown entry.
    this.flush();
    let strayed = false;
    for (let attempt = 0; attempt < NAVIGATION_HISTORY_LIMIT; attempt += 1) {
      const target = history.traverse(direction, (location) => this.isValid(location));
      this.publish();
      if (target === undefined) break;
      if (target.kind === "session") {
        // Skipping a sub view may have changed the view; show the current entry
        // again so a slow or failed open leaves it on screen.
        if (strayed) this.restoreCurrent(history);
        this.failedTarget = undefined;
        this.openTraversal(history, target);
        return;
      }
      ++this.traversal;
      this.cancelPendingOpen();
      // Panel and empty-view targets apply synchronously.
      this.apply(target);
      if (navigationLocationKey(this.observe()) === navigationLocationKey(target)) {
        this.failedTarget = undefined;
        this.flush();
        return;
      }
      // The view could not show the target (a sub view without that key): skip it like an
      // invalid entry, without recording the view it showed instead.
      this.batch = undefined;
      strayed = true;
      history.discardPending(direction);
      this.publish();
    }
    // Nothing further could be shown: return the view to the shown entry.
    if (strayed) {
      history.cancelPending();
      this.restoreCurrent(history);
      this.publish();
    }
  }

  private cancelPendingOpen(): void {
    this.pendingOpenAbort?.abort();
    this.pendingOpenAbort = undefined;
  }

  /**
   * Open a traversal's Session. Sessions may open asynchronously; the
   * traversal stays pending until one appears, and ends if a later navigation
   * cancels the open.
   */
  private openTraversal(
    history: NavigationHistory,
    target: Extract<NavigationLocation, { kind: "session" }>,
  ): void {
    const traversal = ++this.traversal;
    this.cancelPendingOpen();
    const pendingOpenAbort = new AbortController();
    this.pendingOpenAbort = pendingOpenAbort;
    const signal = this.port.openSession(target.target, pendingOpenAbort.signal);
    signal?.addEventListener(
      "abort",
      () => {
        if (traversal !== this.traversal || history.pendingTarget === undefined) return;
        this.pendingOpenAbort = undefined;
        history.cancelPending();
        this.publish();
      },
      { once: true },
    );
    this.flush();
  }

  /** Show the current entry again after skipped targets changed the view, without recording it. */
  private restoreCurrent(history: NavigationHistory): void {
    const current = history.current;
    // Skipping only changes the panel and its sub view; a shown Session or
    // empty view is still selected underneath, so leaving the panel suffices.
    if (current.kind === "panel") this.apply(current);
    else this.port.selectPanel(null);
    this.batch = undefined;
  }

  private apply(location: NavigationLocation): void {
    switch (location.kind) {
      case "home":
        // An explicit empty view is a real location.
        this.creationLeftover = false;
        this.port.showHome();
        return;
      case "session":
        this.port.openSession(location.target);
        return;
      case "panel":
        this.port.selectPanel(location.panelId);
        this.subViews.get(location.panelId)?.restore(location.subView);
        return;
    }
  }

  private noteChange(reconciling = false): void {
    const mode: NavigationRecordMode =
      reconciling || this.replaceDepth > 0 || this.port.isReconciling() ? "replace" : "push";
    this.batch = this.batch === "push" || mode === "push" ? "push" : "replace";
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.flush();
    });
  }

  private flush(): void {
    this.scheduled = false;
    const batch = this.batch;
    this.batch = undefined;
    const history = this.history;
    if (history === undefined || batch === undefined) return;
    const location = this.observe();
    // The empty view shown while a New Session is created becomes an entry
    // only if creation fails; the created draft, or whatever superseded the
    // creation, is the real destination.
    if (location.kind !== "home") this.creationLeftover = false;
    else if (this.creationLeftover) return;
    // Leaving a location that has become unavailable is the owner's fallback, not a step forward.
    const mode = batch === "push" && this.isValid(history.current) ? "push" : "replace";
    history.commit(location, mode);
    this.publish();
  }

  private observe(): NavigationLocation {
    const panelId = this.port.panelInfo.getSnapshot().activePanelId;
    if (panelId !== null) {
      return { kind: "panel", panelId, subView: this.subViews.get(panelId)?.getKey() ?? null };
    }
    const { sessionId, subagentAddress } = this.port.selection.getSnapshot();
    if (subagentAddress !== undefined) return { kind: "session", target: subagentAddress };
    if (sessionId !== undefined) return { kind: "session", target: sessionId };
    return { kind: "home" };
  }

  private isValid(location: NavigationLocation): boolean {
    switch (location.kind) {
      case "home":
        return true;
      case "session": {
        const { target } = location;
        return typeof target === "string"
          ? this.port.isSessionAvailable(target)
          : this.port.isSessionAvailable(target.parentSessionId) &&
              this.port.isSessionAvailable(target.childSessionId);
      }
      case "panel": {
        if (!this.port.hasMainPanel(location.panelId)) return false;
        if (location.subView === null) return true;
        const view = this.subViews.get(location.panelId);
        return view !== undefined && view.isValid?.(location.subView) !== false;
      }
    }
  }

  private publish(): void {
    const next = this.history?.state ?? { canGoBack: false, canGoForward: false };
    const previous = this.state.getSnapshot();
    if (previous.canGoBack !== next.canGoBack || previous.canGoForward !== next.canGoForward) {
      this.state.set(next);
    }
  }
}
