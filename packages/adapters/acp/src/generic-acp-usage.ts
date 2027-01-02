import type { Usage } from "@agentclientprotocol/sdk";
import {
  parseHostUsage,
  parseHostUsageRequest,
  type HostUsage,
  type HostUsageRequest,
} from "@codexhost/harness-adapter";

export interface NormalizedPromptUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cachedInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
  readonly reasoningOutputTokens?: number;
}

export interface CumulativeTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cachedInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
  readonly reasoningOutputTokens?: number;
}

export interface PromptUsageRequestContext {
  readonly requestId: string;
  readonly model?: string | undefined;
  readonly firstOutputAtMs?: number | undefined;
  readonly completedAtMs?: number | undefined;
}

function nonNegativeSafeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function safeAdd(a: number, b: number): number | undefined {
  const sum = a + b;
  return Number.isSafeInteger(sum) && sum >= 0 ? sum : undefined;
}

/**
 * Normalizes ACP `PromptResponse.usage` into the unified Host token convention
 * where `inputTokens` includes cache reads/writes and `outputTokens` includes reasoning.
 */
export function parsePromptUsage(raw: Usage | null | undefined): NormalizedPromptUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rawInput = nonNegativeSafeInt(raw.inputTokens);
  const rawOutput = nonNegativeSafeInt(raw.outputTokens);
  if (rawInput === undefined || rawOutput === undefined) return undefined;

  let cachedInputTokens = nonNegativeSafeInt(raw.cachedReadTokens);
  let cacheWriteInputTokens = nonNegativeSafeInt(raw.cachedWriteTokens);
  let inputTokens = rawInput;
  const cacheSum = (cachedInputTokens ?? 0) + (cacheWriteInputTokens ?? 0);
  if (cacheSum > rawInput) {
    const unified = safeAdd(rawInput, cacheSum);
    if (unified !== undefined) {
      inputTokens = unified;
    } else {
      cachedInputTokens = undefined;
      cacheWriteInputTokens = undefined;
    }
  }

  let reasoningOutputTokens = nonNegativeSafeInt(raw.thoughtTokens);
  let outputTokens = rawOutput;
  if (reasoningOutputTokens !== undefined && reasoningOutputTokens > rawOutput) {
    const unified = safeAdd(rawOutput, reasoningOutputTokens);
    if (unified !== undefined) {
      outputTokens = unified;
    } else {
      reasoningOutputTokens = undefined;
    }
  }

  const rawTotal = nonNegativeSafeInt(raw.totalTokens);
  const sumTotal = safeAdd(inputTokens, outputTokens);
  const totalTokens =
    sumTotal !== undefined ? Math.max(rawTotal ?? 0, sumTotal) : (rawTotal ?? inputTokens);

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
  };
}

export function buildPromptUsageRequest(
  usage: NormalizedPromptUsage,
  context: PromptUsageRequestContext,
): HostUsageRequest | undefined {
  const model = context.model?.trim() || undefined;
  const startedAtMs = nonNegativeSafeInt(context.firstOutputAtMs);
  const completedAtMs = nonNegativeSafeInt(context.completedAtMs);
  const hasTiming =
    startedAtMs !== undefined && completedAtMs !== undefined && completedAtMs > startedAtMs;

  const candidate: HostUsageRequest = {
    requestId: context.requestId,
    ...(model ? { model } : {}),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cachedInputTokens !== undefined
      ? { cachedInputTokens: usage.cachedInputTokens }
      : {}),
    ...(usage.cacheWriteInputTokens !== undefined
      ? { cacheWriteInputTokens: usage.cacheWriteInputTokens }
      : {}),
    ...(usage.reasoningOutputTokens !== undefined
      ? { reasoningOutputTokens: usage.reasoningOutputTokens }
      : {}),
    ...(hasTiming ? { startedAtMs, completedAtMs } : {}),
  };

  try {
    return parseHostUsageRequest(candidate);
  } catch {
    return undefined;
  }
}

/**
 * Computes per-turn delta tokens from ACP SDK 1.3.0 cumulative `PromptResponse.usage`
 * values (where `inputTokens`, `outputTokens`, and `totalTokens` are cumulative across
 * turns in the session). Returns `delta: null` when counters did not advance (duplicate
 * snapshot) or regressed inconsistently, while returning the updated cumulative baseline.
 */
export function diffCumulativePromptUsage(
  previous: CumulativeTokenUsage | null,
  current: NormalizedPromptUsage,
): { readonly delta: NormalizedPromptUsage | null; readonly cumulative: CumulativeTokenUsage } {
  if (!previous) {
    const hasActivity = current.inputTokens > 0 || current.outputTokens > 0;
    return {
      delta: hasActivity ? current : null,
      cumulative: { ...current },
    };
  }
  if (current.inputTokens < previous.inputTokens || current.outputTokens < previous.outputTokens) {
    // Counters regressed (non-monotonic); keep current as new baseline without emitting a bogus negative delta.
    return {
      delta: null,
      cumulative: { ...current },
    };
  }

  const inputTokens = current.inputTokens - previous.inputTokens;
  const outputTokens = current.outputTokens - previous.outputTokens;
  if (inputTokens === 0 && outputTokens === 0) {
    return {
      delta: null,
      cumulative: {
        ...previous,
        ...(current.cachedInputTokens !== undefined &&
        current.cachedInputTokens >= (previous.cachedInputTokens ?? 0)
          ? { cachedInputTokens: current.cachedInputTokens }
          : {}),
        ...(current.cacheWriteInputTokens !== undefined &&
        current.cacheWriteInputTokens >= (previous.cacheWriteInputTokens ?? 0)
          ? { cacheWriteInputTokens: current.cacheWriteInputTokens }
          : {}),
        ...(current.reasoningOutputTokens !== undefined &&
        current.reasoningOutputTokens >= (previous.reasoningOutputTokens ?? 0)
          ? { reasoningOutputTokens: current.reasoningOutputTokens }
          : {}),
      },
    };
  }

  const cachedInputTokens =
    current.cachedInputTokens !== undefined &&
    current.cachedInputTokens >= (previous.cachedInputTokens ?? 0)
      ? Math.min(inputTokens, current.cachedInputTokens - (previous.cachedInputTokens ?? 0))
      : undefined;
  const cacheWriteInputTokens =
    current.cacheWriteInputTokens !== undefined &&
    current.cacheWriteInputTokens >= (previous.cacheWriteInputTokens ?? 0)
      ? Math.min(
          inputTokens - (cachedInputTokens ?? 0),
          current.cacheWriteInputTokens - (previous.cacheWriteInputTokens ?? 0),
        )
      : undefined;
  const reasoningOutputTokens =
    current.reasoningOutputTokens !== undefined &&
    current.reasoningOutputTokens >= (previous.reasoningOutputTokens ?? 0)
      ? Math.min(
          outputTokens,
          current.reasoningOutputTokens - (previous.reasoningOutputTokens ?? 0),
        )
      : undefined;
  const totalTokens =
    current.totalTokens >= previous.totalTokens
      ? Math.max(current.totalTokens - previous.totalTokens, inputTokens + outputTokens)
      : inputTokens + outputTokens;

  return {
    delta: {
      inputTokens,
      outputTokens,
      totalTokens,
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {}),
      ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    },
    cumulative: { ...current },
  };
}

export function accumulateSessionTokens(
  previous: CumulativeTokenUsage | null,
  turn: NormalizedPromptUsage,
): CumulativeTokenUsage {
  if (!previous) {
    return { ...turn };
  }
  const inputTokens = safeAdd(previous.inputTokens, turn.inputTokens) ?? previous.inputTokens;
  const outputTokens = safeAdd(previous.outputTokens, turn.outputTokens) ?? previous.outputTokens;
  const totalTokens = safeAdd(previous.totalTokens, turn.totalTokens) ?? previous.totalTokens;
  const cachedInputTokens =
    previous.cachedInputTokens !== undefined || turn.cachedInputTokens !== undefined
      ? (safeAdd(previous.cachedInputTokens ?? 0, turn.cachedInputTokens ?? 0) ??
        previous.cachedInputTokens ??
        turn.cachedInputTokens)
      : undefined;
  const cacheWriteInputTokens =
    previous.cacheWriteInputTokens !== undefined || turn.cacheWriteInputTokens !== undefined
      ? (safeAdd(previous.cacheWriteInputTokens ?? 0, turn.cacheWriteInputTokens ?? 0) ??
        previous.cacheWriteInputTokens ??
        turn.cacheWriteInputTokens)
      : undefined;
  const reasoningOutputTokens =
    previous.reasoningOutputTokens !== undefined || turn.reasoningOutputTokens !== undefined
      ? (safeAdd(previous.reasoningOutputTokens ?? 0, turn.reasoningOutputTokens ?? 0) ??
        previous.reasoningOutputTokens ??
        turn.reasoningOutputTokens)
      : undefined;

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
  };
}

/**
 * Merges `usage_update` context/cost fields with cumulative `PromptResponse.usage` token fields
 * without clearing fields from either source.
 */
export function mergeSessionUsage(
  contextUsage: HostUsage | null,
  cumulativeTokens: CumulativeTokenUsage | null,
): HostUsage | null {
  const merged: HostUsage = {
    ...(contextUsage ?? {}),
    ...(cumulativeTokens ?? {}),
  };
  if (Object.keys(merged).length === 0) return null;
  try {
    return parseHostUsage(merged);
  } catch {
    return null;
  }
}
