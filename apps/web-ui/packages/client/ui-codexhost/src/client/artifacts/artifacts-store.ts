/** Reactive client store for Artifacts V1: viewer target, summary cache, and live invalidation. */
import type { ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import {
  ArtifactsApiError,
  getArtifact,
  type ArtifactsChangedEventPayload,
} from "./artifacts-api.ts";

export type ArtifactViewerMode = "read" | "compare" | "edit";

export interface OpenArtifactRequest {
  readonly artifactId: string;
  readonly version?: number | undefined;
  readonly anchor?: string | undefined;
  readonly hostId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly mode?: ArtifactViewerMode | undefined;
  readonly compareFromVersion?: number | undefined;
}

export interface ActiveArtifactTarget {
  readonly artifactId: string;
  readonly version?: number | undefined;
  readonly anchor?: string | undefined;
  readonly hostId?: string | undefined;
  readonly mode?: ArtifactViewerMode | undefined;
  readonly compareFromVersion?: number | undefined;
  readonly requestSeq: number;
}

export interface CachedArtifactSummary {
  readonly status: "loading" | "ready" | "not_found" | "error";
  readonly summary?: ArtifactSummary | undefined;
  readonly hostId?: string | undefined;
  readonly error?: string | undefined;
}

export interface ArtifactsStoreSnapshot {
  /** Artifact currently active in the right sidebar or mobile sheet. */
  readonly active: ActiveArtifactTarget | null;
  /** Whether the mobile full-screen BottomSheet viewer is open. */
  readonly mobileSheetOpen: boolean;
  /** Selected artifact inside the global Artifacts library page. */
  readonly librarySelectedId: string | null;
  /** Monotonic revision bumped on server `artifacts-changed` events or reconnects. */
  readonly revision: number;
  /** Monotonic revision bumped only on reconnects or wildcard invalidations (no artifactId). */
  readonly reconnectRevision: number;
  /** Per-artifact invalidation revision for fine-grained viewer refreshes. */
  readonly artifactRevisions: Readonly<Record<string, number>>;
  /** Lightweight summary cache for chat stream cards (live deleted/head state). */
  readonly summaries: Readonly<Record<string, CachedArtifactSummary>>;
}

export type ArtifactOpenPresenter = (request: OpenArtifactRequest, requestSeq: number) => boolean;

export type ArtifactAskTarget = "origin" | "current" | "new";

export interface AskAgentDispatchRequest {
  readonly target: ArtifactAskTarget;
  readonly prompt: string;
  readonly originThreadId?: string | null | undefined;
  readonly hostId?: string | undefined;
  readonly projectPath?: string | null | undefined;
}

export type AskAgentDispatchOutcome =
  "sent_current" | "sent_origin" | "started_new" | "inserted_draft" | "unavailable";

export type AskAgentDispatchHandler = (
  request: AskAgentDispatchRequest,
) => Promise<AskAgentDispatchOutcome> | AskAgentDispatchOutcome;

export interface AskAgentTargetContext {
  readonly hasOriginThread: boolean;
  readonly hasCurrentThread: boolean;
  readonly inLibrary: boolean;
}

export function resolveAvailableAskTargets(
  context: Pick<AskAgentTargetContext, "hasOriginThread" | "hasCurrentThread">,
): readonly ArtifactAskTarget[] {
  const targets: ArtifactAskTarget[] = [];
  if (context.hasOriginThread) targets.push("origin");
  if (context.hasCurrentThread) targets.push("current");
  targets.push("new");
  return targets;
}

export function resolveDefaultAskTarget(context: AskAgentTargetContext): ArtifactAskTarget {
  if (!context.inLibrary && context.hasCurrentThread) return "current";
  if (context.inLibrary && context.hasOriginThread) return "origin";
  return "new";
}

export const ARTIFACTS_CHANGED_DEDUPE_WINDOW_MS = 120;

export interface ArtifactsStoreOptions {
  readonly now?: (() => number) | undefined;
  readonly changedEventDedupeWindowMs?: number | undefined;
}

interface RecentChangedEventEntry {
  at: number;
  reason: string | undefined;
  pendingPayload?: ArtifactsChangedEventPayload | undefined;
  timer?: ReturnType<typeof setTimeout> | undefined;
}

const INITIAL_SNAPSHOT: ArtifactsStoreSnapshot = {
  active: null,
  mobileSheetOpen: false,
  librarySelectedId: null,
  revision: 0,
  reconnectRevision: 0,
  artifactRevisions: {},
  summaries: {},
};

function cacheKeyOf(artifactId: string, hostId?: string): string {
  const normalized = hostId?.trim();
  return !normalized || normalized === "local" ? artifactId : `${normalized}:${artifactId}`;
}

function changedEventDedupeKey(payload: ArtifactsChangedEventPayload): string {
  const normalizedHost = payload.hostId?.trim();
  const host = !normalizedHost || normalizedHost === "local" ? "local" : normalizedHost;
  return payload.artifactId !== undefined && payload.artifactId.length > 0
    ? `${host}:${payload.artifactId}`
    : `${host}:*`;
}

export class ArtifactsStore {
  private snapshot: ArtifactsStoreSnapshot = INITIAL_SNAPSHOT;
  private listeners = new Set<() => void>();
  private resetListeners = new Set<() => void>();
  private retainedSummaries = new Map<
    string,
    { readonly artifactId: string; readonly hostId?: string; count: number }
  >();
  private staleSummaryKeys = new Set<string>();
  private presenter: ArtifactOpenPresenter | undefined;
  private openLibraryHandler: ((artifactId?: string) => void) | undefined;
  private openSettingsHandler: ((sectionId: string) => void) | undefined;
  private insertComposerTextHandler: ((text: string) => boolean) | undefined;
  private openOriginThreadHandler: ((threadId: string) => boolean) | undefined;
  private askAgentHandler: AskAgentDispatchHandler | undefined;
  private hasCurrentThreadResolver: (() => boolean) | undefined;
  private isLibraryActiveResolver: (() => boolean) | undefined;
  private inFlightSummaries = new Map<string, Promise<void>>();
  private recentChangedEvents = new Map<string, RecentChangedEventEntry>();
  private nextRequestSeq = 1;
  private readonly now: () => number;
  private readonly changedEventDedupeWindowMs: number;

  constructor(options?: ArtifactsStoreOptions) {
    this.now = options?.now ?? (() => Date.now());
    this.changedEventDedupeWindowMs =
      options?.changedEventDedupeWindowMs ?? ARTIFACTS_CHANGED_DEDUPE_WINDOW_MS;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly onReset = (listener: () => void): (() => void) => {
    this.resetListeners.add(listener);
    return () => {
      this.resetListeners.delete(listener);
    };
  };

  readonly getSnapshot = (): ArtifactsStoreSnapshot => this.snapshot;

  private emit(next: ArtifactsStoreSnapshot): void {
    this.snapshot = next;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  setPresenter(presenter: ArtifactOpenPresenter | undefined): () => void {
    this.presenter = presenter;
    return () => {
      if (this.presenter === presenter) this.presenter = undefined;
    };
  }

  setOpenLibraryHandler(handler: ((artifactId?: string) => void) | undefined): () => void {
    this.openLibraryHandler = handler;
    return () => {
      if (this.openLibraryHandler === handler) this.openLibraryHandler = undefined;
    };
  }

  setOpenSettingsHandler(handler: ((sectionId: string) => void) | undefined): () => void {
    this.openSettingsHandler = handler;
    return () => {
      if (this.openSettingsHandler === handler) this.openSettingsHandler = undefined;
    };
  }

  openSettingsSection(sectionId: string): void {
    this.openSettingsHandler?.(sectionId);
  }

  setInsertComposerTextHandler(handler: ((text: string) => boolean) | undefined): () => void {
    this.insertComposerTextHandler = handler;
    return () => {
      if (this.insertComposerTextHandler === handler) this.insertComposerTextHandler = undefined;
    };
  }

  insertTextIntoActiveComposer(text: string): boolean {
    return this.insertComposerTextHandler?.(text) === true;
  }

  setOpenOriginThreadHandler(handler: ((threadId: string) => boolean) | undefined): () => void {
    this.openOriginThreadHandler = handler;
    return () => {
      if (this.openOriginThreadHandler === handler) this.openOriginThreadHandler = undefined;
    };
  }

  openOriginThread(threadId: string): boolean {
    const trimmed = threadId.trim();
    if (trimmed.length === 0) return false;
    return this.openOriginThreadHandler?.(trimmed) === true;
  }

  setAskAgentHandler(handler: AskAgentDispatchHandler | undefined): () => void {
    this.askAgentHandler = handler;
    return () => {
      if (this.askAgentHandler === handler) this.askAgentHandler = undefined;
    };
  }

  async dispatchAskAgent(request: AskAgentDispatchRequest): Promise<AskAgentDispatchOutcome> {
    if (request.prompt.trim().length === 0) return "unavailable";
    const handler = this.askAgentHandler;
    if (handler === undefined) return "unavailable";
    try {
      return await handler(request);
    } catch {
      return "unavailable";
    }
  }

  setHasCurrentThreadResolver(resolver: (() => boolean) | undefined): () => void {
    this.hasCurrentThreadResolver = resolver;
    return () => {
      if (this.hasCurrentThreadResolver === resolver) this.hasCurrentThreadResolver = undefined;
    };
  }

  hasCurrentThread(): boolean {
    try {
      return this.hasCurrentThreadResolver?.() === true;
    } catch {
      return false;
    }
  }

  setIsLibraryActiveResolver(resolver: (() => boolean) | undefined): () => void {
    this.isLibraryActiveResolver = resolver;
    return () => {
      if (this.isLibraryActiveResolver === resolver) this.isLibraryActiveResolver = undefined;
    };
  }

  isLibraryActive(): boolean {
    if (this.isLibraryActiveResolver !== undefined) {
      try {
        return this.isLibraryActiveResolver() === true;
      } catch {
        return false;
      }
    }
    return this.snapshot.librarySelectedId !== null;
  }

  openLibrary(artifactId?: string): void {
    if (artifactId !== undefined) {
      this.emit({ ...this.snapshot, librarySelectedId: artifactId });
    }
    this.openLibraryHandler?.(artifactId);
  }

  selectLibraryArtifact(artifactId: string | null): void {
    if (this.snapshot.librarySelectedId === artifactId) return;
    this.emit({ ...this.snapshot, librarySelectedId: artifactId });
  }

  /**
   * Open an artifact in the right sidebar (desktop) or full-screen BottomSheet (narrow/mobile).
   */
  openArtifact(request: OpenArtifactRequest): void {
    const target: ActiveArtifactTarget = {
      artifactId: request.artifactId,
      ...(request.version !== undefined ? { version: request.version } : {}),
      ...(request.anchor !== undefined ? { anchor: request.anchor } : {}),
      ...(request.hostId !== undefined ? { hostId: request.hostId } : {}),
      ...(request.mode !== undefined ? { mode: request.mode } : {}),
      ...(request.compareFromVersion !== undefined
        ? { compareFromVersion: request.compareFromVersion }
        : {}),
      requestSeq: this.nextRequestSeq++,
    };
    const openedInSidebar = this.presenter?.(request, target.requestSeq) === true;
    this.emit({
      ...this.snapshot,
      active: target,
      mobileSheetOpen: !openedInSidebar,
    });
  }

  closeMobileSheet(): void {
    if (!this.snapshot.mobileSheetOpen) return;
    this.emit({ ...this.snapshot, mobileSheetOpen: false });
  }

  clearActive(artifactId?: string): void {
    if (this.snapshot.active === null) return;
    if (artifactId !== undefined && this.snapshot.active.artifactId !== artifactId) return;
    this.emit({ ...this.snapshot, active: null, mobileSheetOpen: false });
  }

  recordSummary(summary: ArtifactSummary, hostId?: string): void {
    this.recordSummaries([summary], hostId);
  }

  recordSummaries(summaries: readonly ArtifactSummary[], hostId?: string): void {
    if (summaries.length === 0) return;
    let nextSummaries: Record<string, CachedArtifactSummary> | null = null;
    for (const summary of summaries) {
      const key = cacheKeyOf(summary.id, hostId);
      this.staleSummaryKeys.delete(key);
      const existing = (nextSummaries ?? this.snapshot.summaries)[key];
      if (
        existing?.status === "ready" &&
        existing.summary?.headVersion === summary.headVersion &&
        existing.summary.updatedAt === summary.updatedAt &&
        existing.summary.deletedAt === summary.deletedAt &&
        existing.summary.title === summary.title
      ) {
        continue;
      }
      if (nextSummaries === null) {
        nextSummaries = { ...this.snapshot.summaries };
      }
      nextSummaries[key] = {
        status: "ready",
        summary,
        ...(hostId !== undefined ? { hostId } : {}),
      };
    }
    if (nextSummaries === null) return;
    this.emit({
      ...this.snapshot,
      summaries: nextSummaries,
    });
  }

  markPurged(artifactId: string, hostId?: string): void {
    const key = cacheKeyOf(artifactId, hostId);
    this.staleSummaryKeys.delete(key);
    const nextActive =
      this.snapshot.active?.artifactId === artifactId ? null : this.snapshot.active;
    const nextLibrary =
      this.snapshot.librarySelectedId === artifactId ? null : this.snapshot.librarySelectedId;
    this.emit({
      ...this.snapshot,
      active: nextActive,
      mobileSheetOpen: nextActive === null ? false : this.snapshot.mobileSheetOpen,
      librarySelectedId: nextLibrary,
      revision: this.snapshot.revision + 1,
      summaries: {
        ...this.snapshot.summaries,
        [key]: { status: "not_found" },
      },
    });
  }

  getCachedSummary(artifactId: string, hostId?: string): CachedArtifactSummary | undefined {
    return this.snapshot.summaries[cacheKeyOf(artifactId, hostId)];
  }

  findCachedSummary(artifactId: string): CachedArtifactSummary | undefined {
    const activeHostId =
      this.snapshot.active?.artifactId === artifactId ? this.snapshot.active.hostId : undefined;
    const direct =
      this.getCachedSummary(artifactId, activeHostId) ?? this.getCachedSummary(artifactId);
    if (direct !== undefined) return direct;
    for (const entry of Object.values(this.snapshot.summaries)) {
      if (entry.summary?.id === artifactId) return entry;
    }
    return undefined;
  }

  private isActivelyTracked(artifactId: string, hostId?: string): boolean {
    const key = cacheKeyOf(artifactId, hostId);
    if (this.retainedSummaries.has(key)) return true;
    if (
      this.snapshot.active !== null &&
      cacheKeyOf(this.snapshot.active.artifactId, this.snapshot.active.hostId) === key
    ) {
      return true;
    }
    return (
      this.snapshot.librarySelectedId !== null &&
      cacheKeyOf(this.snapshot.librarySelectedId) === key
    );
  }

  ensureSummary(artifactId: string, hostId?: string, force = false): void {
    const key = cacheKeyOf(artifactId, hostId);
    const existing = this.snapshot.summaries[key];
    const isStale = this.staleSummaryKeys.has(key);
    if (!force && !isStale && (existing?.status === "ready" || existing?.status === "not_found")) {
      return;
    }
    if (this.inFlightSummaries.has(key)) return;

    const requestReconnectRevision = this.snapshot.reconnectRevision;

    if (existing === undefined) {
      this.emit({
        ...this.snapshot,
        summaries: {
          ...this.snapshot.summaries,
          [key]: { status: "loading", ...(hostId !== undefined ? { hostId } : {}) },
        },
      });
    }

    const promise = getArtifact(artifactId, { hostId })
      .then((detail) => {
        if (this.snapshot.reconnectRevision === requestReconnectRevision) {
          this.staleSummaryKeys.delete(key);
        }
        this.emit({
          ...this.snapshot,
          summaries: {
            ...this.snapshot.summaries,
            [key]: {
              status: "ready",
              summary: detail.artifact,
              ...(hostId !== undefined ? { hostId } : {}),
            },
          },
        });
      })
      .catch((error: unknown) => {
        if (error instanceof ArtifactsApiError && error.code === "ARTIFACT_NOT_FOUND") {
          if (this.snapshot.reconnectRevision === requestReconnectRevision) {
            this.staleSummaryKeys.delete(key);
          }
          this.emit({
            ...this.snapshot,
            summaries: {
              ...this.snapshot.summaries,
              [key]: { status: "not_found" },
            },
          });
          return;
        }
        this.emit({
          ...this.snapshot,
          summaries: {
            ...this.snapshot.summaries,
            [key]: {
              status: "error",
              error: error instanceof Error ? error.message : String(error),
            },
          },
        });
      })
      .finally(() => {
        this.inFlightSummaries.delete(key);
        if (
          this.staleSummaryKeys.has(key) &&
          this.snapshot.reconnectRevision !== requestReconnectRevision &&
          this.isActivelyTracked(artifactId, hostId)
        ) {
          this.ensureSummary(artifactId, hostId, true);
        }
      });

    this.inFlightSummaries.set(key, promise);
  }

  notifyMutation(artifactId?: string, hostId?: string): void {
    const nextArtifactRevisions =
      artifactId !== undefined
        ? {
            ...this.snapshot.artifactRevisions,
            [artifactId]: (this.snapshot.artifactRevisions[artifactId] ?? 0) + 1,
          }
        : this.snapshot.artifactRevisions;
    this.emit({
      ...this.snapshot,
      revision: this.snapshot.revision + 1,
      reconnectRevision:
        artifactId === undefined
          ? this.snapshot.reconnectRevision + 1
          : this.snapshot.reconnectRevision,
      artifactRevisions: nextArtifactRevisions,
    });
    if (artifactId !== undefined) {
      const key = cacheKeyOf(artifactId, hostId);
      if (this.snapshot.summaries[key] !== undefined) {
        this.ensureSummary(artifactId, hostId, true);
      }
    }
  }

  private pruneRecentChangedEvents(now: number): void {
    if (this.recentChangedEvents.size <= 64) return;
    for (const [key, entry] of this.recentChangedEvents.entries()) {
      if (entry.timer === undefined && now - entry.at >= this.changedEventDedupeWindowMs) {
        this.recentChangedEvents.delete(key);
      }
    }
  }

  handleChangedEvent(payload: ArtifactsChangedEventPayload): void {
    const windowMs = this.changedEventDedupeWindowMs;
    if (windowMs <= 0) {
      this.notifyMutation(payload.artifactId, payload.hostId);
      return;
    }

    const key = changedEventDedupeKey(payload);
    const now = this.now();
    this.pruneRecentChangedEvents(now);

    const existing = this.recentChangedEvents.get(key);
    if (existing === undefined || now - existing.at >= windowMs) {
      if (existing?.timer !== undefined) {
        clearTimeout(existing.timer);
      }
      this.recentChangedEvents.set(key, {
        at: now,
        reason: payload.reason,
      });
      this.notifyMutation(payload.artifactId, payload.hostId);
      return;
    }

    // Duplicate broadcast for the same mutation across ClientChannel / EventHub channels.
    if (
      payload.reason === undefined ||
      existing.reason === undefined ||
      payload.reason === existing.reason
    ) {
      if (existing.reason === undefined && payload.reason !== undefined) {
        existing.reason = payload.reason;
      }
      return;
    }

    // Distinct reason within the dedupe window: coalesce and flush latest payload when window ends.
    existing.pendingPayload = payload;
    if (existing.timer === undefined) {
      const remainingMs = Math.max(1, windowMs - (now - existing.at));
      existing.timer = setTimeout(() => {
        const current = this.recentChangedEvents.get(key);
        if (current === undefined) return;
        const pending = current.pendingPayload;
        current.pendingPayload = undefined;
        current.timer = undefined;
        if (pending === undefined) return;
        current.at = this.now();
        current.reason = pending.reason;
        this.notifyMutation(pending.artifactId, pending.hostId);
      }, remainingMs);
    }
  }

  /** Mark a summary as actively displayed (e.g. a mounted chat card) so reconnect refreshes it. */
  retainSummary(artifactId: string, hostId?: string): () => void {
    const key = cacheKeyOf(artifactId, hostId);
    const existing = this.retainedSummaries.get(key);
    if (existing !== undefined) {
      existing.count += 1;
    } else {
      this.retainedSummaries.set(key, {
        artifactId,
        ...(hostId !== undefined ? { hostId } : {}),
        count: 1,
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.retainedSummaries.get(key);
      if (current === undefined) return;
      current.count -= 1;
      if (current.count <= 0) {
        this.retainedSummaries.delete(key);
      }
    };
  }

  handleReconnect(): void {
    for (const [key, entry] of Object.entries(this.snapshot.summaries)) {
      if (entry.status === "ready" || entry.status === "error" || entry.status === "not_found") {
        this.staleSummaryKeys.add(key);
      }
    }
    this.emit({
      ...this.snapshot,
      revision: this.snapshot.revision + 1,
      reconnectRevision: this.snapshot.reconnectRevision + 1,
    });
    const refreshedKeys = new Set<string>();
    const refreshTarget = (artifactId: string, hostId?: string): void => {
      const key = cacheKeyOf(artifactId, hostId);
      if (refreshedKeys.has(key)) return;
      refreshedKeys.add(key);
      this.ensureSummary(artifactId, hostId, true);
    };
    if (this.snapshot.active !== null) {
      refreshTarget(this.snapshot.active.artifactId, this.snapshot.active.hostId);
    }
    if (this.snapshot.librarySelectedId !== null) {
      refreshTarget(this.snapshot.librarySelectedId);
    }
    for (const retained of this.retainedSummaries.values()) {
      refreshTarget(retained.artifactId, retained.hostId);
    }
  }

  reset(): void {
    this.inFlightSummaries.clear();
    this.retainedSummaries.clear();
    this.staleSummaryKeys.clear();
    for (const entry of this.recentChangedEvents.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
    }
    this.recentChangedEvents.clear();
    this.nextRequestSeq = 1;
    for (const listener of [...this.resetListeners]) {
      try {
        listener();
      } catch {
        // Isolate reset subscriber errors.
      }
    }
    this.emit(INITIAL_SNAPSHOT);
  }
}

export const artifactsStore = new ArtifactsStore();
