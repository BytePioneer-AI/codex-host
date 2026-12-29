/**
 * Per-session model directory: the ONE state both selection entries share.
 * The /model popup and composer seat combine this Session's catalog scope with
 * its durable selection projection, then submit through the same
 * selectModel call. A switch made in either entry updates this shared state.
 */
import type { TrackProductEvent } from "@deepseek-ai/dsh-client-product-analytics/client";
import type {
  ModelCatalogFailure,
  ModelCatalogNotInstalled,
  ModelProviderGroup,
  ModelSelection,
  ModelSelectionProjection,
} from "@deepseek-ai/dsh-api-session-controller/types";
import type { SessionId } from "@deepseek-ai/dsh-api-remotes/client";
import type { RemoteResult, TypertClientRemote } from "@deepseek-ai/dsh-typert-protocol";
import type { ObservableSnapshot, SnapshotStore } from "@deepseek-ai/dsh-client-store";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { ModelCatalogDirectory } from "./catalog.ts";
import { isModelRoute } from "./fast-model.ts";

/** Directory snapshot both entries render from. */
export interface ModelDirectoryState {
  /** Saved selection, retained even when its provider or model leaves the catalog. */
  current: ModelSelection | null;
  /** Saved effort caption retained when the selected model is unavailable. */
  retainedEffort?: string;
  /** Whether the current selection is present in the available catalog; null while unresolved. */
  routable: boolean | null;
  /** Models of the current Harness only; shared by the model menu and /model command. */
  groups: readonly ModelProviderGroup[];
  /** All ready Harnesses from the same authoritative catalog. */
  harnesses: readonly ModelProviderGroup[];
  /** Harness fixed by native session history, or null before the first Turn. */
  boundHarnessId: string | null;
  /** Whether the owning session is still an unsubmitted blank draft. */
  isBlank: boolean;
  /** Provider-local failures from the last load; usable groups stay usable. */
  failures: readonly ModelCatalogFailure[];
  /** Supported Harness plugins that are not currently installed on the Host. */
  notInstalled: readonly ModelCatalogNotInstalled[];
  harnessOrder?: readonly string[];
  moreHarnesses?: readonly string[];
  rememberedSelections?: Readonly<Record<string, ModelSelection>>;
  modelFavorites?: Readonly<Record<string, readonly string[]>>;
  preferencesAvailable?: boolean;
  /** Lifecycle of the in-flight operation. */
  status: "idle" | "loading" | "ready" | "selecting" | "error";
  /** Selection submitted by the latest `select` until it settles; null otherwise. */
  pending: ModelSelection | null;
  /** True while a blank draft optimistically displays a pending selection ahead of Host confirmation. */
  optimistic?: boolean;
  /** Which control initiated the in-flight selection so sibling controls do not spin together. */
  pendingSource?: "harness" | "model" | null;
  /** Whole-request or selection failure text; null when none. */
  error: string | null;
}

interface PendingDraftSubmission {
  generation: number;
  selection: ModelSelection;
  roleSlug: string | null | undefined;
  previous: ModelSelection | null;
  previousEffort: string | undefined;
  nextEffort: string | undefined;
  resolve: (result: RemoteResult<void>) => void;
}

export interface ModelSelectionErrorProjection {
  readonly harnessId?: string;
  readonly message: string;
}

export interface ModelDirectoryOptions {
  readonly projectedError?: ObservableSnapshot<unknown>;
  readonly harnessIdentity?: ObservableSnapshot<unknown>;
  readonly projectionSettleTimeoutMs?: number;
}

const DEFAULT_PROJECTION_SETTLE_TIMEOUT_MS = 8_000;

/** One session's shared directory controller; disposed with the session scope. */
export class ModelDirectory {
  /** The shared snapshot both entries render from (uSES-safe store). */
  readonly store: SnapshotStore<ModelDirectoryState> = createSnapshotStore<ModelDirectoryState>({
    current: null,
    routable: null,
    groups: [],
    harnesses: [],
    boundHarnessId: null,
    isBlank: true,
    failures: [],
    notInstalled: [],
    status: "idle",
    pending: null,
    optimistic: false,
    pendingSource: null,
    error: null,
  });

  /** Latest selection operation wins; an older response never overwrites a newer one. */
  private generation = 0;
  private disposed = false;
  private projectedVersion = 0;
  private acknowledgedEffort?: { selection: ModelSelection; projection: unknown };
  private optimisticSelection: ModelSelection | null = null;
  private pendingSource: "harness" | "model" | null = null;
  private draftInFlight: Promise<RemoteResult<void>> | undefined;
  private queuedDraftSubmission: PendingDraftSubmission | undefined;
  private projectionTimedOut = false;
  private projectionSettleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly projectedError: ObservableSnapshot<unknown> | undefined;
  private readonly harnessIdentity: ObservableSnapshot<unknown> | undefined;
  private readonly projectionSettleTimeoutMs: number;
  private readonly unsubscribeCatalog: () => void;
  private readonly unsubscribeSelection: () => void;
  private readonly unsubscribeProjectedError: (() => void) | undefined;
  private readonly unsubscribeHarnessIdentity: (() => void) | undefined;

  /**
   * @param sessions - the session wire face (captured from the plugin's root connection).
   * @param sessionId - the owning session.
   * @param available - whether this session may use Agent-bound model RPCs.
   * @param catalog - shared local catalog or this remote Session's scoped catalog.
   * @param projected - durable model selection projected from Session history.
   * @param isBlank - whether this Session has no first message yet.
   * @param track - desktop-only callback after a successful user selection.
   * @param options - optional session-level error/identity projections and settle timeout.
   */
  constructor(
    private readonly sessions: Pick<TypertClientRemote["session"], "selectModel">,
    private readonly sessionId: SessionId,
    private readonly available: () => boolean,
    private readonly catalog: ModelCatalogDirectory,
    private readonly projected: ObservableSnapshot<unknown>,
    private readonly isBlank: () => boolean,
    private readonly track?: TrackProductEvent,
    options?: ModelDirectoryOptions,
  ) {
    this.projectedError = options?.projectedError;
    this.harnessIdentity = options?.harnessIdentity;
    this.projectionSettleTimeoutMs =
      options?.projectionSettleTimeoutMs ?? DEFAULT_PROJECTION_SETTLE_TIMEOUT_MS;
    this.unsubscribeCatalog = catalog.store.subscribe(() => {
      this.syncInputs();
    });
    this.unsubscribeSelection = projected.subscribe(() => {
      this.projectedVersion += 1;
      if (this.store.getSnapshot().pending === null) {
        this.optimisticSelection = null;
      }
      this.syncInputs();
    });
    this.unsubscribeProjectedError = this.projectedError?.subscribe(() => {
      this.syncInputs();
    });
    this.unsubscribeHarnessIdentity = this.harnessIdentity?.subscribe(() => {
      this.syncInputs();
    });
    this.syncInputs();
  }

  /**
   * Ensure this Session's local or remote catalog scope is loaded.
   * @returns the fresh directory value.
   */
  async load(): Promise<ModelDirectoryState> {
    this.assertAvailable();
    this.clearProjectionSettleTimer();
    this.projectionTimedOut = false;
    try {
      await this.catalog.load();
    } finally {
      this.syncInputs();
    }
    return this.store.getSnapshot();
  }

  /**
   * Select the complete provider/model/reasoning selection. Blank drafts update
   * optimistically when the catalog is ready, coalescing rapid switches so only
   * the latest intent reaches the Host; failures roll back to the durable projection.
   * @param selection - provider, provider-owned model id, and optional adapter-owned effort.
   * @param roleSlug - draft-only Role binding: a slug binds, null clears, omitted keeps it.
   * @returns the selection outcome, including the original Remote failure.
   */
  async select(selection: ModelSelection, roleSlug?: string | null): Promise<RemoteResult<void>> {
    this.assertAvailable();
    const previous = this.store.getSnapshot().current;
    const previousEffort =
      previous?.reasoningEffort ??
      (previous === null ? undefined : this.catalog.reasoningFor(previous)?.defaultEffort);
    const nextEffort =
      selection.reasoningEffort ?? this.catalog.reasoningFor(selection)?.defaultEffort;
    const generation = ++this.generation;
    const blank = this.isBlank();
    const catalog = this.catalog.store.getSnapshot();
    const canOptimistic = blank && catalog.status === "ready" && catalog.value !== null;
    const source: "harness" | "model" =
      previous?.provider !== selection.provider || roleSlug !== undefined ? "harness" : "model";
    this.pendingSource = source;
    this.optimisticSelection = canOptimistic ? selection : null;
    this.store.update((s) => {
      s.status = "selecting";
      s.pending = selection;
      s.optimistic = canOptimistic;
      s.pendingSource = source;
      s.error = null;
    });
    if (canOptimistic) {
      this.syncInputs();
    }
    const submission: Omit<PendingDraftSubmission, "resolve"> = {
      generation,
      selection,
      roleSlug,
      previous,
      previousEffort,
      nextEffort,
    };
    if (blank) {
      return this.enqueueDraftSelect(submission);
    }
    return this.executeSelect(submission);
  }

  /**
   * Wait for any in-flight or queued blank-draft selection to settle so first
   * send uses the latest selection shown in the UI rather than an earlier one.
   */
  async waitForPendingDraftSelect(): Promise<RemoteResult<void>> {
    if (!this.isBlank() || this.draftInFlight === undefined) {
      return { ok: true, value: undefined };
    }
    let lastResult: RemoteResult<void> = { ok: true, value: undefined };
    while (this.draftInFlight !== undefined) {
      lastResult = await this.draftInFlight;
    }
    return lastResult;
  }

  private enqueueDraftSelect(
    submission: Omit<PendingDraftSubmission, "resolve">,
  ): Promise<RemoteResult<void>> {
    return new Promise<RemoteResult<void>>((resolve) => {
      const next: PendingDraftSubmission = { ...submission, resolve };
      if (this.draftInFlight !== undefined) {
        const superseded = this.queuedDraftSubmission;
        if (
          superseded !== undefined &&
          next.roleSlug === undefined &&
          superseded.roleSlug !== undefined &&
          superseded.selection.provider === next.selection.provider
        ) {
          next.roleSlug = superseded.roleSlug;
        }
        superseded?.resolve({ ok: true, value: undefined });
        this.queuedDraftSubmission = next;
        return;
      }
      const run = async (initial: PendingDraftSubmission): Promise<RemoteResult<void>> => {
        let current: PendingDraftSubmission | undefined = initial;
        let lastResult: RemoteResult<void> = { ok: true, value: undefined };
        while (current !== undefined) {
          const result = await this.executeSelect(current);
          lastResult = result;
          current.resolve(result);
          current = this.queuedDraftSubmission;
          this.queuedDraftSubmission = undefined;
        }
        return lastResult;
      };
      const loop = run(next).finally(() => {
        if (this.draftInFlight === loop) this.draftInFlight = undefined;
      });
      this.draftInFlight = loop;
    });
  }

  private async executeSelect({
    generation,
    selection,
    roleSlug,
    previous,
    previousEffort,
    nextEffort,
  }: Omit<PendingDraftSubmission, "resolve">): Promise<RemoteResult<void>> {
    const startProjectedVersion = this.projectedVersion;
    const effortOnly =
      !this.isBlank() &&
      roleSlug === undefined &&
      previous?.provider === selection.provider &&
      previous.model === selection.model;
    const startProjection = this.projected.getSnapshot();
    const result = await this.sessions.selectModel({
      sessionId: this.sessionId,
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: selection.reasoningEffort }),
      ...(roleSlug === undefined ? {} : { roleSlug }),
    });
    if (this.disposed || generation !== this.generation) {
      return result.ok ? { ok: true, value: undefined } : result;
    }
    if (!result.ok) {
      this.optimisticSelection = null;
      this.pendingSource = null;
      this.store.update((s) => {
        s.pending = null;
        s.optimistic = false;
        s.pendingSource = null;
      });
      this.syncInputs();
      this.store.update((s) => {
        s.status = "error";
        s.pending = null;
        s.optimistic = false;
        s.pendingSource = null;
        s.error = `${result.error.code}: ${result.error.message}`;
      });
      return result;
    }
    if (previous !== null) {
      const from = `${previous.provider}/${previous.model}`;
      const to = `${selection.provider}/${selection.model}`;
      if (from !== to)
        this.track?.("model_switch", {
          ...(this.isBlank() ? {} : { session_id: this.sessionId }),
          switch_from: from,
          switch_to: to,
        });
      if (from === to && previousEffort !== nextEffort)
        this.track?.("thinking_level_switch", {
          ...(this.isBlank() ? {} : { session_id: this.sessionId }),
          model_name: to,
          switch_from: previousEffort ?? "default",
          switch_to: nextEffort ?? "default",
        });
    }
    this.pendingSource = null;
    if (this.projectedVersion !== startProjectedVersion) {
      this.optimisticSelection = null;
    }
    const confirmed = result.value?.selected;
    if (
      effortOnly &&
      !this.isBlank() &&
      confirmed?.provider === selection.provider &&
      confirmed.model === selection.model &&
      this.projected.getSnapshot() === startProjection
    ) {
      // The unary acknowledgement can arrive before its matching follow frame.
      this.acknowledgedEffort = { selection: confirmed, projection: startProjection };
    }
    this.syncInputs(true);
    if (!this.isBlank() && previous?.model !== selection.model) {
      this.catalog.refresh?.();
    }
    return { ok: true, value: undefined };
  }

  /**
   * Invalidate an in-flight selection response from the previous Host generation.
   */
  resetConnected(): void {
    if (this.disposed) return;
    ++this.generation;
    this.clearProjectionSettleTimer();
    this.projectionTimedOut = false;
    this.acknowledgedEffort = undefined;
    this.optimisticSelection = null;
    this.pendingSource = null;
    this.queuedDraftSubmission?.resolve({ ok: true, value: undefined });
    this.queuedDraftSubmission = undefined;
    this.store.update((state) => {
      if (state.status === "selecting") state.status = "idle";
      state.pending = null;
      state.optimistic = false;
      state.pendingSource = null;
      state.error = null;
    });
    this.syncInputs();
  }

  /** Scope teardown: late settlements lose write access to the store. */
  dispose(): void {
    this.disposed = true;
    this.clearProjectionSettleTimer();
    this.optimisticSelection = null;
    this.pendingSource = null;
    this.queuedDraftSubmission?.resolve({ ok: true, value: undefined });
    this.queuedDraftSubmission = undefined;
    this.unsubscribeSelection();
    this.unsubscribeProjectedError?.();
    this.unsubscribeHarnessIdentity?.();
    this.unsubscribeCatalog();
  }

  private clearProjectionSettleTimer(): void {
    if (this.projectionSettleTimer !== undefined) {
      clearTimeout(this.projectionSettleTimer);
      this.projectionSettleTimer = undefined;
    }
  }

  private ensureProjectionSettleTimer(): void {
    if (
      this.disposed ||
      this.projectionTimedOut ||
      this.projectionSettleTimer !== undefined ||
      this.projectionSettleTimeoutMs <= 0
    ) {
      return;
    }
    this.projectionSettleTimer = setTimeout(() => {
      this.projectionSettleTimer = undefined;
      if (this.disposed) return;
      this.projectionTimedOut = true;
      this.syncInputs();
    }, this.projectionSettleTimeoutMs);
  }

  private assertAvailable(): void {
    if (!this.available()) {
      throw new Error("model selection is unavailable for addressed subagent sessions");
    }
  }

  private syncInputs(selectionSettled = false): void {
    if (this.disposed) return;
    const catalog = this.catalog.store.getSnapshot();
    const rawProjection = this.projected.getSnapshot();
    const projected = modelSelectionProjection(rawProjection);
    const projectedError = parseModelSelectionError(this.projectedError?.getSnapshot());
    const harnessIdentity = parseHarnessIdentity(this.harnessIdentity?.getSnapshot());
    if (this.acknowledgedEffort?.projection !== rawProjection) this.acknowledgedEffort = undefined;
    const blank = this.isBlank();
    if (!blank) {
      this.optimisticSelection = null;
    }
    // A started (non-blank) Session's Harness and Model are fixed by the Host;
    // an empty `{ lastUsed: null, next: null }` placeholder means controls have
    // not landed yet and must never fall back to the blank-draft global default.
    const unresolvedProjected =
      projected === undefined || (!blank && projected.lastUsed === null && projected.next === null);
    if (!unresolvedProjected) {
      this.clearProjectionSettleTimer();
      this.projectionTimedOut = false;
    }
    const optimistic = blank ? this.optimisticSelection : null;
    const intended = unresolvedProjected
      ? undefined
      : (optimistic ??
        this.acknowledgedEffort?.selection ??
        projected.next ??
        catalog.value?.default);
    const boundHarnessId =
      projected?.lastUsed?.provider ??
      (!blank ? (projectedError?.harnessId ?? harnessIdentity?.id ?? null) : null);
    const harnesses = catalog.value?.groups ?? [];
    const groups = harnesses.filter((group) => group.id === (boundHarnessId ?? intended?.provider));
    const reasoning = intended === undefined ? undefined : this.catalog.reasoningFor(intended);
    const effort = intended?.reasoningEffort ?? reasoning?.defaultEffort;
    const retainedEffort =
      effort === undefined
        ? undefined
        : (reasoning?.efforts.find((level) => level.id === effort)?.name ?? effort);
    const currentSnapshot = this.store.getSnapshot();
    const pending = selectionSettled ? null : currentSnapshot.pending;
    if (catalog.status !== "ready" || catalog.value === null) {
      this.clearProjectionSettleTimer();
      this.store.set({
        current:
          catalog.value === null || (!blank && unresolvedProjected)
            ? null
            : currentSnapshot.current,
        ...(retainedEffort === undefined ? {} : { retainedEffort }),
        routable: null,
        groups,
        harnesses,
        boundHarnessId,
        isBlank: blank,
        failures: catalog.value?.failures ?? [],
        notInstalled: catalog.value?.notInstalled ?? [],
        harnessOrder: catalog.value?.harnessOrder ?? [],
        moreHarnesses: catalog.value?.moreHarnesses ?? [],
        rememberedSelections: catalog.value?.rememberedSelections ?? {},
        modelFavorites: catalog.value?.modelFavorites ?? {},
        preferencesAvailable: catalog.value?.preferencesAvailable ?? false,
        status: catalog.status === "error" ? "error" : "loading",
        pending,
        optimistic: false,
        pendingSource: this.pendingSource,
        error:
          catalog.error ?? (catalog.status === "error" ? (projectedError?.message ?? null) : null),
      });
      return;
    }
    if (unresolvedProjected) {
      const boundHarnessUnavailable =
        boundHarnessId !== null && !harnesses.some((group) => group.id === boundHarnessId);
      const catalogHasNoReadyGroups = harnesses.length === 0;
      if (projectedError !== undefined) {
        this.clearProjectionSettleTimer();
        this.projectionTimedOut = true;
        this.store.set({
          current: null,
          routable: false,
          groups,
          harnesses,
          boundHarnessId,
          isBlank: blank,
          failures: catalog.value.failures,
          notInstalled: catalog.value.notInstalled ?? [],
          harnessOrder: catalog.value.harnessOrder ?? [],
          moreHarnesses: catalog.value.moreHarnesses ?? [],
          rememberedSelections: catalog.value.rememberedSelections ?? {},
          modelFavorites: catalog.value.modelFavorites ?? {},
          preferencesAvailable: catalog.value.preferencesAvailable ?? false,
          status: "error",
          pending,
          optimistic: false,
          pendingSource: this.pendingSource,
          error: projectedError.message,
        });
        return;
      }
      if (catalogHasNoReadyGroups || boundHarnessUnavailable || this.projectionTimedOut) {
        this.clearProjectionSettleTimer();
        this.projectionTimedOut = true;
        const hasVisibleContext =
          groups.length > 0 || catalog.value.failures.length > 0 || catalogHasNoReadyGroups;
        this.store.set({
          current: null,
          routable: false,
          groups,
          harnesses,
          boundHarnessId,
          isBlank: blank,
          failures: catalog.value.failures,
          notInstalled: catalog.value.notInstalled ?? [],
          harnessOrder: catalog.value.harnessOrder ?? [],
          moreHarnesses: catalog.value.moreHarnesses ?? [],
          rememberedSelections: catalog.value.rememberedSelections ?? {},
          modelFavorites: catalog.value.modelFavorites ?? {},
          preferencesAvailable: catalog.value.preferencesAvailable ?? false,
          status: hasVisibleContext ? "ready" : "error",
          pending,
          optimistic: false,
          pendingSource: this.pendingSource,
          error: hasVisibleContext ? null : "Model selection did not load in time.",
        });
        return;
      }
      this.ensureProjectionSettleTimer();
      this.store.set({
        current: !blank ? null : currentSnapshot.current,
        ...(retainedEffort === undefined ? {} : { retainedEffort }),
        routable: null,
        groups,
        harnesses,
        boundHarnessId,
        isBlank: blank,
        failures: catalog.value.failures,
        notInstalled: catalog.value.notInstalled ?? [],
        harnessOrder: catalog.value.harnessOrder ?? [],
        moreHarnesses: catalog.value.moreHarnesses ?? [],
        rememberedSelections: catalog.value.rememberedSelections ?? {},
        modelFavorites: catalog.value.modelFavorites ?? {},
        preferencesAvailable: catalog.value.preferencesAvailable ?? false,
        status: "loading",
        pending,
        optimistic: false,
        pendingSource: this.pendingSource,
        error: null,
      });
      return;
    }
    const selection = intended;
    // Provider is the legacy wire field for Harness identity. Native history fixes it;
    // before the first Turn, the Harness picker may change it through the same selection RPC.
    const routable =
      selection !== undefined &&
      groups.some(
        (group) =>
          group.id === selection.provider &&
          group.models.some((model) => isModelRoute(model, selection.model)),
      );
    this.store.set({
      current: selection ?? null,
      ...(!routable && retainedEffort !== undefined ? { retainedEffort } : {}),
      routable,
      groups,
      harnesses,
      boundHarnessId,
      isBlank: blank,
      failures: catalog.value.failures,
      notInstalled: catalog.value.notInstalled ?? [],
      harnessOrder: catalog.value.harnessOrder ?? [],
      moreHarnesses: catalog.value.moreHarnesses ?? [],
      rememberedSelections: catalog.value.rememberedSelections ?? {},
      modelFavorites: catalog.value.modelFavorites ?? {},
      preferencesAvailable: catalog.value.preferencesAvailable ?? false,
      status: pending !== null ? "selecting" : "ready",
      pending,
      optimistic: optimistic !== null && pending !== null,
      pendingSource: this.pendingSource,
      error: null,
    });
  }
}

function modelSelectionProjection(value: unknown): ModelSelectionProjection | undefined {
  return value === undefined ? undefined : (value as ModelSelectionProjection);
}

function parseModelSelectionError(value: unknown): ModelSelectionErrorProjection | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  if ("lastUsed" in value) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.message !== "string" || record.message.trim().length === 0) return undefined;
  const harnessId =
    typeof record.harnessId === "string" && record.harnessId.trim().length > 0
      ? record.harnessId
      : undefined;
  return {
    ...(harnessId === undefined ? {} : { harnessId }),
    message: record.message,
  };
}

function parseHarnessIdentity(value: unknown): { readonly id: string } | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    record.id.trim().length === 0 ||
    typeof record.name !== "string"
  ) {
    return undefined;
  }
  return { id: record.id };
}
