import {
  jsonObjectSchema,
  type JsonObject,
  type ThreadUsageSubagentRollup,
} from "@codexhost/shared-contracts";
import { parseHostUsage, type HostUsage, type HostUsageRequest } from "@codexhost/harness-adapter";
import type { HarnessSessionUsageCapability } from "@codexhost/harness-adapter/plugin";
import type { UsageMeasurementsStore } from "./usage-measurements-store.js";
import { UsageMeter } from "@codexhost/session-runtime/usage-metering";
import type { ModelPriceCatalog } from "./model-prices.js";
import {
  buildThreadUsageSubagentRollup,
  type ThreadSubagentRollupNodeInput,
} from "./usage-subagent-rollup.js";

interface State {
  provider: HarnessSessionUsageCapability;
  meter: UsageMeter;
  live: HostUsage | null;
  history: HostUsage | null;
  revision: number;
  activeTurnId: string | null;
  /** The active Turn whose live usage was last observed. */
  liveObservedTurnId: string | null;
  /** Monotonic revision for live usage observations in the active Turn. */
  liveUsageRevision: number;
  /** The active Turn whose current history phase was last reconciled. */
  activeHistoryRefreshTurnId: string | null;
  /** Live usage revision included in that reconciliation, or null when absent. */
  activeHistoryRefreshLiveRevision: number | null;
}

const MAX_OBSERVED_SESSION_STATES = 128;

/** Generic read-only bridge. Native protocol and storage formats remain plugin-owned. */
export class ObservedSessionUsage {
  readonly #states = new Map<string, State>();
  readonly #pending = new Map<string, Promise<boolean>>();
  readonly #invalidated = new Set<string>();
  readonly #abort = new AbortController();
  #initializeParams: JsonObject | null = null;
  constructor(
    private readonly providers: () => readonly HarnessSessionUsageCapability[],
    private readonly prices: ModelPriceCatalog,
    private readonly diagnose: (error: unknown) => void,
    private readonly measurements?: UsageMeasurementsStore,
  ) {}

  initialized(params: JsonObject): void {
    this.#initializeParams = params;
    for (const state of this.#states.values()) {
      state.meter.resetTurnTiming();
      state.activeTurnId = null;
      state.liveObservedTurnId = null;
      state.activeHistoryRefreshTurnId = null;
      state.activeHistoryRefreshLiveRevision = null;
    }
    for (const provider of this.providers()) {
      try {
        provider.reset?.();
      } catch (error) {
        this.diagnose(error);
      }
    }
  }

  requestOptions(method: string, params: JsonObject): JsonObject | null {
    if (this.#abort.signal.aborted) return null;
    let result: JsonObject | null = null;
    for (const provider of this.providers()) {
      try {
        const patch = provider.requestOptions?.({
          method,
          params,
          initializeParams: this.#initializeParams,
        });
        if (patch) result = Object.assign(result ?? {}, jsonObjectSchema.parse(patch));
      } catch (error) {
        this.diagnose(error);
      }
    }
    return result;
  }

  shouldForwardNotification(message: unknown): boolean {
    if (this.#abort.signal.aborted) return true;
    for (const provider of this.providers()) {
      try {
        if (provider.shouldForwardNotification?.(message) === false) return false;
      } catch (error) {
        this.diagnose(error);
      }
    }
    return true;
  }

  observe(message: unknown, now = Date.now()): string[] {
    if (this.#abort.signal.aborted) return [];
    const changed = new Set<string>();
    for (const provider of this.providers()) {
      try {
        const observation = provider.observe(message, now);
        if (!observation) continue;
        const state = this.#state(observation.sessionId, provider);
        if (state.provider !== provider) continue;
        if (observation.usage) {
          state.live = parseHostUsage(observation.usage);
          state.revision++;
          state.liveUsageRevision++;
          state.liveObservedTurnId = state.activeTurnId;
        }
        const turn = observation.turn;
        if (turn?.phase === "started" && state.activeTurnId !== turn.id) {
          state.meter.resetTurnTiming();
          state.meter.turnStarted(turn.id, now);
          state.activeTurnId = turn.id;
          state.revision++;
          state.liveObservedTurnId = null;
          state.activeHistoryRefreshTurnId = null;
          state.activeHistoryRefreshLiveRevision = null;
        }
        const timing = observation.requestTiming;
        const measured = timing && state.meter.recordOutputTiming(timing, timing.turnId);
        if (measured) state.revision++;
        if (
          measured &&
          timing &&
          provider.measurementScope &&
          state.meter.outputTimingTurnId === timing.turnId
        ) {
          const outputTokensPerSecond = state.meter.measurements().outputTokensPerSecond;
          if (outputTokensPerSecond !== undefined)
            this.measurements?.record(
              provider.measurementScope,
              observation.sessionId,
              timing.turnId,
              now,
              {
                outputTokensPerSecond,
                outputTimings: state.meter.measurementSnapshot().outputTimings,
              },
            );
        }
        if (observation.timingUnavailable) {
          state.meter.invalidateOutputTiming(observation.timingUnavailable.turnId);
          state.revision++;
        }
        if (turn?.phase === "completed") {
          const completedActiveTurn = state.activeTurnId === turn.id;
          state.meter.turnCompleted(turn.id);
          if (completedActiveTurn) {
            state.activeTurnId = null;
            state.revision++;
          }
          if (provider.measurementScope)
            void this.measurements?.flush(provider.measurementScope, observation.sessionId);
        }
        const firstOutput = turn?.phase === "output" && state.meter.outputObserved(turn.id, now);
        if (firstOutput) state.revision++;
        if (firstOutput && turn && provider.measurementScope) {
          const timeToFirstOutputMs = state.meter.measurements().timeToFirstOutputMs;
          if (timeToFirstOutputMs !== undefined)
            this.measurements?.record(
              provider.measurementScope,
              observation.sessionId,
              turn.id,
              now,
              { timeToFirstOutputMs },
            );
        }
        if (
          observation.usage ||
          firstOutput ||
          timing ||
          observation.timingUnavailable ||
          turn?.phase === "started" ||
          turn?.phase === "completed"
        )
          changed.add(observation.sessionId);
      } catch (error) {
        this.diagnose(error);
      }
    }
    return [...changed];
  }

  invalidateLive(sessionId: string): void {
    const state = this.#states.get(sessionId);
    if (state) {
      state.live = null;
      state.history = null;
      state.revision++;
      state.liveObservedTurnId = null;
      state.activeHistoryRefreshTurnId = null;
      state.activeHistoryRefreshLiveRevision = null;
    }
    if (this.#pending.has(sessionId)) this.#invalidated.add(sessionId);
  }

  ancestorSessionIds(sessionId: string): string[] {
    if (this.#abort.signal.aborted) return [];
    const ancestors = new Set<string>();
    for (const provider of this.providers()) {
      try {
        for (const ancestor of provider.ancestorSessionIds?.(sessionId) ?? []) {
          if (ancestor && ancestor !== sessionId) ancestors.add(ancestor);
        }
      } catch (error) {
        this.diagnose(error);
      }
    }
    return [...ancestors];
  }

  async read(sessionId: string): Promise<HostUsage | null> {
    if (this.#abort.signal.aborted) return null;
    const existing = this.#states.get(sessionId);
    const activeTurn = existing?.activeTurnId;
    const liveSeenDuringActiveTurn =
      existing !== undefined && activeTurn !== null && existing.liveObservedTurnId === activeTurn;
    const canUseLiveDuringActiveTurn =
      existing !== undefined &&
      activeTurn !== null &&
      existing.activeHistoryRefreshTurnId === activeTurn &&
      liveSeenDuringActiveTurn &&
      existing.activeHistoryRefreshLiveRevision === existing.liveUsageRevision;
    if (!canUseLiveDuringActiveTurn) {
      let pending = this.#pending.get(sessionId);
      if (!pending) {
        pending = this.#refreshUntilCurrent(sessionId);
        this.#pending.set(sessionId, pending);
      }
      const refreshedCurrent = await pending;
      const refreshed = this.#states.get(sessionId);
      if (
        refreshedCurrent &&
        refreshed &&
        activeTurn !== null &&
        refreshed.activeTurnId === activeTurn
      ) {
        refreshed.activeHistoryRefreshTurnId = activeTurn;
        refreshed.activeHistoryRefreshLiveRevision =
          refreshed.liveObservedTurnId === activeTurn ? refreshed.liveUsageRevision : null;
      }
    }
    const state = this.#states.get(sessionId);
    if (!state || this.#abort.signal.aborted) return null;
    const native = state.live ?? state.history;
    const result = state.meter.derive(native, await this.prices.lookup());
    if (result?.unpricedModels?.length) this.prices.missing();
    return result;
  }

  async readSnapshot(sessionId: string): Promise<{
    readonly usage: HostUsage | null;
    readonly requests: readonly HostUsageRequest[];
    readonly complete: boolean;
  }> {
    const usage = await this.read(sessionId);
    const state = this.#states.get(sessionId);
    if (!state || this.#abort.signal.aborted) return { usage: null, requests: [], complete: false };
    const snapshot = state.meter.snapshotRequests();
    return {
      usage,
      requests: snapshot.requests,
      complete: snapshot.complete,
    };
  }

  async readNativeSubagents(sessionId: string): Promise<ThreadSubagentRollupNodeInput[]> {
    if (this.#abort.signal.aborted) return [];
    const state = this.#states.get(sessionId);
    const descendants: ThreadSubagentRollupNodeInput[] = [];
    const seen = new Set<string>([sessionId]);
    const providers = state ? [state.provider] : [...this.providers()];
    for (const provider of providers) {
      if (typeof provider.readSubagents !== "function") continue;
      try {
        const subagents = await provider.readSubagents(sessionId, this.#abort.signal);
        if (this.#abort.signal.aborted) return [];
        for (const sub of subagents) {
          if (seen.has(sub.sessionId)) continue;
          seen.add(sub.sessionId);
          descendants.push({
            threadId: sub.sessionId,
            parentThreadId: sub.parentSessionId,
            depth: sub.depth,
            ...(sub.title ? { title: sub.title } : {}),
            requests: sub.requests,
            complete: sub.complete,
            ...(sub.truncated ? { truncated: true } : {}),
          });
        }
        if (subagents.length > 0) break;
      } catch (error) {
        if (!this.#abort.signal.aborted) this.diagnose(error);
      }
    }
    return descendants;
  }

  async readWithSubagents(
    sessionId: string,
    includeSubagents: boolean,
    readExtraDescendants?: (
      seenThreadIds: ReadonlySet<string>,
      discoveredNative: readonly ThreadSubagentRollupNodeInput[],
    ) => Promise<readonly ThreadSubagentRollupNodeInput[]>,
  ): Promise<{
    readonly usage: HostUsage | null;
    readonly subagentRollup?: ThreadUsageSubagentRollup;
  }> {
    const usage = await this.read(sessionId);
    if (!includeSubagents || this.#abort.signal.aborted) return { usage };
    const state = this.#states.get(sessionId);
    const prices = await this.prices.lookup();

    const descendants = await this.readNativeSubagents(sessionId);
    if (this.#abort.signal.aborted) return { usage };
    const seen = new Set<string>([sessionId, ...descendants.map((sub) => sub.threadId)]);
    if (readExtraDescendants) {
      try {
        const extra = await readExtraDescendants(seen, descendants);
        for (const sub of extra) {
          if (seen.has(sub.threadId)) continue;
          seen.add(sub.threadId);
          descendants.push(sub);
        }
      } catch (error) {
        if (!this.#abort.signal.aborted) this.diagnose(error);
      }
    }
    if (descendants.length === 0) return { usage };

    const selfSnapshot = state?.meter.snapshotRequests() ?? {
      requests: [],
      complete: false,
      metered: false,
    };
    const subagentRollup = buildThreadUsageSubagentRollup({
      selfRequests: selfSnapshot.requests,
      selfComplete: selfSnapshot.complete,
      selfUsage: usage,
      descendants,
      prices,
    });
    if (subagentRollup?.unpricedModels?.length) this.prices.missing();
    return subagentRollup ? { usage, subagentRollup } : { usage };
  }

  async #refreshUntilCurrent(sessionId: string): Promise<boolean> {
    let current = false;
    try {
      do {
        current = await this.#refresh(sessionId);
      } while (this.#invalidated.delete(sessionId) && !this.#abort.signal.aborted);
      return current;
    } finally {
      this.#pending.delete(sessionId);
    }
  }

  async #refresh(sessionId: string): Promise<boolean> {
    const existing = this.#states.get(sessionId);
    const activeTurnId = existing?.activeTurnId ?? null;
    for (const provider of existing ? [existing.provider] : this.providers()) {
      const revision = existing?.revision ?? 0;
      try {
        const history = await provider.read(sessionId, this.#abort.signal);
        if (this.#abort.signal.aborted || this.#invalidated.has(sessionId)) return false;
        if (!history) {
          if (existing?.meter.metered) existing.meter.recordHistory(false);
          continue;
        }
        const parsedHistoryUsage = history.usage ? parseHostUsage(history.usage) : null;
        const state = this.#state(sessionId, provider);
        state.history = parsedHistoryUsage;
        state.meter.replaceHistory(
          history.requests,
          history.complete && state.revision === revision,
        );
        if (history.retainedTurnIds) {
          const retained = new Set(history.retainedTurnIds);
          if (state.activeTurnId) retained.add(state.activeTurnId);
          if (history.complete && state.revision === revision)
            state.meter.retainMeasurements(retained);
          if (provider.measurementScope && this.measurements) {
            const saved = await this.measurements.read(
              provider.measurementScope,
              sessionId,
              retained,
            );
            if (this.#abort.signal.aborted) return false;
            state.meter.restoreOutputTimings(saved.outputTimings ?? []);
            for (const field of ["outputTokensPerSecond", "timeToFirstOutputMs"] as const) {
              const value = saved[field];
              if (value)
                state.meter.restoreMeasurements({ [field]: value.value }, value.turnId, value.at);
            }
          }
        }
        if (history.lastTurnTiming)
          state.meter.restoreMeasurements(
            { timeToFirstOutputMs: history.lastTurnTiming.timeToFirstOutputMs },
            history.lastTurnTiming.turnId,
            history.lastTurnTiming.at,
          );
        return (
          history.complete &&
          (history.usage !== null || history.requests.length > 0) &&
          state.revision === revision &&
          state.activeTurnId === activeTurnId &&
          !this.#invalidated.has(sessionId) &&
          !this.#abort.signal.aborted
        );
      } catch (error) {
        existing?.meter.recordHistory(false);
        if (!this.#abort.signal.aborted) this.diagnose(error);
      }
    }
    return false;
  }

  #state(id: string, provider: HarnessSessionUsageCapability): State {
    let state = this.#states.get(id);
    if (!state) {
      state = {
        provider,
        meter: new UsageMeter(),
        live: null,
        history: null,
        revision: 0,
        activeTurnId: null,
        liveObservedTurnId: null,
        liveUsageRevision: 0,
        activeHistoryRefreshTurnId: null,
        activeHistoryRefreshLiveRevision: null,
      };
      this.#states.set(id, state);
      this.#pruneStates(id);
    } else {
      this.#states.delete(id);
      this.#states.set(id, state);
    }
    return state;
  }

  #pruneStates(protectedId?: string): void {
    if (this.#states.size <= MAX_OBSERVED_SESSION_STATES) return;
    for (const [id, state] of this.#states) {
      if (this.#states.size <= MAX_OBSERVED_SESSION_STATES) break;
      if (id === protectedId || state.activeTurnId !== null || this.#pending.has(id)) continue;
      this.#states.delete(id);
    }
  }

  async close(): Promise<void> {
    this.#abort.abort();
    this.#states.clear();
    await this.measurements?.close();
  }
}
