import {
  mergeUsageOutputTimings,
  type UsageMeasurementsSnapshot,
  type UsageOutputTiming,
} from "@codexhost/shared-contracts";
import {
  hostDerivedUsageFields,
  nativeUsageForPublication,
  parseHostUsage,
  parseHostUsageRequest,
  type HostUsage,
  type HostUsageRequest,
  type HostUsageRequestTiming,
  type HostEvent,
} from "@codexhost/harness-adapter";

export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
}

export interface UsagePriceLookup {
  find(model: string, provider?: string): ModelPrice | null;
}

/** One-hour cache writes use twice the input price unless explicitly overridden. */
export function cacheWrite1hPrice(price: ModelPrice): number {
  return price.cacheWrite1h ?? price.input * 2;
}

const TOKENS_PER_PRICE_UNIT = 1_000_000;

/**
 * In-memory usage metering for one Thread's current HarnessSession. It derives cost,
 * session cache hit rate, time to first output and Turn output speed from the Adapter's
 * request records; it never persists and never rewrites the Adapter's native fields.
 */
export class UsageMeter {
  readonly #requests = new Map<string, HostUsageRequest>();
  /** Set by the first `usage.history`: this Session's cost now comes from Host metering. */
  #metered = false;
  #historyComplete = false;
  #invalidRecord = false;

  #turnId: string | null = null;
  #turnStartedAtMs: number | null = null;
  #turnOutputObserved = false;
  #turnOutputTokens = 0;
  #turnOutputMs = 0;
  #timeToFirstOutputMs: number | undefined;
  #latestRequestLatency:
    { turnId: string; requestStartedAtMs: number; timeToFirstOutputMs: number } | undefined;
  readonly #turnOrder = new Map<string, number>();
  readonly #latencyRequests = new Set<string>();
  #completedTimingTurnId: string | null = null;
  #outputTokensPerSecond: number | undefined;
  #timingUnavailable = false;
  #lastOutputTurnId: string | undefined;
  #lastLatencyTurnId: string | undefined;
  #lastOutputAtMs = -1;
  #lastLatencyAtMs = -1;
  #lastOutputLive = false;
  #lastLatencyLive = false;
  readonly #timedRequests = new Set<string>();
  readonly #outputTimings = new Map<string, UsageOutputTiming>();
  #overflowOutputTimingTokens = 0;
  #overflowOutputTimingMs = 0;

  get metered(): boolean {
    return this.#metered;
  }

  /** Read-only snapshot of recorded requests and completeness for subagent rollup calculations. */
  snapshotRequests(): {
    readonly requests: readonly HostUsageRequest[];
    readonly complete: boolean;
    readonly metered: boolean;
  } {
    return {
      requests: [...this.#requests.values()],
      complete: this.#metered && this.#historyComplete && !this.#invalidRecord,
      metered: this.#metered,
    };
  }

  /** Host-observed Turn timing; returns true when a displayed metric changes. */
  observeTurn(event: HostEvent, nowMs = Date.now()): boolean {
    switch (event.type) {
      case "turn.started":
      case "turn.autonomous.started":
        this.turnStarted(event.turnId, nowMs);
        return false;
      case "item.updated":
        return (event.update.type === "text.append" || event.update.type === "text.replace") &&
          event.update.text.length > 0
          ? this.outputObserved(event.turnId, nowMs)
          : false;
      case "item.started":
      case "item.completed": {
        const item = event.type === "item.started" ? event.item : event.snapshot.item;
        return (item.type === "agentMessage" || item.type === "reasoning") && item.text.length > 0
          ? this.outputObserved(event.turnId, nowMs)
          : false;
      }
      case "turn.completed":
        this.turnCompleted(event.turnId);
        return true;
      default:
        return false;
    }
  }

  /** Records one request; returns false only for a duplicate, which changes nothing. */
  recordRequest(value: unknown, activeTurnId: string | null): boolean {
    let request: HostUsageRequest;
    try {
      request = parseHostUsageRequest(value);
    } catch {
      this.#invalidRecord = true;
      return true;
    }
    if (this.#requests.has(request.requestId)) return false;
    this.#requests.set(request.requestId, request);
    const duration =
      request.startedAtMs !== undefined && request.completedAtMs !== undefined
        ? request.completedAtMs - request.startedAtMs
        : 0;
    if (
      !request.historical &&
      duration > 0 &&
      activeTurnId !== null &&
      activeTurnId === this.#turnId
    ) {
      this.recordOutputTiming(
        {
          requestId: request.requestId,
          outputTokens: request.timedOutputTokens ?? request.outputTokens,
          startedAtMs: request.startedAtMs ?? 0,
          completedAtMs: request.completedAtMs ?? 0,
        },
        activeTurnId,
      );
    }
    return true;
  }

  /** Native timing supplements a live request without changing its billing record. */
  recordRequestTiming(timing: HostUsageRequestTiming, turnId: string): boolean {
    const { requestId, requestStartedAtMs, timeToFirstOutputMs, output } = timing;
    const request = this.#requests.get(requestId);
    if (!request || request.historical || !this.#turnOrder.has(turnId)) return false;
    let latencyChanged = false;
    if (
      requestStartedAtMs !== undefined &&
      [requestStartedAtMs, timeToFirstOutputMs].every(
        (ms) => Number.isSafeInteger(ms) && ms >= 0,
      ) &&
      !this.#latencyRequests.has(requestId)
    ) {
      this.#latencyRequests.add(requestId);
      const latest = this.#latestRequestLatency;
      if (
        !latest ||
        (latest.turnId === turnId
          ? requestStartedAtMs > latest.requestStartedAtMs
          : this.#isLaterTurn(turnId, latest.turnId))
      ) {
        this.#latestRequestLatency = { turnId, requestStartedAtMs, timeToFirstOutputMs };
        latencyChanged = true;
      }
    }
    const measured = output && this.recordOutputTiming({ requestId, ...output }, turnId, true);
    return latencyChanged || measured === true;
  }

  #isLaterTurn(turnId: string, previousTurnId: string): boolean {
    const previous = this.#turnOrder.get(previousTurnId);
    const current = this.#turnOrder.get(turnId);
    return previous !== undefined && current !== undefined && current > previous;
  }

  /** Live timing is independent of history replacement and cannot create billing entries. */
  recordOutputTiming(
    request: {
      requestId: string;
      outputTokens: number;
      startedAtMs: number;
      completedAtMs: number;
    },
    turnId: string,
    supplement = false,
  ): boolean {
    const current = turnId === this.#turnId || turnId === this.#completedTimingTurnId;
    if (
      (!current && !supplement) ||
      (current && (this.#timingUnavailable || this.#timedRequests.has(request.requestId))) ||
      (supplement && this.#outputTimings.has(request.requestId))
    )
      return false;
    if (
      !request.requestId ||
      ![request.outputTokens, request.startedAtMs, request.completedAtMs].every(
        (value) => Number.isSafeInteger(value) && value >= 0,
      ) ||
      request.completedAtMs <= request.startedAtMs
    ) {
      this.invalidateOutputTiming(turnId);
      return false;
    }
    if (current) this.#timedRequests.add(request.requestId);
    this.#mergeOutputTimings(
      [
        {
          version: 4,
          requestId: request.requestId,
          turnId,
          outputTokens: request.outputTokens,
          startedAtMs: request.startedAtMs,
          completedAtMs: request.completedAtMs,
        },
      ],
      true,
    );
    if (current) {
      this.#turnOutputTokens += request.outputTokens;
      this.#turnOutputMs += request.completedAtMs - request.startedAtMs;
      this.#outputTokensPerSecond = this.#turnOutputTokens / (this.#turnOutputMs / 1000);
    } else {
      // An older interval still contributes to session speed, but not to a newer Turn's speed.
      if (
        this.#lastOutputTurnId &&
        this.#lastOutputTurnId !== turnId &&
        !this.#isLaterTurn(turnId, this.#lastOutputTurnId)
      )
        return true;
      let tokens = 0;
      let milliseconds = 0;
      for (const timing of this.#outputTimings.values()) {
        if (timing.turnId !== turnId) continue;
        tokens += timing.outputTokens;
        milliseconds += timing.completedAtMs - timing.startedAtMs;
      }
      if (milliseconds <= 0) return true;
      this.#outputTokensPerSecond = tokens / (milliseconds / 1000);
    }
    this.#lastOutputAtMs =
      this.#lastOutputTurnId === turnId
        ? Math.max(this.#lastOutputAtMs, request.completedAtMs)
        : request.completedAtMs;
    this.#lastOutputTurnId = turnId;
    this.#lastOutputLive = true;
    return true;
  }

  invalidateOutputTiming(turnId: string): void {
    if (turnId !== this.#turnId) return;
    this.#timingUnavailable = true;
  }

  /** Discard in-flight timing across connections, but keep the last valid displayed speed. */
  resetTurnTiming(): void {
    this.#turnId = null;
    this.#completedTimingTurnId = null;
    this.#turnStartedAtMs = null;
    this.#timeToFirstOutputMs = undefined;
    this.#latestRequestLatency = undefined;
    this.#latencyRequests.clear();
    this.#timedRequests.clear();
    this.#timingUnavailable = false;
    this.#lastOutputLive = false;
    this.#lastLatencyLive = false;
  }

  /** Restore display-only measurements; never restore a running clock or request accumulator. */
  restoreMeasurements(
    value: { outputTokensPerSecond?: number; timeToFirstOutputMs?: number },
    turnId: string,
    at: number,
  ): void {
    if (!Number.isSafeInteger(at) || at < 0) return;
    if (
      (this.#outputTokensPerSecond === undefined ||
        (at > this.#lastOutputAtMs &&
          (!this.#lastOutputLive || this.#lastOutputTurnId !== turnId))) &&
      typeof value.outputTokensPerSecond === "number" &&
      Number.isFinite(value.outputTokensPerSecond) &&
      value.outputTokensPerSecond >= 0
    ) {
      this.#outputTokensPerSecond = value.outputTokensPerSecond;
      this.#lastOutputTurnId = turnId;
      this.#lastOutputAtMs = at;
      this.#lastOutputLive = false;
    }
    if (
      (this.#timeToFirstOutputMs === undefined ||
        (at > this.#lastLatencyAtMs &&
          (!this.#lastLatencyLive || this.#lastLatencyTurnId !== turnId))) &&
      typeof value.timeToFirstOutputMs === "number" &&
      Number.isSafeInteger(value.timeToFirstOutputMs) &&
      value.timeToFirstOutputMs >= 0
    ) {
      this.#timeToFirstOutputMs = value.timeToFirstOutputMs;
      this.#lastLatencyTurnId = turnId;
      this.#lastLatencyAtMs = at;
      this.#lastLatencyLive = false;
    }
  }

  /** Restore completed request facts without starting a clock or changing the latest Turn TPS. */
  restoreOutputTimings(values: readonly UsageOutputTiming[]): void {
    this.#mergeOutputTimings(values, false);
  }

  #mergeOutputTimings(
    values: readonly UsageOutputTiming[],
    accumulateDroppedInputs: boolean,
  ): void {
    const merged = mergeUsageOutputTimings([...this.#outputTimings.values()], values);
    const retainedIds = new Set(merged.map((value) => value.requestId));
    for (const [id, previous] of this.#outputTimings) {
      if (!retainedIds.has(id)) this.#accumulateOverflowTiming(previous);
    }
    if (accumulateDroppedInputs) {
      for (const value of values) {
        if (!this.#outputTimings.has(value.requestId) && !retainedIds.has(value.requestId)) {
          this.#accumulateOverflowTiming(value);
        }
      }
    }
    this.#outputTimings.clear();
    for (const value of merged) this.#outputTimings.set(value.requestId, value);
  }

  #accumulateOverflowTiming(timing: UsageOutputTiming): void {
    if (timing.completedAtMs <= timing.startedAtMs) return;
    const request = this.#requests.get(timing.requestId);
    if (
      request?.startedAtMs !== undefined &&
      request.completedAtMs !== undefined &&
      request.completedAtMs > request.startedAtMs
    )
      return;
    this.#overflowOutputTimingTokens += timing.outputTokens;
    this.#overflowOutputTimingMs += timing.completedAtMs - timing.startedAtMs;
  }

  get outputTimingTurnId(): string | undefined {
    return this.#lastOutputTurnId;
  }

  retainMeasurements(turnIds: ReadonlySet<string>): void {
    for (const [id, timing] of this.#outputTimings)
      if (timing.turnId !== this.#turnId && !turnIds.has(timing.turnId))
        this.#outputTimings.delete(id);
    if (turnIds.size === 0 && this.#turnId === null) {
      this.#overflowOutputTimingTokens = 0;
      this.#overflowOutputTimingMs = 0;
    }
    if (
      !this.#lastOutputLive &&
      this.#lastOutputTurnId &&
      this.#lastOutputTurnId !== this.#turnId &&
      !turnIds.has(this.#lastOutputTurnId)
    ) {
      this.#outputTokensPerSecond = undefined;
      this.#lastOutputTurnId = undefined;
    }
    if (
      !this.#lastLatencyLive &&
      this.#lastLatencyTurnId &&
      this.#lastLatencyTurnId !== this.#turnId &&
      !turnIds.has(this.#lastLatencyTurnId)
    ) {
      this.#timeToFirstOutputMs = undefined;
      this.#lastLatencyTurnId = undefined;
    }
  }

  measurementSnapshot(native: HostUsage | null = null, turnId?: string): UsageMeasurementsSnapshot {
    const snapshot: UsageMeasurementsSnapshot = {};
    if (this.#outputTimings.size) snapshot.outputTimings = [...this.#outputTimings.values()];
    if (this.#outputTokensPerSecond !== undefined && this.#lastOutputTurnId)
      snapshot.outputTokensPerSecond = {
        version: 4,
        value: this.#outputTokensPerSecond,
        turnId: this.#lastOutputTurnId,
        at: this.#lastOutputAtMs,
      };
    if (this.#timeToFirstOutputMs !== undefined && this.#lastLatencyTurnId)
      snapshot.timeToFirstOutputMs = {
        value: this.#timeToFirstOutputMs,
        turnId: this.#lastLatencyTurnId,
        at: this.#lastLatencyAtMs,
      };
    if (
      !this.#metered &&
      turnId &&
      typeof native?.outputTokensPerSecond === "number" &&
      Number.isFinite(native.outputTokensPerSecond) &&
      native.outputTokensPerSecond >= 0
    ) {
      const same =
        snapshot.outputTokensPerSecond?.turnId === turnId &&
        snapshot.outputTokensPerSecond.value === native.outputTokensPerSecond;
      if (!same) {
        this.#outputTokensPerSecond = native.outputTokensPerSecond;
        this.#lastOutputTurnId = turnId;
        this.#lastOutputAtMs = Date.now();
        this.#lastOutputLive = true;
        snapshot.outputTokensPerSecond = {
          version: 4,
          value: native.outputTokensPerSecond,
          turnId,
          at: this.#lastOutputAtMs,
        };
      }
    }
    return snapshot;
  }

  measurements(): { outputTokensPerSecond?: number; timeToFirstOutputMs?: number } {
    return {
      ...(this.#outputTokensPerSecond === undefined
        ? {}
        : { outputTokensPerSecond: this.#outputTokensPerSecond }),
      ...(this.#timeToFirstOutputMs === undefined
        ? {}
        : { timeToFirstOutputMs: this.#timeToFirstOutputMs }),
    };
  }

  /** Replace a read-only session history after recovery, append, rollback or file replacement. */
  replaceHistory(requests: readonly HostUsageRequest[], complete: boolean): void {
    this.#requests.clear();
    this.#invalidRecord = false;
    for (const request of requests) this.recordRequest({ ...request, historical: true }, null);
    this.recordHistory(complete);
  }

  recordHistory(complete: boolean): void {
    this.#metered = true;
    this.#historyComplete = complete;
  }

  turnStarted(turnId: string, nowMs: number): void {
    if (!this.#turnOrder.has(turnId)) this.#turnOrder.set(turnId, this.#turnOrder.size);
    this.#turnId = turnId;
    this.#completedTimingTurnId = null;
    this.#turnStartedAtMs = nowMs;
    this.#turnOutputObserved = false;
    this.#turnOutputTokens = 0;
    this.#turnOutputMs = 0;
    this.#timedRequests.clear();
    this.#timingUnavailable = false;
  }

  /** Returns true when this is the Turn's first visible output. */
  outputObserved(turnId: string, nowMs: number): boolean {
    if (turnId !== this.#turnId || this.#turnOutputObserved || this.#turnStartedAtMs === null) {
      return false;
    }
    this.#turnOutputObserved = true;
    this.#timeToFirstOutputMs = Math.max(0, Math.round(nowMs - this.#turnStartedAtMs));
    this.#lastLatencyTurnId = turnId;
    this.#lastLatencyAtMs = nowMs;
    this.#lastLatencyLive = true;
    return true;
  }

  turnCompleted(turnId: string): void {
    if (turnId !== this.#turnId) return;
    // Keep the completed Turn's accumulator until the next Turn starts.
    this.#completedTimingTurnId = turnId;
    this.#turnId = null;
    this.#turnStartedAtMs = null;
  }

  /** The Thread's published usage: native fields plus Host-derived metrics. */
  derive(native: HostUsage | null, prices: UsagePriceLookup): HostUsage | null {
    // Fields only Host may publish are dropped from the Adapter's snapshot.
    const usage = Object.fromEntries(
      Object.entries(native ?? {}).filter(
        ([field]) => !(hostDerivedUsageFields as readonly string[]).includes(field),
      ),
    ) as HostUsage;
    const sessionCacheUsage = usage.sessionCacheUsage;
    delete usage.tokenUsageUnknown;
    delete usage.sessionCacheUsage;
    if (!this.#metered && sessionCacheUsage) {
      try {
        parseHostUsage({ sessionCacheUsage });
        if (sessionCacheUsage.inputTokens > 0) {
          usage.sessionCacheHitRatePercent =
            (sessionCacheUsage.cachedInputTokens / sessionCacheUsage.inputTokens) * 100;
        }
      } catch {
        // Bad native cache facts must not discard independent native cost or speed.
      }
    }
    if (this.#metered) {
      delete usage.totalCostUsd;
      delete usage.outputTokensPerSecond;
      if (this.#historyComplete && !this.#invalidRecord) {
        const cost = this.#cost(prices);
        if (cost !== null) {
          usage.totalCostUsd = cost.total;
          usage.costSource = "publicPrice";
          if (cost.unpricedModels.length > 0) usage.unpricedModels = cost.unpricedModels;
        }
        const cacheHitRate = this.#sessionCacheHitRatePercent();
        if (cacheHitRate !== null) usage.sessionCacheHitRatePercent = cacheHitRate;
      }
    } else if (usage.totalCostUsd !== undefined) {
      usage.costSource = "native";
    }
    if (this.#timingUnavailable) delete usage.outputTokensPerSecond;
    if (
      this.#outputTokensPerSecond !== undefined &&
      (this.#metered || native?.outputTokensPerSecond === undefined)
    )
      usage.outputTokensPerSecond = this.#outputTokensPerSecond;
    if (this.#timeToFirstOutputMs !== undefined) {
      usage.timeToFirstOutputMs = this.#timeToFirstOutputMs;
    }
    if (this.#latestRequestLatency)
      usage.latestRequestTimeToFirstOutputMs = this.#latestRequestLatency.timeToFirstOutputMs;
    const average = this.#sessionOutputTokensPerSecond();
    if (average !== undefined) usage.sessionOutputTokensPerSecond = average;
    if (Object.keys(usage).length === 0) return null;
    try {
      return parseHostUsage(usage);
    } catch {
      return nativeUsageForPublication(native);
    }
  }

  /**
   * Sums every priced request. A request whose Model has no price is left out and its Model
   * named, so the total is a lower bound; a request without Model or cache data voids the total,
   * as does a Session with no priced request at all.
   */
  #cost(prices: UsagePriceLookup): { total: number; unpricedModels: string[] } | null {
    let total = 0;
    let priced = 0;
    const unpriced = new Set<string>();
    for (const request of this.#requests.values()) {
      const cacheRead = request.cachedInputTokens;
      const cacheWrite = request.cacheWriteInputTokens;
      if (request.model === undefined || cacheRead === undefined || cacheWrite === undefined) {
        return null;
      }
      const price = prices.find(request.model, request.provider);
      const cacheWrite1h = request.cacheWrite1hInputTokens ?? 0;
      const cacheWrite5m = cacheWrite - cacheWrite1h;
      if (
        !price ||
        (cacheRead > 0 && price.cacheRead === undefined) ||
        (cacheWrite5m > 0 && price.cacheWrite === undefined)
      ) {
        unpriced.add(request.model);
        continue;
      }
      priced += 1;
      total +=
        ((request.inputTokens - cacheRead - cacheWrite) * price.input +
          cacheRead * (price.cacheRead ?? 0) +
          cacheWrite5m * (price.cacheWrite ?? 0) +
          cacheWrite1h * cacheWrite1hPrice(price) +
          request.outputTokens * price.output) /
        TOKENS_PER_PRICE_UNIT;
    }
    if (priced === 0 && unpriced.size > 0) return null;
    return { total, unpricedModels: [...unpriced].sort() };
  }

  #sessionOutputTokensPerSecond(): number | undefined {
    const requests = new Map<
      string,
      {
        outputTokens: number;
        timedOutputTokens?: number;
        startedAtMs?: number;
        completedAtMs?: number;
      }
    >(this.#requests);
    for (const [id, timing] of this.#outputTimings) requests.set(id, timing);
    let tokens = this.#overflowOutputTimingTokens;
    let milliseconds = this.#overflowOutputTimingMs;
    for (const request of requests.values()) {
      if (
        request.startedAtMs === undefined ||
        request.completedAtMs === undefined ||
        request.completedAtMs <= request.startedAtMs
      )
        continue;
      tokens += request.timedOutputTokens ?? request.outputTokens;
      milliseconds += request.completedAtMs - request.startedAtMs;
    }
    return milliseconds > 0 && Number.isSafeInteger(tokens) && Number.isSafeInteger(milliseconds)
      ? tokens / (milliseconds / 1000)
      : undefined;
  }

  #sessionCacheHitRatePercent(): number | null {
    let input = 0;
    let cached = 0;
    for (const request of this.#requests.values()) {
      if (request.cachedInputTokens === undefined) return null;
      input += request.inputTokens;
      cached += request.cachedInputTokens;
    }
    return input > 0 ? (cached / input) * 100 : null;
  }
}
