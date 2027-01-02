import { parseHostUsage, type HostUsage } from "@codexhost/harness-adapter";
import type { StoredThreadRecordV1, StoredUsageSnapshotV1 } from "@codexhost/mapping-store";
import type { UsageMeter, UsagePriceLookup } from "@codexhost/session-runtime/usage-metering";
import {
  persistedThreadUsageValuesSchema,
  type PersistedThreadUsageValues,
} from "@codexhost/shared-contracts";

export function hasContextUsage(
  usage:
    | {
        readonly contextUsedTokens?: number | undefined;
        readonly contextWindowTokens?: number | undefined;
        readonly contextUsagePercent?: number | undefined;
      }
    | null
    | undefined,
): boolean {
  return (
    (usage?.contextUsedTokens !== undefined && usage?.contextWindowTokens !== undefined) ||
    usage?.contextUsagePercent !== undefined
  );
}

export function hasTokenUsage(
  usage:
    | {
        readonly inputTokens?: number | undefined;
        readonly cachedInputTokens?: number | undefined;
        readonly cacheWriteInputTokens?: number | undefined;
        readonly outputTokens?: number | undefined;
        readonly reasoningOutputTokens?: number | undefined;
        readonly totalTokens?: number | undefined;
      }
    | null
    | undefined,
): boolean {
  return (
    usage?.inputTokens !== undefined ||
    usage?.cachedInputTokens !== undefined ||
    usage?.cacheWriteInputTokens !== undefined ||
    usage?.outputTokens !== undefined ||
    usage?.reasoningOutputTokens !== undefined ||
    usage?.totalTokens !== undefined
  );
}

export function extractTokenUsageValues(
  values: PersistedThreadUsageValues | null | undefined,
): PersistedThreadUsageValues | null {
  if (!values || !hasTokenUsage(values)) return null;
  const tokens: PersistedThreadUsageValues = {};
  if (values.inputTokens !== undefined) tokens.inputTokens = values.inputTokens;
  if (values.cachedInputTokens !== undefined) tokens.cachedInputTokens = values.cachedInputTokens;
  if (values.cacheWriteInputTokens !== undefined)
    tokens.cacheWriteInputTokens = values.cacheWriteInputTokens;
  if (values.outputTokens !== undefined) tokens.outputTokens = values.outputTokens;
  if (values.reasoningOutputTokens !== undefined)
    tokens.reasoningOutputTokens = values.reasoningOutputTokens;
  if (values.totalTokens !== undefined) tokens.totalTokens = values.totalTokens;
  if (values.cacheHitRatePercent !== undefined)
    tokens.cacheHitRatePercent = values.cacheHitRatePercent;
  return Object.keys(tokens).length > 0 ? tokens : null;
}

export function extractContextUsageValues(
  values: PersistedThreadUsageValues | null | undefined,
): PersistedThreadUsageValues | null {
  if (!values || !hasContextUsage(values)) return null;
  return {
    ...(values.contextUsedTokens !== undefined && values.contextWindowTokens !== undefined
      ? {
          contextUsedTokens: values.contextUsedTokens,
          contextWindowTokens: values.contextWindowTokens,
        }
      : {}),
    ...(values.contextUsagePercent !== undefined
      ? { contextUsagePercent: values.contextUsagePercent }
      : {}),
  };
}

export function extractPersistedUsageValues(
  usage: HostUsage | null,
): PersistedThreadUsageValues | null {
  if (!usage) return null;
  const values: PersistedThreadUsageValues = {};
  if (usage.inputTokens !== undefined) values.inputTokens = usage.inputTokens;
  if (usage.cachedInputTokens !== undefined) values.cachedInputTokens = usage.cachedInputTokens;
  if (usage.cacheWriteInputTokens !== undefined)
    values.cacheWriteInputTokens = usage.cacheWriteInputTokens;
  if (usage.outputTokens !== undefined) values.outputTokens = usage.outputTokens;
  if (usage.reasoningOutputTokens !== undefined)
    values.reasoningOutputTokens = usage.reasoningOutputTokens;
  if (usage.totalTokens !== undefined) values.totalTokens = usage.totalTokens;
  if (usage.totalCostUsd !== undefined) values.totalCostUsd = usage.totalCostUsd;
  if (usage.totalCredits !== undefined) values.totalCredits = usage.totalCredits;
  if (usage.contextUsedTokens !== undefined && usage.contextWindowTokens !== undefined) {
    values.contextUsedTokens = usage.contextUsedTokens;
    values.contextWindowTokens = usage.contextWindowTokens;
  }
  if (usage.contextUsagePercent !== undefined)
    values.contextUsagePercent = usage.contextUsagePercent;
  if (usage.cacheHitRatePercent !== undefined)
    values.cacheHitRatePercent = usage.cacheHitRatePercent;
  if (usage.sessionCacheHitRatePercent !== undefined)
    values.sessionCacheHitRatePercent = usage.sessionCacheHitRatePercent;
  if (usage.costSource !== undefined && usage.totalCostUsd !== undefined) {
    values.costSource = usage.costSource;
    if (usage.costSource === "publicPrice" && usage.unpricedModels?.length) {
      values.unpricedModels = [...usage.unpricedModels];
    }
  }
  if (Object.keys(values).length === 0) return null;
  const parsed = persistedThreadUsageValuesSchema.safeParse(values);
  return parsed.success ? parsed.data : null;
}

export function isStoredUsageSnapshotValidForRecord(
  saved: StoredUsageSnapshotV1 | null | undefined,
  record: StoredThreadRecordV1,
): saved is StoredUsageSnapshotV1 {
  if (
    !saved ||
    record.state !== "ready" ||
    !record.nativeSessionRef ||
    JSON.stringify(saved.nativeSessionRef) !== JSON.stringify(record.nativeSessionRef)
  ) {
    return false;
  }
  if (saved.turnCount !== undefined && record.turnMappings.length < saved.turnCount) {
    return false;
  }
  if (
    saved.lastHostTurnId !== undefined &&
    !record.turnMappings.some((mapping) => mapping.hostTurnId === saved.lastHostTurnId)
  ) {
    return false;
  }
  return true;
}

export function validPersistedUsageSnapshot(
  record: StoredThreadRecordV1,
): StoredUsageSnapshotV1 | null {
  return isStoredUsageSnapshotValidForRecord(record.usageSnapshot, record)
    ? record.usageSnapshot
    : null;
}

export function initialRestoredUsageSnapshot(
  record: StoredThreadRecordV1,
  initialUsage: HostUsage | null,
): StoredUsageSnapshotV1 | null {
  const saved = validPersistedUsageSnapshot(record);
  if (!saved) return null;
  if (!initialUsage) return saved;
  return nextRestoredUsageSnapshotAfterLiveUsage(saved, initialUsage);
}

export function nextRestoredUsageSnapshotAfterLiveUsage(
  current: StoredUsageSnapshotV1 | null,
  liveUsage: HostUsage | null,
): StoredUsageSnapshotV1 | null {
  if (!current || liveUsage === null) return null;
  const keepContext = !hasContextUsage(liveUsage)
    ? extractContextUsageValues(current.values)
    : null;
  const keepTokens =
    !hasTokenUsage(liveUsage) && liveUsage.tokenUsageUnknown !== true
      ? extractTokenUsageValues(current.values)
      : null;
  const retained: PersistedThreadUsageValues = {
    ...(keepTokens ?? {}),
    ...(keepContext ?? {}),
  };
  return Object.keys(retained).length > 0 ? { ...current, values: retained } : null;
}

/** Drop pre-compaction context occupancy from a restored cold snapshot while keeping cumulative totals. */
export function clearRestoredUsageSnapshotContext(
  current: StoredUsageSnapshotV1 | null,
): StoredUsageSnapshotV1 | null {
  if (!current || !hasContextUsage(current.values)) return current;
  const {
    contextUsedTokens: _used,
    contextWindowTokens: _window,
    contextUsagePercent: _percent,
    ...rest
  } = current.values;
  const parsed =
    Object.keys(rest).length > 0 ? persistedThreadUsageValuesSchema.safeParse(rest) : null;
  return parsed?.success ? { ...current, values: parsed.data } : null;
}

/** Clear stale cold-restored context occupancy after a succeeded compaction and schedule persistence. */
export function clearRestoredContextAfterCompaction<
  TThread extends {
    readonly latestUsage: HostUsage | null;
    readonly usageMeter: UsageMeter;
    restoredUsageSnapshot: StoredUsageSnapshotV1 | null;
    usageSnapshotCleared: boolean;
  },
>(thread: TThread, scheduleUsageSnapshotFlush: (thread: TThread) => void): boolean {
  const next = clearRestoredUsageSnapshotContext(thread.restoredUsageSnapshot);
  if (next === thread.restoredUsageSnapshot) return false;
  thread.restoredUsageSnapshot = next;
  if (
    next === null &&
    extractPersistedUsageValues(thread.latestUsage) === null &&
    !thread.usageMeter.metered
  ) {
    thread.usageSnapshotCleared = true;
  }
  scheduleUsageSnapshotFlush(thread);
  return true;
}

function omitUndefined<T extends Record<string, unknown>>(value: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

export function mergePersistedUsageSnapshot(
  snapshot: PersistedThreadUsageValues | null,
  measurementsUsage: HostUsage | null,
): HostUsage | null {
  if (!snapshot) return measurementsUsage;
  const merged = {
    ...omitUndefined(snapshot),
    ...(measurementsUsage ? omitUndefined(measurementsUsage as Record<string, unknown>) : {}),
  };
  try {
    return parseHostUsage(merged);
  } catch {
    return measurementsUsage;
  }
}

export function isIncompleteUsageReplayForConfirmedSnapshot(thread: {
  readonly record: StoredThreadRecordV1;
  readonly usageHistoryComplete: boolean | null;
  readonly hasLiveUsageObservation: boolean;
  readonly usageSnapshotCleared: boolean;
  readonly latestUsage?: HostUsage | null;
}): boolean {
  if (
    thread.usageSnapshotCleared ||
    thread.latestUsage?.tokenUsageUnknown === true ||
    thread.hasLiveUsageObservation ||
    thread.usageHistoryComplete !== false
  ) {
    return false;
  }
  const saved = validPersistedUsageSnapshot(thread.record);
  if (!saved) return false;
  const lastHostTurnId = thread.record.turnMappings.at(-1)?.hostTurnId;
  return (
    (saved.turnCount === undefined || saved.turnCount === thread.record.turnMappings.length) &&
    saved.lastHostTurnId === lastHostTurnId
  );
}

export function deriveExternalThreadUsage(
  thread: {
    readonly record: StoredThreadRecordV1;
    readonly latestUsage: HostUsage | null;
    readonly usageMeter: UsageMeter;
    readonly restoredUsageSnapshot: StoredUsageSnapshotV1 | null;
  },
  prices: UsagePriceLookup,
): HostUsage | null {
  const derived = thread.usageMeter.derive(thread.latestUsage, prices);
  const restored = isStoredUsageSnapshotValidForRecord(thread.restoredUsageSnapshot, thread.record)
    ? thread.restoredUsageSnapshot.values
    : null;
  if (!restored) return derived;
  if (thread.latestUsage === null && !thread.usageMeter.metered) {
    return mergePersistedUsageSnapshot(restored, derived);
  }
  const fallback: PersistedThreadUsageValues = {
    ...(!hasTokenUsage(derived) && thread.latestUsage?.tokenUsageUnknown !== true
      ? (extractTokenUsageValues(restored) ?? {})
      : {}),
    ...(!hasContextUsage(derived) ? (extractContextUsageValues(restored) ?? {}) : {}),
  };
  if (Object.keys(fallback).length === 0) return derived;
  return mergePersistedUsageSnapshot(fallback, derived);
}
