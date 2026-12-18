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
  /** Whole-request or selection failure text; null when none. */
  error: string | null;
}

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
    error: null,
  });

  /** Latest selection operation wins; an older response never overwrites a newer one. */
  private generation = 0;
  private disposed = false;
  private acknowledgedEffort?: { selection: ModelSelection; projection: unknown };
  private readonly unsubscribeCatalog: () => void;
  private readonly unsubscribeSelection: () => void;

  /**
   * @param sessions - the session wire face (captured from the plugin's root connection).
   * @param sessionId - the owning session.
   * @param available - whether this session may use Agent-bound model RPCs.
   * @param catalog - shared local catalog or this remote Session's scoped catalog.
   * @param projected - durable model selection projected from Session history.
   * @param isBlank - whether this Session has no first message yet.
   * @param track - desktop-only callback after a successful user selection.
   */
  constructor(
    private readonly sessions: Pick<TypertClientRemote["session"], "selectModel">,
    private readonly sessionId: SessionId,
    private readonly available: () => boolean,
    private readonly catalog: ModelCatalogDirectory,
    private readonly projected: ObservableSnapshot<unknown>,
    private readonly isBlank: () => boolean,
    private readonly track?: TrackProductEvent,
  ) {
    this.unsubscribeCatalog = catalog.store.subscribe(() => {
      this.syncInputs();
    });
    this.unsubscribeSelection = projected.subscribe(() => {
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
    await this.catalog.load();
    this.syncInputs();
    return this.store.getSnapshot();
  }

  /**
   * Select the complete provider/model/reasoning selection. The durable
   * projection frame updates the shared current; failures surface on the store
   * and return with the operation so each entry can present its own failure.
   * @param selection - provider, provider-owned model id, and optional adapter-owned effort.
   * @param roleSlug - draft-only Role binding: a slug binds, null clears, omitted keeps it.
   * @returns the selection outcome, including the original Remote failure.
   */
  async select(selection: ModelSelection, roleSlug?: string | null): Promise<RemoteResult<void>> {
    this.assertAvailable();
    const previous = this.store.getSnapshot().current;
    const projection = this.projected.getSnapshot();
    const previousEffort =
      previous?.reasoningEffort ??
      (previous === null ? undefined : this.catalog.reasoningFor(previous)?.defaultEffort);
    const nextEffort =
      selection.reasoningEffort ?? this.catalog.reasoningFor(selection)?.defaultEffort;
    const generation = ++this.generation;
    this.store.update((s) => {
      s.status = "selecting";
      s.pending = selection;
      s.error = null;
    });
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
      this.store.update((s) => {
        s.status = "error";
        s.pending = null;
        s.error = `${result.error.code}: ${result.error.message}`;
      });
      return result;
    }
    const confirmed = result.value?.selected;
    if (
      roleSlug === undefined &&
      previous?.provider === selection.provider &&
      previous.model === selection.model &&
      confirmed?.provider === selection.provider &&
      confirmed.model === selection.model &&
      this.projected.getSnapshot() === projection
    ) {
      // The unary reply and the follow frame travel separately. Show only the
      // Host-confirmed effort, without overriding a newer projected selection.
      this.acknowledgedEffort = { selection: confirmed, projection };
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
    this.syncInputs(true);
    return { ok: true, value: undefined };
  }

  /**
   * Invalidate an in-flight selection response from the previous Host generation.
   */
  resetConnected(): void {
    if (this.disposed) return;
    ++this.generation;
    this.acknowledgedEffort = undefined;
    this.store.update((state) => {
      if (state.status === "selecting") state.status = "idle";
      state.pending = null;
      state.error = null;
    });
    this.syncInputs();
  }

  /** Scope teardown: late settlements lose write access to the store. */
  dispose(): void {
    this.disposed = true;
    this.unsubscribeSelection();
    this.unsubscribeCatalog();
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
    if (this.acknowledgedEffort?.projection !== rawProjection) this.acknowledgedEffort = undefined;
    const blank = this.isBlank();
    // A started (non-blank) Session's Harness and Model are fixed by the Host;
    // an empty `{ lastUsed: null, next: null }` placeholder means controls have
    // not landed yet and must never fall back to the blank-draft global default.
    const unresolvedProjected =
      projected === undefined || (!blank && projected.lastUsed === null && projected.next === null);
    const projectedSelection = unresolvedProjected
      ? undefined
      : (projected.next ?? catalog.value?.default);
    const acknowledged = this.acknowledgedEffort?.selection;
    const intended =
      acknowledged &&
      projectedSelection?.provider === acknowledged.provider &&
      projectedSelection.model === acknowledged.model
        ? acknowledged
        : projectedSelection;
    const boundHarnessId = projected?.lastUsed?.provider ?? null;
    const harnesses = catalog.value?.groups ?? [];
    const groups = harnesses.filter((group) => group.id === (boundHarnessId ?? intended?.provider));
    const reasoning = intended === undefined ? undefined : this.catalog.reasoningFor(intended);
    const effort = intended?.reasoningEffort ?? reasoning?.defaultEffort;
    const retainedEffort =
      effort === undefined
        ? undefined
        : (reasoning?.efforts.find((level) => level.id === effort)?.name ?? effort);
    if (catalog.status !== "ready" || catalog.value === null || unresolvedProjected) {
      this.store.set({
        current:
          catalog.value === null || (!blank && unresolvedProjected)
            ? null
            : this.store.getSnapshot().current,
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
        pending: selectionSettled ? null : this.store.getSnapshot().pending,
        error: catalog.error,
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
      status:
        !selectionSettled && this.store.getSnapshot().status === "selecting"
          ? "selecting"
          : "ready",
      pending: selectionSettled ? null : this.store.getSnapshot().pending,
      error: null,
    });
  }
}

function modelSelectionProjection(value: unknown): ModelSelectionProjection | undefined {
  return value === undefined ? undefined : (value as ModelSelectionProjection);
}
