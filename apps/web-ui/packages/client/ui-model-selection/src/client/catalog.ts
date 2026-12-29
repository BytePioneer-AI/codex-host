/** A shared local Host catalog, or one explicitly scoped remote Session catalog. */

import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type {
  ModelCatalog,
  ModelSelection,
  ModelProviderGroup,
  SessionId,
} from "@deepseek-ai/dsh-api-remotes/client";
import { createSnapshotStore, type SnapshotStore } from "@deepseek-ai/dsh-client-store";

/** Observable lifecycle of the shared model catalog. */
export interface ModelCatalogState {
  value: ModelCatalog | null;
  status: "idle" | "loading" | "ready" | "error";
  error: string | null;
}

export interface ModelCatalogDirectoryOptions {
  /** Initial catalog shown immediately while a silent background fetch reconciles it. */
  seed?: ModelCatalog;
  /** Called whenever an authoritative server catalog load succeeds. */
  onLoaded?: (catalog: ModelCatalog) => void;
  /** Client-side timeout for ordinary `session/modelCatalog` reads. */
  requestTimeoutMs?: number;
  /** Client-side timeout for explicit `refresh: true` catalog reads. */
  refreshTimeoutMs?: number;
}

const DEFAULT_MODEL_CATALOG_TIMEOUT_MS = 20_000;
const DEFAULT_MODEL_CATALOG_REFRESH_TIMEOUT_MS = 25_000;
const MAX_BACKGROUND_REFRESH_PASSES = 2;
const CATALOG_REQUEST_TIMED_OUT = Symbol("model-catalog-request-timed-out");

class ModelCatalogTimeoutError extends Error {
  constructor() {
    super("Model catalog request timed out.");
    this.name = "ModelCatalogTimeoutError";
  }
}

function buildReasoningMap(
  catalog: ModelCatalog,
): Map<string, ModelProviderGroup["models"][number]["reasoning"]> {
  const reasoning = new Map<string, ModelProviderGroup["models"][number]["reasoning"]>();
  for (const group of catalog.groups) {
    for (const model of group.models) {
      reasoning.set(JSON.stringify([group.id, model.id]), model.reasoning);
      if (model.fastModel !== undefined)
        reasoning.set(JSON.stringify([group.id, model.fastModel]), model.reasoning);
      if (model.ultrafastModel !== undefined)
        reasoning.set(JSON.stringify([group.id, model.ultrafastModel]), model.reasoning);
    }
  }
  return reasoning;
}

type SessionRemote = ClientContext["remote"]["session"];
type ModelCatalogRpcResponse = Awaited<ReturnType<SessionRemote["modelCatalog"]>>;

const inflightReadOnlyCatalogs = new WeakMap<
  SessionRemote,
  Map<string, Promise<ModelCatalogRpcResponse>>
>();

function readOnlyCatalogKey(sessionId: SessionId | undefined): string {
  return sessionId === undefined ? "" : String(sessionId);
}

function clearInflightReadOnlyCatalog(
  remote: SessionRemote,
  sessionId: SessionId | undefined,
): void {
  inflightReadOnlyCatalogs.get(remote)?.delete(readOnlyCatalogKey(sessionId));
}

function fetchModelCatalogDeduped(
  remote: SessionRemote,
  request: { sessionId?: SessionId; refresh?: true; harnessId?: string } | undefined,
  timeoutMs: number,
): Promise<ModelCatalogRpcResponse> {
  const key = readOnlyCatalogKey(request?.sessionId);
  let flight: Promise<ModelCatalogRpcResponse>;
  if (request?.refresh === true) {
    inflightReadOnlyCatalogs.get(remote)?.delete(key);
    flight = remote.modelCatalog(request);
  } else {
    let bucket = inflightReadOnlyCatalogs.get(remote);
    if (!bucket) {
      bucket = new Map();
      inflightReadOnlyCatalogs.set(remote, bucket);
    }
    const existing = bucket.get(key);
    if (existing !== undefined) {
      flight = existing;
    } else {
      const created = remote.modelCatalog(request).finally(() => {
        if (bucket?.get(key) === created) bucket.delete(key);
      });
      bucket.set(key, created);
      flight = created;
    }
  }
  if (timeoutMs <= 0) return flight;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    flight,
    new Promise<typeof CATALOG_REQUEST_TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(CATALOG_REQUEST_TIMED_OUT), timeoutMs);
    }),
  ])
    .then((outcome) => {
      if (outcome === CATALOG_REQUEST_TIMED_OUT) {
        const bucket = inflightReadOnlyCatalogs.get(remote);
        if (bucket?.get(key) === flight) bucket.delete(key);
        void flight.catch(() => undefined);
        throw new ModelCatalogTimeoutError();
      }
      return outcome;
    })
    .finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
}

/** Loads at most one model catalog for the current Host generation. */
export class ModelCatalogDirectory {
  /** Current shared catalog value and load lifecycle. */
  readonly store: SnapshotStore<ModelCatalogState> = createSnapshotStore({
    value: null,
    status: "idle",
    error: null,
  });

  private reasoning = new Map<string, ModelProviderGroup["models"][number]["reasoning"]>();

  /**
   * Read the last advertised reasoning metadata, including unavailable models.
   * @param selection - provider and model whose effort is displayed.
   * @returns reasoning metadata observed during this Host generation.
   */
  reasoningFor(selection: ModelSelection): ModelProviderGroup["models"][number]["reasoning"] {
    return this.reasoning.get(JSON.stringify([selection.provider, selection.model]));
  }

  private disposed = false;
  private refreshRequested = false;
  private replaceReasoningOnNextLoad = false;
  private readonly hostRefreshes = new Set<string | undefined>();
  private readonly onLoaded: ((catalog: ModelCatalog) => void) | undefined;
  private readonly requestTimeoutMs: number;
  private readonly refreshTimeoutMs: number;
  private generation = 0;
  private inflight: Promise<ModelCatalog> | undefined;

  /**
   * @param ctx - the providing plugin's context, whose `remote.session`
   * namespace carries the model catalog.
   * @param sessionId - remote or non-blank Session whose Host owns this catalog; omitted for the shared local catalog.
   * @param options - optional initial seed and server-load observer.
   */
  constructor(
    private readonly ctx: ClientContext,
    private readonly sessionId?: SessionId,
    options?: ModelCatalogDirectoryOptions,
  ) {
    this.onLoaded = options?.onLoaded;
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_MODEL_CATALOG_TIMEOUT_MS;
    this.refreshTimeoutMs = options?.refreshTimeoutMs ?? DEFAULT_MODEL_CATALOG_REFRESH_TIMEOUT_MS;
    if (options?.seed !== undefined) {
      this.reasoning = buildReasoningMap(options.seed);
      this.replaceReasoningOnNextLoad = true;
      this.store.set({
        value: options.seed,
        status: "ready",
        error: null,
      });
    }
  }

  /**
   * Return the current generation's catalog, sharing its one in-flight load.
   * @returns the loaded catalog for this scope.
   */
  load(): Promise<ModelCatalog> {
    if (this.disposed) return Promise.reject(new Error("Model catalog disposed"));
    if (this.inflight !== undefined) return this.inflight;
    const state = this.store.getSnapshot();
    if (state.status === "ready" && state.value !== null) return Promise.resolve(state.value);
    return this.startLoad(false);
  }

  /**
   * Silently reconcile a seeded or already-ready catalog against the server without
   * flashing loading state; falls back to an ordinary load when empty.
   */
  revalidate(): Promise<ModelCatalog> {
    if (this.disposed) return Promise.reject(new Error("Model catalog disposed"));
    if (this.inflight !== undefined) return this.inflight;
    if (this.store.getSnapshot().value === null) return this.startLoad(false);
    return this.startLoad(true);
  }

  private startLoad(silent: boolean): Promise<ModelCatalog> {
    if (this.disposed) return Promise.reject(new Error("Model catalog disposed"));
    const generation = this.generation;
    if (!silent) {
      this.store.update((draft) => {
        draft.status = "loading";
        draft.error = null;
      });
    }
    let refreshFailure: Error | undefined;
    let backgroundRefreshPasses = 0;
    let consecutiveFailures = 0;
    const operation = (async () => {
      let result: { value: ModelCatalog } | { error: Error };
      for (;;) {
        this.refreshRequested = false;
        const target = this.hostRefreshes.values().next();
        if (!target.done) this.hostRefreshes.delete(target.value);
        try {
          const request = target.done
            ? this.sessionId === undefined
              ? undefined
              : { sessionId: this.sessionId }
            : {
                ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
                refresh: true as const,
                ...(target.value === undefined ? {} : { harnessId: target.value }),
              };
          const timeoutMs = target.done ? this.requestTimeoutMs : this.refreshTimeoutMs;
          // The pinned gateway requires one argument slot; undefined is omitted on the wire.
          const response = await fetchModelCatalogDeduped(
            this.ctx.remote.session,
            request,
            timeoutMs,
          );
          if (!response.ok) throw new Error(`${response.error.code}: ${response.error.message}`);
          result = { value: response.value };
          consecutiveFailures = 0;
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          result = { error: failure };
          consecutiveFailures += 1;
          // Follow-up reads still reconcile the catalog, but cannot erase an explicit refresh failure.
          if (!target.done) refreshFailure ??= failure;
          // Never chain a passive background refresh immediately after a client timeout.
          if (failure instanceof ModelCatalogTimeoutError) {
            this.refreshRequested = false;
          }
        }
        if (generation !== this.generation) break;
        if (this.hostRefreshes.size > 0) continue;
        if (
          this.refreshRequested &&
          backgroundRefreshPasses < MAX_BACKGROUND_REFRESH_PASSES &&
          consecutiveFailures < 2
        ) {
          backgroundRefreshPasses += 1;
          continue;
        }
        this.refreshRequested = false;
        break;
      }
      if ("error" in result) throw refreshFailure ?? result.error;
      const { value } = result;
      if (generation === this.generation) {
        const nextReasoning = buildReasoningMap(value);
        if (this.replaceReasoningOnNextLoad) {
          this.reasoning = nextReasoning;
          this.replaceReasoningOnNextLoad = false;
        } else {
          for (const [key, metadata] of nextReasoning) {
            this.reasoning.set(key, metadata);
          }
        }
        this.store.set({
          value,
          status: refreshFailure ? "error" : "ready",
          error: refreshFailure?.message ?? null,
        });
        this.onLoaded?.(value);
      }
      if (refreshFailure) throw refreshFailure;
      return value;
    })()
      .catch((error: unknown) => {
        if (
          generation === this.generation &&
          (!silent || refreshFailure !== undefined || this.store.getSnapshot().value === null)
        ) {
          this.store.update((draft) => {
            draft.status = "error";
            draft.error = error instanceof Error ? error.message : String(error);
          });
        }
        throw error;
      })
      .finally(() => {
        if (generation === this.generation && this.inflight === operation)
          this.inflight = undefined;
      });
    this.inflight = operation;
    return operation;
  }

  /**
   * Invalidate the loaded catalog; the next explicit menu read reloads it.
   * @param clear - whether values from the previous Host generation must be hidden.
   */
  private invalidate(clear = false): void {
    this.generation += 1;
    this.refreshRequested = false;
    this.hostRefreshes.clear();
    this.inflight = undefined;
    const value = clear ? null : this.store.getSnapshot().value;
    this.store.set({ value, status: "idle", error: null });
  }

  /** Invalidate and reload the catalog after a Host-side model input changes. */
  refresh(): void {
    if (this.disposed) return;
    if (this.inflight) {
      this.refreshRequested = true;
      return;
    }
    const state = this.store.getSnapshot();
    if (state.status === "ready" && state.value !== null) {
      void this.startLoad(true).catch(() => {
        /* preserve the ready catalog during silent background sync */
      });
      return;
    }
    this.invalidate();
    void this.load().catch(() => {
      /* the selector exposes the shared error */
    });
  }

  /** Refresh the local Host, serialized with any already-running catalog read. */
  refreshModels(harnessId?: string): Promise<ModelCatalog> {
    if (!this.inflight) this.invalidate();
    this.hostRefreshes.add(harnessId);
    return this.load();
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.refreshRequested = false;
    this.hostRefreshes.clear();
    this.inflight = undefined;
  }

  resetGeneration(options?: { clear?: boolean; preserveInflight?: boolean }): void {
    if (this.disposed) return;
    const clear = options?.clear === true;
    if (clear || options?.preserveInflight !== true) {
      clearInflightReadOnlyCatalog(this.ctx.remote.session, this.sessionId);
    }
    const hasValue = this.store.getSnapshot().value !== null;
    if (clear || !hasValue) {
      this.reasoning = new Map();
      this.replaceReasoningOnNextLoad = false;
      this.invalidate(true);
      void this.load().catch(() => {
        /* the selector exposes the shared error */
      });
      return;
    }
    this.generation += 1;
    this.refreshRequested = false;
    this.hostRefreshes.clear();
    this.inflight = undefined;
    this.replaceReasoningOnNextLoad = true;
    void this.startLoad(true).catch(() => {
      /* preserve the ready catalog during silent background sync */
    });
  }
}
