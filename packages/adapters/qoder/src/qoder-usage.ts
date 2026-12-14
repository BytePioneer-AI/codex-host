import { parseHostUsage, type HostUsage, type HostUsageRequest } from "@codexhost/harness-adapter";
import type {
  QoderContextUsage,
  SDKAssistantMessage,
  SDKResultMessage,
} from "./qoder-sdk-types.js";

/** Timestamps past 2200-01-01 are sentinel values for non-expiring tiers (e.g. 9999-12-31). */
export const MAX_REASONABLE_RESET_TIMESTAMP_MS = Date.UTC(2200, 0, 1);

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isContextWindow(value: unknown): value is number {
  return isNonNegativeSafeInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extracts reasoning/thinking output tokens from Anthropic- or OpenAI-shaped usage payloads. */
function extractReasoningOutputTokens(rawUsage: Record<string, unknown>): number | undefined {
  const details = isRecord(rawUsage.output_tokens_details)
    ? rawUsage.output_tokens_details
    : undefined;
  const candidates = [
    rawUsage.reasoning_tokens,
    rawUsage.thinking_tokens,
    details?.reasoning_tokens,
    details?.thinking_tokens,
  ];
  for (const candidate of candidates) {
    if (isNonNegativeSafeInteger(candidate)) return candidate;
  }
  return undefined;
}

function extractCacheWrite1hTokens(rawUsage: Record<string, unknown>): number | undefined {
  if (!isRecord(rawUsage.cache_creation)) return undefined;
  const value = rawUsage.cache_creation.ephemeral_1h_input_tokens;
  return isNonNegativeSafeInteger(value) ? value : undefined;
}

/**
 * Qoder CLIs omit real token counts by filling every token bucket with zero when token exposure
 * is disabled or in initial `message_start` snapshots. A real model call always consumes tokens,
 * so an all-zero payload represents unreported counts rather than literal zeros.
 */
export function isUnreportedQoderTokenUsage(rawUsage: Record<string, unknown>): boolean {
  const buckets = [
    rawUsage.input_tokens,
    rawUsage.output_tokens,
    rawUsage.cache_read_input_tokens,
    rawUsage.cache_creation_input_tokens,
    extractReasoningOutputTokens(rawUsage),
  ];
  return buckets.every((value) => !isNonNegativeSafeInteger(value) || value === 0);
}

/**
 * Normalizes a Qoder message usage object into a `HostUsageRequest` suitable for Host `UsageMeter`.
 * Returns `null` when token counts are unreported (all-zero sentinel) or missing.
 */
export function buildQoderUsageRequest(input: {
  requestId: string;
  model?: string;
  rawUsage: Record<string, unknown>;
  startedAtMs?: number;
  completedAtMs?: number;
}): HostUsageRequest | null {
  const { rawUsage } = input;
  if (isUnreportedQoderTokenUsage(rawUsage)) return null;
  if (
    !isNonNegativeSafeInteger(rawUsage.input_tokens) ||
    !isNonNegativeSafeInteger(rawUsage.output_tokens)
  ) {
    return null;
  }

  const rawInput = rawUsage.input_tokens;
  const outputTokens = rawUsage.output_tokens;
  const cacheRead = isNonNegativeSafeInteger(rawUsage.cache_read_input_tokens)
    ? rawUsage.cache_read_input_tokens
    : undefined;
  const cacheWrite = isNonNegativeSafeInteger(rawUsage.cache_creation_input_tokens)
    ? rawUsage.cache_creation_input_tokens
    : undefined;
  const cacheWrite1h = extractCacheWrite1hTokens(rawUsage);
  const reasoning = extractReasoningOutputTokens(rawUsage);

  // Qoder reports Anthropic-shaped usage where `input_tokens` excludes cache buckets when
  // `cache_creation_input_tokens` is present (or whenever cache buckets exceed `input_tokens`).
  const isAnthropicSplit =
    cacheWrite !== undefined || (cacheRead !== undefined && cacheRead > rawInput);
  const totalInputTokens = isAnthropicSplit
    ? rawInput + (cacheRead ?? 0) + (cacheWrite ?? 0)
    : rawInput;

  const hasValidTiming =
    input.startedAtMs !== undefined &&
    input.completedAtMs !== undefined &&
    Number.isSafeInteger(input.startedAtMs) &&
    Number.isSafeInteger(input.completedAtMs) &&
    input.startedAtMs >= 0 &&
    input.completedAtMs > input.startedAtMs &&
    outputTokens > 0;

  return {
    requestId: input.requestId,
    ...(input.model ? { model: input.model } : {}),
    inputTokens: totalInputTokens,
    ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteInputTokens: cacheWrite } : {}),
    ...(cacheWrite1h !== undefined && cacheWrite !== undefined && cacheWrite1h <= cacheWrite
      ? { cacheWrite1hInputTokens: cacheWrite1h }
      : {}),
    outputTokens,
    ...(reasoning !== undefined && reasoning <= outputTokens
      ? { reasoningOutputTokens: reasoning }
      : {}),
    ...(hasValidTiming
      ? { startedAtMs: input.startedAtMs, completedAtMs: input.completedAtMs }
      : {}),
  };
}

/** The CLI reports bare model IDs and the built-in `qoder/` spelling interchangeably. */
function modelAlias(modelId: string): string | undefined {
  const prefix = "qoder/";
  const namespaced = modelId.startsWith(prefix);
  const id = namespaced ? modelId.slice(prefix.length) : modelId;
  if (!id || id.includes("/") || /\s/u.test(id)) return undefined;
  return namespaced ? id : `${prefix}${id}`;
}

export interface QoderConfiguredContextWindows {
  /** Model the CLI runs when the session did not pick one (`model.name`). */
  readonly defaultModelId?: string;
  /** Effective `model.preferences.<model>.contextWindow` values, keyed by native model id. */
  readonly windows: Readonly<Record<string, number>>;
}

/**
 * Reads the per-model context windows out of a `get_settings` control response.
 * Qoder CLIs (qoderclicn 1.1.81) answer `get_context_usage` with a percentage only, so the
 * effective `contextWindow` from settings is the primary fallback when v2 is unavailable.
 */
export function parseQoderConfiguredContextWindows(
  settings: unknown,
): QoderConfiguredContextWindows | undefined {
  if (!settings || typeof settings !== "object") return undefined;
  const effective = (settings as Record<string, unknown>).effective;
  if (!effective || typeof effective !== "object") return undefined;
  const model = (effective as Record<string, unknown>).model;
  if (!model || typeof model !== "object") return undefined;
  const { name, preferences } = model as Record<string, unknown>;

  const windows: Record<string, number> = Object.create(null) as Record<string, number>;
  if (preferences && typeof preferences === "object") {
    for (const [modelId, preference] of Object.entries(preferences as Record<string, unknown>)) {
      if (!preference || typeof preference !== "object") continue;
      const contextWindow = (preference as Record<string, unknown>).contextWindow;
      if (isContextWindow(contextWindow)) {
        windows[modelId] = contextWindow;
      }
    }
  }
  return {
    ...(typeof name === "string" && name.length > 0 ? { defaultModelId: name } : {}),
    windows,
  };
}

interface ObservedRequestTokens {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
  readonly reasoningOutputTokens?: number;
  readonly cacheDenominatorInputTokens: number;
  readonly cacheReadTokens: number;
}

export class QoderUsageTracker {
  #inputTokens: number | undefined;
  #outputTokens: number | undefined;
  #cachedInputTokens: number | undefined;
  #cacheWriteInputTokens: number | undefined;
  #reasoningOutputTokens: number | undefined;
  #confirmedCredits: number | undefined;
  #hasObservedZeroCredits = false;
  readonly #turnRequestCredits = new Map<string, number>();
  #turnUnkeyedCredits = 0;
  readonly #turnObservedRequests = new Map<string, ObservedRequestTokens>();
  #sessionCacheInputTokens = 0;
  #sessionCacheReadTokens = 0;
  #hasSessionCacheUsage = false;
  #totalCostUsd: number | undefined;
  #contextUsagePercent: number | undefined;
  #reportedWindow: number | undefined;
  #contextUsedTokens: number | undefined;
  #latestInputTokens: number | undefined;
  #cacheHitRatePercent: number | undefined;
  #planFiveHourUsedPercent: number | undefined;
  #planFiveHourResetsAtUnix: number | undefined;
  #modelId: string | undefined;
  readonly #configuredWindows = new Map<string, number>();
  readonly #catalogWindows = new Map<string, number>();

  constructor(options?: {
    modelId?: string | undefined;
    catalogWindows?: Readonly<Record<string, number>> | undefined;
  }) {
    this.setModel(options?.modelId);
    if (options?.catalogWindows) {
      this.setCatalogContextWindows(options.catalogWindows);
    }
  }

  setModel(modelId?: string): void {
    if (!modelId || modelId === this.#modelId) return;
    if (this.#modelId === undefined || modelAlias(modelId) !== this.#modelId) {
      this.#reportedWindow = undefined;
      this.#contextUsedTokens = undefined;
      this.#contextUsagePercent = undefined;
      this.#latestInputTokens = undefined;
    }
    this.#modelId = modelId;
  }

  /** A complete settings response replaces the previous settings, not the native reading. */
  setConfiguredContextWindows(configured: QoderConfiguredContextWindows): void {
    this.#configuredWindows.clear();
    for (const [modelId, window] of Object.entries(configured.windows)) {
      if (isContextWindow(window)) this.#configuredWindows.set(modelId, window);
    }
    this.#modelId ??= configured.defaultModelId;
  }

  /** Fallback context windows from the model catalog (`defaultContextWindow` / `maxInputTokens`). */
  setCatalogContextWindows(windows: Readonly<Record<string, number>>): void {
    this.#catalogWindows.clear();
    for (const [modelId, window] of Object.entries(windows)) {
      if (isContextWindow(window)) this.#catalogWindows.set(modelId, window);
    }
  }

  #lookupWindow(map: ReadonlyMap<string, number>): number | undefined {
    if (!this.#modelId) return undefined;
    const alias = modelAlias(this.#modelId);
    return map.get(this.#modelId) ?? (alias === undefined ? undefined : map.get(alias));
  }

  #configuredWindow(): number | undefined {
    return this.#lookupWindow(this.#configuredWindows);
  }

  #catalogWindow(): number | undefined {
    return this.#lookupWindow(this.#catalogWindows);
  }

  #liveTurnCredits(): number {
    let sum = this.#turnUnkeyedCredits;
    for (const value of this.#turnRequestCredits.values()) sum += value;
    return sum;
  }

  #effectiveTotalCredits(): number | undefined {
    const live = this.#liveTurnCredits();
    if (this.#confirmedCredits !== undefined) {
      return this.#confirmedCredits + live;
    }
    if (live > 0) return live;
    if (this.#hasObservedZeroCredits) return 0;
    return undefined;
  }

  #observeRequestUsage(rawUsage: Record<string, unknown>, requestKey?: string): void {
    if (isNonNegativeFinite(rawUsage.context_usage_ratio)) {
      this.#contextUsagePercent = Math.min(100, Math.max(0, rawUsage.context_usage_ratio * 100));
    }

    if (isNonNegativeFinite(rawUsage.credits) && rawUsage.billable !== false) {
      if (rawUsage.credits > 0) {
        if (requestKey) {
          this.#turnRequestCredits.set(requestKey, rawUsage.credits);
        } else {
          this.#turnUnkeyedCredits += rawUsage.credits;
        }
      } else {
        this.#hasObservedZeroCredits = true;
      }
    }

    if (isUnreportedQoderTokenUsage(rawUsage)) return;

    const rawInput = isNonNegativeSafeInteger(rawUsage.input_tokens)
      ? rawUsage.input_tokens
      : undefined;
    const rawOutput = isNonNegativeSafeInteger(rawUsage.output_tokens)
      ? rawUsage.output_tokens
      : undefined;
    const rawCacheRead = isNonNegativeSafeInteger(rawUsage.cache_read_input_tokens)
      ? rawUsage.cache_read_input_tokens
      : undefined;
    const rawCacheWrite = isNonNegativeSafeInteger(rawUsage.cache_creation_input_tokens)
      ? rawUsage.cache_creation_input_tokens
      : undefined;
    const rawReasoning = extractReasoningOutputTokens(rawUsage);

    const inputParts = [rawInput, rawCacheRead, rawCacheWrite].filter(isNonNegativeSafeInteger);
    if (inputParts.length > 0) {
      this.#latestInputTokens = inputParts.reduce((sum, tokens) => sum + tokens, 0);
    }

    const isAnthropicSplit =
      rawCacheWrite !== undefined ||
      (rawCacheRead !== undefined && rawInput !== undefined && rawCacheRead > rawInput);
    const cacheDenominator =
      rawInput !== undefined
        ? isAnthropicSplit
          ? rawInput + (rawCacheRead ?? 0) + (rawCacheWrite ?? 0)
          : rawInput
        : 0;

    const current: ObservedRequestTokens = {
      ...(rawInput !== undefined ? { inputTokens: rawInput } : {}),
      ...(rawOutput !== undefined ? { outputTokens: rawOutput } : {}),
      ...(rawCacheRead !== undefined ? { cachedInputTokens: rawCacheRead } : {}),
      ...(rawCacheWrite !== undefined ? { cacheWriteInputTokens: rawCacheWrite } : {}),
      ...(rawReasoning !== undefined ? { reasoningOutputTokens: rawReasoning } : {}),
      cacheDenominatorInputTokens: cacheDenominator,
      cacheReadTokens: rawCacheRead ?? 0,
    };

    const previous = requestKey ? this.#turnObservedRequests.get(requestKey) : undefined;
    if (requestKey) {
      this.#turnObservedRequests.set(requestKey, current);
    }

    if (current.inputTokens !== undefined) {
      this.#inputTokens =
        (this.#inputTokens ?? 0) - (previous?.inputTokens ?? 0) + current.inputTokens;
    }
    if (current.outputTokens !== undefined) {
      this.#outputTokens =
        (this.#outputTokens ?? 0) - (previous?.outputTokens ?? 0) + current.outputTokens;
    }
    if (current.cachedInputTokens !== undefined) {
      this.#cachedInputTokens =
        (this.#cachedInputTokens ?? 0) -
        (previous?.cachedInputTokens ?? 0) +
        current.cachedInputTokens;
    }
    if (current.cacheWriteInputTokens !== undefined) {
      this.#cacheWriteInputTokens =
        (this.#cacheWriteInputTokens ?? 0) -
        (previous?.cacheWriteInputTokens ?? 0) +
        current.cacheWriteInputTokens;
    }
    if (current.reasoningOutputTokens !== undefined) {
      this.#reasoningOutputTokens =
        (this.#reasoningOutputTokens ?? 0) -
        (previous?.reasoningOutputTokens ?? 0) +
        current.reasoningOutputTokens;
    }

    if (cacheDenominator > 0 && rawCacheRead !== undefined) {
      this.#cacheHitRatePercent = Math.min(
        100,
        Math.max(0, (rawCacheRead / cacheDenominator) * 100),
      );
      this.#sessionCacheInputTokens =
        this.#sessionCacheInputTokens -
        (previous?.cacheDenominatorInputTokens ?? 0) +
        cacheDenominator;
      this.#sessionCacheReadTokens =
        this.#sessionCacheReadTokens - (previous?.cacheReadTokens ?? 0) + rawCacheRead;
      this.#hasSessionCacheUsage = true;
    }
  }

  observeStreamUsage(rawUsage: unknown, requestKey?: string): void {
    if (!isRecord(rawUsage)) return;
    const key =
      (typeof rawUsage.request_id === "string" && rawUsage.request_id.trim()) ||
      requestKey ||
      undefined;
    this.#observeRequestUsage(rawUsage, key);
  }

  observeAssistant(message: SDKAssistantMessage): void {
    const rawUsage = message.message?.usage as Record<string, unknown> | undefined;
    if (!isRecord(rawUsage)) return;
    const messageId =
      typeof message.message?.id === "string" && message.message.id.trim()
        ? message.message.id.trim()
        : undefined;
    const key =
      (typeof rawUsage.request_id === "string" && rawUsage.request_id.trim()) ||
      messageId ||
      undefined;
    this.#observeRequestUsage(rawUsage, key);
  }

  observeResult(result: SDKResultMessage): void {
    const rawResult = result as unknown as Record<string, unknown>;

    const liveCredits = this.#liveTurnCredits();
    this.#turnRequestCredits.clear();
    this.#turnUnkeyedCredits = 0;
    this.#turnObservedRequests.clear();

    // total_credits is a cumulative session snapshot from Qoder.
    // It replaces the confirmed value when positive; if absent or zero after billable
    // turn credits were observed, fold those turn credits so they do not drop at turn end.
    if (isNonNegativeFinite(rawResult.total_credits)) {
      const totalCredits = rawResult.total_credits as number;
      if (totalCredits > 0) {
        this.#confirmedCredits = totalCredits;
      } else if (liveCredits > 0) {
        this.#confirmedCredits = (this.#confirmedCredits ?? 0) + liveCredits;
      } else if (this.#confirmedCredits === undefined) {
        this.#confirmedCredits = 0;
      }
    } else if (liveCredits > 0) {
      this.#confirmedCredits = (this.#confirmedCredits ?? 0) + liveCredits;
    }

    if (isNonNegativeFinite(rawResult.total_cost_usd)) {
      this.#totalCostUsd = rawResult.total_cost_usd as number;
    }

    const usage = result.usage as Record<string, unknown> | undefined;
    if (isRecord(usage)) {
      if (isNonNegativeFinite(usage.context_usage_ratio)) {
        this.#contextUsagePercent = Math.min(
          100,
          Math.max(0, (usage.context_usage_ratio as number) * 100),
        );
      }

      if (!isUnreportedQoderTokenUsage(usage)) {
        if (isNonNegativeSafeInteger(usage.input_tokens)) {
          this.#inputTokens = usage.input_tokens as number;
        }
        if (isNonNegativeSafeInteger(usage.output_tokens)) {
          this.#outputTokens = usage.output_tokens as number;
        }
        if (isNonNegativeSafeInteger(usage.cache_read_input_tokens)) {
          this.#cachedInputTokens = usage.cache_read_input_tokens as number;
        }
        if (isNonNegativeSafeInteger(usage.cache_creation_input_tokens)) {
          this.#cacheWriteInputTokens = usage.cache_creation_input_tokens as number;
        }
        const reasoning = extractReasoningOutputTokens(usage);
        if (reasoning !== undefined) {
          this.#reasoningOutputTokens = reasoning;
        }

        if (
          isNonNegativeSafeInteger(usage.input_tokens) &&
          isNonNegativeSafeInteger(usage.cache_read_input_tokens)
        ) {
          const rawInput = usage.input_tokens as number;
          const rawCacheRead = usage.cache_read_input_tokens as number;
          const rawCacheWrite = isNonNegativeSafeInteger(usage.cache_creation_input_tokens)
            ? (usage.cache_creation_input_tokens as number)
            : undefined;
          const isAnthropicSplit = rawCacheWrite !== undefined || rawCacheRead > rawInput;
          const denominator = isAnthropicSplit
            ? rawInput + rawCacheRead + (rawCacheWrite ?? 0)
            : rawInput;
          if (denominator > 0) {
            this.#cacheHitRatePercent = Math.min(
              100,
              Math.max(0, (rawCacheRead / denominator) * 100),
            );
            if (!this.#hasSessionCacheUsage) {
              this.#sessionCacheInputTokens = denominator;
              this.#sessionCacheReadTokens = rawCacheRead;
              this.#hasSessionCacheUsage = true;
            }
          }
        }
      }
    }

    if (
      this.#totalCostUsd === undefined &&
      rawResult.modelUsage &&
      typeof rawResult.modelUsage === "object"
    ) {
      let sumCost = 0;
      let hasCost = false;
      for (const modelInfo of Object.values(rawResult.modelUsage as Record<string, unknown>)) {
        if (modelInfo && typeof modelInfo === "object") {
          const cost =
            (modelInfo as Record<string, unknown>).costUSD ??
            (modelInfo as Record<string, unknown>).cost_usd;
          if (isNonNegativeFinite(cost)) {
            sumCost += cost as number;
            hasCost = true;
          }
        }
      }
      if (hasCost) {
        this.#totalCostUsd = sumCost;
      }
    }
  }

  observeContextUsage(context: QoderContextUsage | Record<string, unknown>): boolean {
    if (!isRecord(context)) return false;
    const raw = context;
    const summary = isRecord(raw.summary) ? raw.summary : undefined;
    const model =
      typeof summary?.model === "string" && summary.model
        ? summary.model
        : typeof raw.model === "string" && raw.model
          ? raw.model
          : undefined;

    const windowContainers = [
      summary && isRecord(summary.window) ? summary.window : undefined,
      isRecord(raw.window) ? raw.window : undefined,
      isRecord(raw.contextWindow) ? raw.contextWindow : undefined,
      raw,
    ].filter((entry): entry is Record<string, unknown> => entry !== undefined);

    let percent: number | undefined;
    let maxTokens: number | undefined;
    let usedTokens: number | undefined;

    for (const container of windowContainers) {
      if (
        percent === undefined &&
        isNonNegativeFinite(container.usedPercentage) &&
        container.usedPercentage <= 100
      ) {
        percent = container.usedPercentage;
      }
      if (maxTokens === undefined) {
        const candidateWindow = container.sizeTokens ?? container.maxTokens;
        if (isContextWindow(candidateWindow)) maxTokens = candidateWindow;
      }
      if (usedTokens === undefined) {
        const candidateUsed = container.usedTokens ?? container.totalTokens;
        if (isNonNegativeSafeInteger(candidateUsed)) usedTokens = candidateUsed;
      }
    }

    if (percent === undefined && maxTokens === undefined && usedTokens === undefined) {
      return false;
    }

    if (model) {
      // Learning the native Model's ID is not a switch; keep samples already reported for it.
      if (this.#modelId === undefined) this.#modelId = model;
      else this.setModel(model);
    }

    if (percent !== undefined) {
      this.#contextUsagePercent = percent;
    }
    if (maxTokens !== undefined) {
      this.#reportedWindow = maxTokens;
    }
    if (usedTokens !== undefined) {
      this.#contextUsedTokens = usedTokens;
    }
    return true;
  }

  observeUsageInfo(info: unknown): void {
    if (!isRecord(info)) return;
    const envelope = info;
    const usage = (isRecord(envelope.usage) ? envelope.usage : envelope) as Record<string, unknown>;
    const session = (
      isRecord(envelope.session)
        ? envelope.session
        : isRecord(usage.session)
          ? usage.session
          : usage
    ) as Record<string, unknown>;

    const credits =
      session.total_credits ??
      session.totalCredits ??
      envelope.total_credits ??
      envelope.totalCredits;
    if (isNonNegativeFinite(credits)) {
      const value = credits as number;
      if (value > 0) {
        this.#confirmedCredits = value;
      } else if (this.#confirmedCredits === undefined && this.#liveTurnCredits() === 0) {
        this.#confirmedCredits = 0;
      }
    }

    const userQuota = isRecord(usage.userQuota) ? usage.userQuota : undefined;

    const quotaPercent =
      typeof userQuota?.percentage === "number"
        ? userQuota.percentage
        : typeof usage.totalUsagePercentage === "number"
          ? usage.totalUsagePercentage
          : undefined;

    if (isNonNegativeFinite(quotaPercent) && quotaPercent <= 100) {
      this.#planFiveHourUsedPercent = quotaPercent;
    }

    const expiresAt = usage.expiresAt ?? userQuota?.resetsAt;
    if (typeof expiresAt === "number" && Number.isSafeInteger(expiresAt) && expiresAt > 0) {
      const ms = expiresAt > 1e11 ? expiresAt : expiresAt * 1000;
      if (ms < MAX_REASONABLE_RESET_TIMESTAMP_MS && this.#planFiveHourUsedPercent !== undefined) {
        this.#planFiveHourResetsAtUnix = Math.floor(ms / 1000);
      }
    }
  }

  snapshot(): HostUsage | null {
    const candidate: Record<string, unknown> = {};

    if (this.#inputTokens !== undefined) candidate.inputTokens = this.#inputTokens;
    if (this.#outputTokens !== undefined) candidate.outputTokens = this.#outputTokens;
    if (this.#cachedInputTokens !== undefined)
      candidate.cachedInputTokens = this.#cachedInputTokens;
    if (this.#cacheWriteInputTokens !== undefined)
      candidate.cacheWriteInputTokens = this.#cacheWriteInputTokens;
    if (this.#reasoningOutputTokens !== undefined)
      candidate.reasoningOutputTokens = this.#reasoningOutputTokens;

    if (this.#inputTokens !== undefined || this.#outputTokens !== undefined) {
      candidate.totalTokens = (this.#inputTokens ?? 0) + (this.#outputTokens ?? 0);
    }

    const totalCredits = this.#effectiveTotalCredits();
    if (totalCredits !== undefined) candidate.totalCredits = totalCredits;
    if (this.#totalCostUsd !== undefined) candidate.totalCostUsd = this.#totalCostUsd;
    if (this.#cacheHitRatePercent !== undefined)
      candidate.cacheHitRatePercent = this.#cacheHitRatePercent;
    if (
      this.#hasSessionCacheUsage &&
      this.#sessionCacheInputTokens > 0 &&
      this.#sessionCacheReadTokens <= this.#sessionCacheInputTokens
    ) {
      candidate.sessionCacheUsage = {
        inputTokens: this.#sessionCacheInputTokens,
        cachedInputTokens: this.#sessionCacheReadTokens,
      };
    }

    if (this.#planFiveHourUsedPercent !== undefined) {
      candidate.planFiveHourUsedPercent = this.#planFiveHourUsedPercent;
      if (this.#planFiveHourResetsAtUnix !== undefined) {
        candidate.planFiveHourResetsAtUnix = this.#planFiveHourResetsAtUnix;
      }
    }

    const percent = this.#contextUsagePercent;
    if (percent !== undefined) candidate.contextUsagePercent = percent;
    const windowTokens = this.#reportedWindow ?? this.#configuredWindow() ?? this.#catalogWindow();
    if (windowTokens !== undefined) {
      const usedTokens =
        this.#contextUsedTokens ??
        (percent === undefined
          ? this.#latestInputTokens
          : Math.round(windowTokens * (percent / 100)));
      if (usedTokens !== undefined) {
        candidate.contextUsedTokens = usedTokens;
        candidate.contextWindowTokens = windowTokens;
        candidate.contextUsagePercent = percent ?? Math.min(100, (usedTokens / windowTokens) * 100);
      }
    }

    if (Object.keys(candidate).length === 0) return null;

    try {
      return parseHostUsage(candidate);
    } catch {
      return null;
    }
  }
}
