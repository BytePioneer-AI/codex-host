/** Native plugin/model metadata from the same Host as the shared Threads, never local Adapter instances. */
import {
  CUSTOM_ACP_ID_PREFIX,
  FEATURED_ACP_REGISTRY_AGENTS,
  GENERIC_ACP_FACTORY_ID,
  featuredAcpRegistryAgentByHarnessId,
  harnessInspectionSchema,
  harnessModelRefKey,
  harnessIdSchema,
  harnessPluginListResultSchema,
  renderFeaturedAcpSvg,
  type HarnessPluginDescriptor,
  type HarnessInspection,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessDisplayEntries,
  type HarnessPreferenceSnapshot,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { groupOf, type Inspection, type ModelGroup } from "./harnesses.ts";
export interface ModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}
import { RpcError, type EventHub } from "./transport.ts";
import { withHarnessDisplayOrder } from "./harness-display-order.ts";
import type { WebHarnessPreferences } from "./harness-preferences.ts";

const DEFAULT_MODEL_INSPECT_TIMEOUT_MS = 5_000;
const DEFAULT_MODEL_REFRESH_TIMEOUT_MS = 15_000;
const INSPECT_TIMED_OUT = Symbol("inspect-timed-out");
const MODEL_RECOVERY_DELAYS_MS = [1_000, 5_000, 15_000];
const MODEL_RECOVERY_COOLDOWN_MS = 60_000;

interface ModelInspectionRecovery {
  timer?: ReturnType<typeof setTimeout>;
  retryAfter?: number;
}

function setupReasonOf(
  code: string,
): "authenticationRequired" | "configurationRequired" | "credentialAccessRequired" | undefined {
  if (
    code === "authenticationRequired" ||
    code === "configurationRequired" ||
    code === "credentialAccessRequired"
  ) {
    return code;
  }
  return undefined;
}

function isTransientModelFailure(inspection: HarnessInspection): boolean {
  return (
    inspection.status !== "ready" &&
    inspection.status !== "notInstalled" &&
    inspection.error.retryable &&
    ["unavailable", "timeout", "processExited"].includes(inspection.error.code)
  );
}

function mergeSessionModelGroup(
  inspectedGroup: ModelGroup,
  sessionGroup: ModelGroup,
  preferredModelKey?: string,
  confirmedSessionThinkingIds?: ReadonlySet<string>,
): ModelGroup {
  const sessionById = new Map(sessionGroup.models.map((model) => [model.id, model]));
  const models = inspectedGroup.models.map((model) => {
    const sessionModel = sessionById.get(model.id);
    if (confirmedSessionThinkingIds?.has(model.id)) {
      if (sessionModel?.reasoning !== undefined) {
        return { ...model, reasoning: sessionModel.reasoning };
      }
      const { reasoning: _projected, ...rest } = model;
      return rest;
    }
    if (model.reasoning === undefined && sessionModel?.reasoning !== undefined) {
      return { ...model, reasoning: sessionModel.reasoning };
    }
    return model;
  });
  if (
    preferredModelKey &&
    !models.some(
      (model) =>
        model.id === preferredModelKey ||
        model.fastModel === preferredModelKey ||
        model.ultrafastModel === preferredModelKey,
    )
  ) {
    const active = sessionGroup.models.find(
      (model) =>
        model.id === preferredModelKey ||
        model.fastModel === preferredModelKey ||
        model.ultrafastModel === preferredModelKey,
    );
    if (active) models.push(active);
  }
  return { ...inspectedGroup, models };
}

export class ChHarnessCatalog {
  private plugins: Promise<HarnessPluginDescriptor[]> | undefined;
  private lastPlugins: HarnessPluginDescriptor[] | undefined;
  private pluginsEpoch: string | undefined;
  private lastHelloEpoch: string | undefined;
  private pluginsGeneration = 0;
  private pluginsResolvedGeneration = -1;
  private closed = false;
  private inspections = new Map<string, Promise<HarnessInspection>>();
  private readonly resolvedInspections = new Map<string, HarnessInspection>();
  private readonly modelRecoveries = new Map<string, ModelInspectionRecovery>();
  private readonly timedOutInspections = new Set<Promise<HarnessInspection>>();
  private readonly settledTimedOutInspections = new Map<string, HarnessInspection>();
  private readonly invalidationGenerations = new Map<string, number>();
  private readonly pendingRefreshes = new Map<
    string,
    { inspection: Promise<HarnessInspection>; notified: boolean; retryCredentials: boolean }
  >();
  private readonly refreshing = new Map<
    string | undefined,
    ReturnType<ChHarnessCatalog["readModels"]>
  >();
  private inFlightModels:
    | { readonly generation: number; readonly promise: ReturnType<ChHarnessCatalog["readModels"]> }
    | undefined;
  private readonly stop: (() => void) | undefined;
  constructor(
    private readonly host: ChHostClient,
    private readonly events: EventHub,
    readonly displayEntries: () => Promise<HarnessDisplayEntries> = async () => [],
    readonly preferences?: WebHarnessPreferences,
    /** Optional advanced subset override from `--harness`; absent means every Host plugin. */
    private readonly restrictTo?: ReadonlySet<string>,
    private readonly currentEpoch?: () => string | undefined,
    private readonly modelInspectTimeoutMs = DEFAULT_MODEL_INSPECT_TIMEOUT_MS,
    private readonly modelRefreshTimeoutMs = modelInspectTimeoutMs ===
    DEFAULT_MODEL_INSPECT_TIMEOUT_MS
      ? DEFAULT_MODEL_REFRESH_TIMEOUT_MS
      : modelInspectTimeoutMs * 3,
    private includeFeaturedAcp = false,
  ) {
    this.stop = host.realtime?.subscribe((event) => {
      if (event.type === "harness-inspection-changed") {
        if (event.directoryChanged) {
          this.pluginsGeneration += 1;
          this.plugins = undefined;
          this.lastPlugins = undefined;
          this.pluginsEpoch = undefined;
          this.invalidate(event.harnessId);
          this.pendingRefreshes.delete(event.harnessId);
          this.refreshing.delete(event.harnessId);
          this.refreshing.delete(undefined);
          this.inFlightModels = undefined;
          this.events.emit("codexhost/harness-inspection-changed", {
            harnessId: event.harnessId,
            directoryChanged: true,
          });
          return;
        }
        // The Host can announce a local refresh before returning its result.
        const refresh = this.pendingRefreshes.get(event.harnessId);
        this.invalidate(
          event.harnessId,
          refresh?.notified === false ? refresh.inspection : undefined,
        );
        this.inFlightModels = undefined;
        if (refresh) refresh.notified = true;
        this.events.emit("codexhost/harness-inspection-changed");
      } else if (event.type === "hello") {
        const epoch = event.cursor.epoch;
        // Preserve in-flight or resolved plugin catalog when the initial hello matches the
        // epoch already probed from manifest, or on a non-reset same-epoch stream resume.
        const sameInitialEpoch =
          this.lastHelloEpoch === undefined &&
          this.pluginsEpoch !== undefined &&
          this.pluginsEpoch === epoch;
        const sameResumeEpoch = !event.reset && this.lastHelloEpoch === epoch;
        this.lastHelloEpoch = epoch;
        if (!sameInitialEpoch && !sameResumeEpoch) {
          this.pluginsGeneration += 1;
          this.plugins = undefined;
          this.pluginsEpoch = undefined;
          this.inspections.clear();
          this.resolvedInspections.clear();
          for (const id of this.modelRecoveries.keys()) this.cancelModelRecovery(id);
          this.timedOutInspections.clear();
          this.settledTimedOutInspections.clear();
          this.pendingRefreshes.clear();
          this.refreshing.clear();
          this.inFlightModels = undefined;
          this.events.emit("codexhost/harness-inspection-changed");
        } else if (sameResumeEpoch && this.clearFailedInspections()) {
          this.inFlightModels = undefined;
          this.events.emit("codexhost/harness-inspection-changed");
        }
      }
    });
  }
  enableFeaturedAcp(enabled = true): void {
    this.includeFeaturedAcp = enabled;
  }

  close(): void {
    this.closed = true;
    for (const id of this.modelRecoveries.keys()) this.cancelModelRecovery(id);
    this.stop?.();
  }
  hasFreshList(): boolean {
    return this.plugins !== undefined;
  }
  hasResolvedCurrentList(): boolean {
    return this.pluginsResolvedGeneration === this.pluginsGeneration;
  }
  currentGeneration(): number {
    return this.pluginsGeneration;
  }
  async list(): Promise<HarnessPluginDescriptor[]> {
    if (this.plugins) return this.plugins;
    const generation = this.pluginsGeneration;
    this.pluginsEpoch = this.currentEpoch?.() ?? this.lastHelloEpoch;
    const plugins = this.host
      .request("codexhost/harness/plugins/list", {})
      .then((value) => {
        const filtered = harnessPluginListResultSchema
          .parse(value)
          .plugins.filter(
            (plugin) =>
              plugin.kind !== "usage" &&
              (this.restrictTo === undefined ||
                this.restrictTo.has(plugin.id) ||
                (this.restrictTo.has(GENERIC_ACP_FACTORY_ID) &&
                  plugin.id.startsWith(CUSTOM_ACP_ID_PREFIX))),
          );
        if (generation === this.pluginsGeneration) {
          this.lastPlugins = filtered;
          this.pluginsResolvedGeneration = generation;
        }
        return filtered;
      })
      .catch((error: unknown) => {
        if (this.plugins === plugins) {
          this.plugins = undefined;
          this.pluginsEpoch = undefined;
        }
        throw error;
      });
    this.plugins = plugins;
    return plugins;
  }
  cachedList(): HarnessPluginDescriptor[] | undefined {
    return this.lastPlugins;
  }
  private invalidate(id: string, preserve?: Promise<HarnessInspection>): void {
    this.cancelModelRecovery(id);
    let invalidatedAny = false;
    for (const [key, inspection] of this.inspections) {
      if (inspection !== preserve && JSON.parse(key)[0] === id) {
        this.inspections.delete(key);
        this.resolvedInspections.delete(key);
        this.timedOutInspections.delete(inspection);
        invalidatedAny = true;
      }
    }
    if (invalidatedAny || !preserve) {
      this.invalidationGenerations.set(id, (this.invalidationGenerations.get(id) ?? 0) + 1);
    }
    for (const key of this.settledTimedOutInspections.keys()) {
      if (JSON.parse(key)[0] === id) this.settledTimedOutInspections.delete(key);
    }
  }

  /** Clears settled non-ready cwd inspections so a recovered Harness stops serving stale failures. */
  private clearFailedCwdInspections(id: string, globalKey: string): void {
    let cleared = false;
    for (const [entryKey, entryResult] of this.resolvedInspections) {
      if (entryKey === globalKey || entryResult.status === "ready") continue;
      if (JSON.parse(entryKey)[0] !== id) continue;
      const inspection = this.inspections.get(entryKey);
      this.inspections.delete(entryKey);
      this.resolvedInspections.delete(entryKey);
      if (inspection) this.timedOutInspections.delete(inspection);
      cleared = true;
    }
    if (cleared) {
      this.invalidationGenerations.set(id, (this.invalidationGenerations.get(id) ?? 0) + 1);
    }
  }

  /** Clears failed or timed-out caches on same-epoch reconnect while keeping ready and notInstalled entries warm. */
  private clearFailedInspections(): boolean {
    const clearedIds = new Set<string>();
    for (const [key, result] of this.resolvedInspections) {
      if (result.status === "ready" || result.status === "notInstalled") continue;
      const inspection = this.inspections.get(key);
      this.inspections.delete(key);
      this.resolvedInspections.delete(key);
      if (inspection) this.timedOutInspections.delete(inspection);
      clearedIds.add(JSON.parse(key)[0] as string);
    }
    for (const [key, inspection] of this.inspections) {
      if (!this.timedOutInspections.has(inspection)) continue;
      this.inspections.delete(key);
      this.timedOutInspections.delete(inspection);
      clearedIds.add(JSON.parse(key)[0] as string);
    }
    for (const [key, result] of this.settledTimedOutInspections) {
      if (result.status === "ready" || result.status === "notInstalled") continue;
      this.settledTimedOutInspections.delete(key);
      clearedIds.add(JSON.parse(key)[0] as string);
    }
    for (const id of clearedIds) {
      this.cancelModelRecovery(id);
      this.invalidationGenerations.set(id, (this.invalidationGenerations.get(id) ?? 0) + 1);
    }
    return clearedIds.size > 0;
  }

  private cancelModelRecovery(id: string): void {
    clearTimeout(this.modelRecoveries.get(id)?.timer);
    this.modelRecoveries.delete(id);
  }

  /** Decides how a completed catalog inspection can recover when it is not ready. */
  private recordModelFailure(id: string, key: string, result: HarnessInspection): void {
    if (result.status === "ready" || result.status === "notInstalled") return;
    if (isTransientModelFailure(result)) {
      const recovery: ModelInspectionRecovery = {};
      this.modelRecoveries.set(id, recovery);
      this.scheduleModelRecovery(id, key, recovery);
      return;
    }
    // Sign-in, configuration, and credential authorization failures need user
    // action, so they are not retried in the background. They still expire: a
    // later lookup after the cooldown re-inspects, because the native CLI can
    // recover on its own (for example a silent credential refresh after the
    // network changes) without any action inside CodexHost.
    this.cancelModelRecovery(id);
    this.modelRecoveries.set(id, { retryAfter: Date.now() + MODEL_RECOVERY_COOLDOWN_MS });
  }

  private scheduleModelRecovery(
    id: string,
    key: string,
    recovery: ModelInspectionRecovery,
    attempt = 0,
  ): void {
    const delay = MODEL_RECOVERY_DELAYS_MS[attempt];
    if (delay === undefined) {
      // After a sustained failure, only a later lookup can start a new round.
      recovery.retryAfter = Date.now() + MODEL_RECOVERY_COOLDOWN_MS;
      return;
    }
    recovery.timer = setTimeout(() => {
      void this.retryModelInspection(id, key, recovery, attempt);
    }, delay).unref();
  }

  private async retryModelInspection(
    id: string,
    key: string,
    recovery: ModelInspectionRecovery,
    attempt: number,
  ): Promise<void> {
    if (this.modelRecoveries.get(id) !== recovery) return;
    // Keep the last result readable while probing. A normal Host probe shares
    // in-flight work without requesting credential access or invalidating cwd caches.
    const result = await this.host
      .request("codexhost/harness/inspect", { harnessId: id })
      .then((value) => harnessInspectionSchema.parse(value))
      .catch(() => undefined);
    if (this.modelRecoveries.get(id) !== recovery) return;
    if (result === undefined || isTransientModelFailure(result)) {
      this.scheduleModelRecovery(id, key, recovery, attempt + 1);
      return;
    }
    this.cancelModelRecovery(id);
    this.inspections.set(key, Promise.resolve(result));
    this.resolvedInspections.set(key, result);
    this.inFlightModels = undefined;
    this.recordModelFailure(id, key, result);
    this.events.emit("codexhost/harness-inspection-changed");
  }
  inspectPreferWarmed(
    id: string,
    cwd?: string,
  ): { inspection: Promise<HarnessInspection>; recalibrate?: Promise<HarnessInspection> } {
    const exactKey = JSON.stringify([id, cwd]);
    if (!cwd || this.resolvedInspections.has(exactKey)) {
      return { inspection: this.inspect(id, cwd) };
    }
    const warmed = this.resolvedInspections.get(JSON.stringify([id, undefined]));
    if (warmed?.status === "ready") {
      const recalibrate = this.inspect(id, cwd);
      void recalibrate.catch(() => undefined);
      return { inspection: Promise.resolve(warmed), recalibrate };
    }
    return { inspection: this.inspect(id, cwd) };
  }
  inspect(
    id: string,
    cwd?: string,
    refresh: boolean | "re-detect" = false,
  ): Promise<HarnessInspection> {
    const key = JSON.stringify([id, cwd]);
    const retryCredentials = refresh === "re-detect";
    let cooldownExpired = false;
    if (refresh) {
      const pending = this.pendingRefreshes.get(id);
      if (pending && this.inspections.get(key) === pending.inspection) {
        if (!retryCredentials || pending.retryCredentials) return pending.inspection;
        return Promise.allSettled([pending.inspection]).then(() => this.inspect(id, cwd, refresh));
      }
      this.invalidate(id);
    } else if (
      cwd === undefined &&
      (this.modelRecoveries.get(id)?.retryAfter ?? Infinity) <= Date.now()
    ) {
      this.cancelModelRecovery(id);
      this.inspections.delete(key);
      this.resolvedInspections.delete(key);
      cooldownExpired = true;
    }
    let inspection = this.inspections.get(key);
    if (!inspection) {
      const params = {
        harnessId: id,
        ...(cwd ? { cwd } : {}),
        ...(refresh ? { refresh: true } : {}),
      };
      const request = retryCredentials
        ? this.host
            .request("codexhost/harness/inspect", { ...params, credentialAccess: "retry" })
            .catch((error: unknown) => {
              // A preview can reuse an older shared Host. Retry only a rejected parameter, not an uncertain result.
              if (!(
                error instanceof RpcError &&
                error.code === "host/rejected" &&
                (error.details as { hostCode?: unknown }).hostCode === -32602
              ))
                throw error;
              return this.host.request("codexhost/harness/inspect", params);
            })
        : this.host.request("codexhost/harness/inspect", params);
      inspection = request
        .then((value) => {
          const result = harnessInspectionSchema.parse(value);
          if (
            id === "codex" &&
            result.status !== "ready" &&
            this.inspections.get(key) === inspection
          ) {
            this.inspections.delete(key);
            this.resolvedInspections.delete(key);
          } else if (this.inspections.get(key) === inspection) {
            this.resolvedInspections.set(key, result);
            if (cwd === undefined && id !== "codex" && !this.closed) {
              this.recordModelFailure(id, key, result);
              // A lookup after the cooldown recovered a previously failed Harness:
              // tell other open selectors to re-read the catalog.
              if (cooldownExpired && result.status === "ready") {
                this.clearFailedCwdInspections(id, key);
                this.events.emit("codexhost/harness-inspection-changed");
              }
            }
          }
          return result;
        })
        .catch((error: unknown) => {
          if (this.inspections.get(key) === inspection) {
            this.inspections.delete(key);
            this.resolvedInspections.delete(key);
          }
          throw error;
        });
      if (refresh) {
        inspection = inspection.finally(() => {
          if (this.pendingRefreshes.get(id)?.inspection === inspection)
            this.pendingRefreshes.delete(id);
        });
        this.pendingRefreshes.set(id, { inspection, notified: false, retryCredentials });
      }
      this.inspections.set(key, inspection);
    }
    return inspection;
  }
  async models(
    refresh = false,
    harnessId?: string,
    preferences?: Promise<HarnessPreferenceSnapshot | undefined>,
    projectHarnessId?: string,
  ) {
    if (!refresh) {
      // A notification during a batch may invalidate one of its earlier results.
      await Promise.allSettled(this.refreshing.values());
      if (preferences === undefined && projectHarnessId === undefined) {
        const generation = this.pluginsGeneration;
        if (this.inFlightModels?.generation === generation) {
          return this.inFlightModels.promise;
        }
        const operation = this.readModels(false, undefined, undefined, undefined).finally(() => {
          if (this.inFlightModels?.promise === operation) {
            this.inFlightModels = undefined;
          }
        });
        this.inFlightModels = { generation, promise: operation };
        return operation;
      }
      return this.readModels(false, undefined, preferences, projectHarnessId);
    }
    this.inFlightModels = undefined;
    const pending = this.refreshing.get(harnessId);
    if (pending) return pending;
    const operation = this.readModels(true, harnessId).finally(() => {
      if (this.refreshing.get(harnessId) === operation) this.refreshing.delete(harnessId);
    });
    this.refreshing.set(harnessId, operation);
    return operation;
  }
  async sessionModels(
    harnessId: string,
    sessionCatalog: HarnessModelCatalog,
    preferredModel?: HarnessModelRef,
    refresh = false,
    refreshHarnessId?: string,
  ) {
    if (sessionCatalog.models.length === 0) return this.models(refresh, refreshHarnessId);
    const name = await this.name(harnessId).catch(() => harnessId);
    const sessionGroup = groupOf(harnessId, name, { catalog: sessionCatalog });
    const ref = preferredModel ?? sessionCatalog.defaultModel ?? sessionCatalog.models[0]?.ref;
    const preferredModelKey = preferredModel ? harnessModelRefKey(preferredModel) : undefined;
    const sessionSelection: ModelSelection = {
      provider: harnessId,
      model: ref ? harnessModelRefKey(ref) : sessionGroup.models[0]!.id,
    };
    let base: Awaited<ReturnType<ChHarnessCatalog["models"]>> | undefined;
    try {
      base = await this.models(refresh, refreshHarnessId);
    } catch (error) {
      if (!(error instanceof RpcError && error.code === "host/no-harness")) throw error;
    }
    if (!base) {
      const catalog = withHarnessDisplayOrder(
        {
          default: sessionSelection,
          groups: [sessionGroup],
          routableProviders: [harnessId],
          failures: [],
          notInstalled: [],
        },
        await this.displayEntries(),
      );
      return this.preferences
        ? this.preferences.decorate({ ...catalog, default: sessionSelection })
        : catalog;
    }
    const refreshedThisHarness =
      refresh && (refreshHarnessId === undefined || refreshHarnessId === harnessId);
    const confirmedSessionThinkingIds = new Set(
      sessionCatalog.models
        .filter(
          (model) =>
            model.supportedThinkingOptionIds !== undefined ||
            (sessionCatalog.thinkingOptionsScope !== "activeModel" &&
              sessionCatalog.thinkingOptions.length > 0),
        )
        .map((model) => harnessModelRefKey(model.ref)),
    );
    const existingIndex = base.groups.findIndex((group) => group.id === harnessId);
    const existingGroup = existingIndex >= 0 ? base.groups[existingIndex] : undefined;
    const resolvedGroup =
      refreshedThisHarness && existingGroup && existingGroup.models.length > 0
        ? mergeSessionModelGroup(
            existingGroup,
            sessionGroup,
            preferredModelKey,
            confirmedSessionThinkingIds,
          )
        : sessionGroup;
    const groups =
      existingIndex >= 0
        ? base.groups.map((group, index) => (index === existingIndex ? resolvedGroup : group))
        : [...base.groups, resolvedGroup];
    const failures = base.failures.filter((failure) => failure.id !== harnessId);
    const notInstalled = base.notInstalled.filter((item) => item.id !== harnessId);
    const defaultSelection = base.default ?? sessionSelection;
    const ordered = withHarnessDisplayOrder(
      {
        ...base,
        default: defaultSelection,
        groups,
        routableProviders: groups.map((group) => group.id),
        failures,
        notInstalled,
      },
      await this.displayEntries(),
    );
    const result = {
      ...ordered,
      routableProviders: ordered.groups.map((group) => group.id),
    };
    if (this.preferences && !base.default) {
      return this.preferences.decorate({ ...result, default: defaultSelection });
    }
    return result;
  }
  private async inspectForModels(
    id: string,
    name: string,
    refresh: boolean | "re-detect",
  ): Promise<HarnessInspection | undefined> {
    const key = JSON.stringify([id, undefined]);
    if (!refresh) {
      const settled = this.settledTimedOutInspections.get(key);
      if (settled !== undefined) {
        this.settledTimedOutInspections.delete(key);
        return settled;
      }
    } else {
      this.settledTimedOutInspections.delete(key);
    }
    const pending = this.inspect(id, undefined, refresh);
    const timedOutInspection = (): HarnessInspection => ({
      status: "unavailable",
      error: {
        code: "internalError",
        message: `${name} model inspection timed out.`,
        retryable: true,
      },
    });
    const failedInspection = (error: unknown): HarnessInspection => ({
      status: "unavailable",
      error: {
        code: "internalError",
        message:
          error instanceof Error && error.message
            ? error.message
            : `${name} model inspection failed.`,
        retryable: true,
      },
    });
    if (this.timedOutInspections.has(pending)) {
      return timedOutInspection();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = refresh ? this.modelRefreshTimeoutMs : this.modelInspectTimeoutMs;
    try {
      const outcome = await Promise.race([
        pending,
        new Promise<typeof INSPECT_TIMED_OUT>((resolve) => {
          timer = setTimeout(() => resolve(INSPECT_TIMED_OUT), timeoutMs);
        }),
      ]);
      if (outcome !== INSPECT_TIMED_OUT) return outcome;
    } catch (error: unknown) {
      return failedInspection(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    // An invalidation during the wait already retired this inspection. Do not
    // attach a late result to the new generation, even if it has no entry yet.
    if (this.inspections.get(key) === pending && !this.timedOutInspections.has(pending)) {
      const pluginsGeneration = this.pluginsGeneration;
      const invalidationGeneration = this.invalidationGenerations.get(id) ?? 0;
      const isCurrentUnreplaced = () =>
        !this.closed &&
        !this.inspections.has(key) &&
        pluginsGeneration === this.pluginsGeneration &&
        invalidationGeneration === (this.invalidationGenerations.get(id) ?? 0);
      this.timedOutInspections.add(pending);
      void pending.then(
        (outcome) => {
          this.timedOutInspections.delete(pending);
          if (
            !this.closed &&
            (this.inspections.get(key) === pending || (id === "codex" && isCurrentUnreplaced()))
          ) {
            if (id === "codex" && outcome.status !== "ready") {
              this.settledTimedOutInspections.set(key, outcome);
            }
            this.events.emit("codexhost/harness-inspection-changed");
          }
        },
        (error: unknown) => {
          this.timedOutInspections.delete(pending);
          if (id === "codex" && isCurrentUnreplaced()) {
            this.settledTimedOutInspections.set(key, failedInspection(error));
            this.events.emit("codexhost/harness-inspection-changed");
          }
        },
      );
    }
    return timedOutInspection();
  }
  private async readModels(
    refresh: boolean,
    harnessId?: string,
    preferences?: Promise<HarnessPreferenceSnapshot | undefined>,
    projectHarnessId?: string,
    remainingRetries = 3,
  ): Promise<Awaited<ReturnType<ChHarnessCatalog["buildModels"]>>> {
    const generation = this.pluginsGeneration;
    let refreshPending = refresh;
    try {
      const plugins = await this.list();
      if (generation === this.pluginsGeneration) {
        refreshPending =
          refresh &&
          harnessId !== undefined &&
          harnessId !== "codex" &&
          !plugins.some(({ id }) => id === harnessId);
        const result = await this.buildModels(
          plugins,
          refresh,
          harnessId,
          preferences,
          projectHarnessId,
        );
        if (generation === this.pluginsGeneration) return result;
      }
    } catch (error) {
      if (generation === this.pluginsGeneration) throw error;
    }
    if (remainingRetries === 0) {
      throw new RpcError("host/no-harness", "Harness directory kept changing. Retry the request.", {
        retryable: true,
      });
    }
    return this.readModels(
      refreshPending,
      harnessId,
      preferences,
      projectHarnessId,
      remainingRetries - 1,
    );
  }

  private async buildModels(
    plugins: HarnessPluginDescriptor[],
    refresh: boolean,
    harnessId?: string,
    preferences?: Promise<HarnessPreferenceSnapshot | undefined>,
    projectHarnessId?: string,
  ) {
    const shouldRefresh = (id: string) => refresh && (harnessId === undefined || harnessId === id);
    const pluginsPromise = Promise.all(
      plugins.map(async ({ id, name, links }) => ({
        id,
        name,
        links,
        inspection: await this.inspectForModels(
          id,
          name,
          refresh && id === harnessId ? "re-detect" : shouldRefresh(id),
        ),
      })),
    );
    const codexPromise =
      this.restrictTo === undefined || this.restrictTo.has("codex")
        ? this.inspectForModels("codex", "Codex", shouldRefresh("codex"))
        : Promise.resolve(undefined);
    const [pluginValues, codexInspection] = await Promise.all([pluginsPromise, codexPromise]);
    const values = pluginValues.filter(
      (
        value,
      ): value is {
        id: HarnessPluginDescriptor["id"];
        name: string;
        links: HarnessPluginDescriptor["links"];
        inspection: HarnessInspection;
      } => value.inspection !== undefined,
    );
    if (codexInspection) {
      values.unshift({
        id: harnessIdSchema.parse("codex"),
        name: "Codex",
        links: undefined,
        inspection: codexInspection,
      });
    }
    // A replacement may have finished while this batch was waiting on an
    // older inspection or another Harness. Reuse only the current global result.
    for (const value of values) {
      const current = this.resolvedInspections.get(JSON.stringify([value.id, undefined]));
      if (current) value.inspection = current;
    }
    const groups = values.flatMap(({ id, name, inspection }) =>
      inspection.status === "ready"
        ? [groupOf(id, name, inspection as Inspection & { status: "ready" })]
        : [],
    );
    const ready = values.filter(
      (value) => value.inspection.status === "ready" && value.inspection.catalog.models.length,
    );
    const projectHarness = ready.find((value) => value.id === projectHarnessId);
    const first = projectHarness ?? ready[0];
    const failures = values.flatMap(({ id, name, inspection }) => {
      if (inspection.status === "ready" || inspection.status === "notInstalled") return [];
      const setupReason = setupReasonOf(inspection.error.code);
      return [
        {
          id,
          name,
          message: inspection.error.message,
          ...(setupReason ? { setupReason } : {}),
          ...(inspection.error.code === "credentialAccessRequired"
            ? { credentialAccessRequired: true as const }
            : {}),
        },
      ];
    });
    const notInstalled = values.flatMap(({ id, name, links, inspection }) => {
      if (inspection.status !== "notInstalled") return [];
      const installUrl = links?.installation ?? links?.documentation ?? links?.website;
      return [{ id, name, ...(installUrl ? { installUrl } : {}) }];
    });
    if (
      this.includeFeaturedAcp &&
      (this.restrictTo === undefined || this.restrictTo.has(GENERIC_ACP_FACTORY_ID))
    ) {
      const seenIds = new Set<string>([
        ...groups.map((item) => item.id),
        ...failures.map((item) => item.id),
        ...notInstalled.map((item) => item.id),
      ]);
      for (const featured of FEATURED_ACP_REGISTRY_AGENTS) {
        if (seenIds.has(featured.harnessId)) continue;
        // Omit installUrl so clicking "+" in the Harness picker routes through
        // openConnections(featured.harnessId) into the in-app ACP install confirmation.
        notInstalled.push({
          id: featured.harnessId,
          name: featured.name,
        });
      }
    }
    let selection: ModelSelection | undefined;
    if (first?.inspection.status === "ready") {
      const { defaultModel, models } = first.inspection.catalog;
      const ref = defaultModel ?? models[0]?.ref;
      if (ref) selection = { provider: first.id, model: harnessModelRefKey(ref) };
    }
    // Keep login, configuration, and authorization actions reachable even with no routable Harness.
    if (!selection && !failures.some((failure) => failure.setupReason)) {
      const detail = failures.map((failure) => `${failure.name}: ${failure.message}`).join("; ");
      throw new RpcError("host/no-harness", detail || "CH has no ready session Harness.");
    }
    const catalog = withHarnessDisplayOrder(
      {
        ...(selection ? { default: selection } : {}),
        groups,
        routableProviders: groups.map((group) => group.id),
        failures,
        notInstalled,
      },
      await this.displayEntries(),
    );
    return this.preferences && selection
      ? this.preferences.decorate(
          { ...catalog, default: selection },
          preferences,
          projectHarness?.id,
        )
      : catalog;
  }
  async name(id: string): Promise<string> {
    if (id === "codex") return "Codex";
    return (await this.list()).find((plugin) => plugin.id === id)?.name ?? id;
  }
  async icon(id: string): Promise<{ body: Buffer; contentType: string } | undefined> {
    const value = (await this.list()).find((plugin) => plugin.id === id)?.icon;
    return parsePluginIconDataUrl(value) ?? featuredAcpIcon(id);
  }
  cachedIcon(id: string): { body: Buffer; contentType: string } | undefined {
    const value = this.lastPlugins?.find((plugin) => plugin.id === id)?.icon;
    return parsePluginIconDataUrl(value) ?? featuredAcpIcon(id);
  }
}

function featuredAcpIcon(id: string): { body: Buffer; contentType: string } | undefined {
  const featured = featuredAcpRegistryAgentByHarnessId(id);
  if (!featured) return undefined;
  const svg = renderFeaturedAcpSvg(featured);
  return svg ? { body: Buffer.from(svg, "utf8"), contentType: "image/svg+xml" } : undefined;
}

function parsePluginIconDataUrl(
  value: string | undefined,
): { body: Buffer; contentType: string } | undefined {
  if (!value) return undefined;
  const match = /^data:(image\/(?:png|jpeg|webp|svg\+xml));base64,(.+)$/u.exec(value);
  return match?.[1] && match[2]
    ? { body: Buffer.from(match[2], "base64"), contentType: match[1] }
    : undefined;
}
