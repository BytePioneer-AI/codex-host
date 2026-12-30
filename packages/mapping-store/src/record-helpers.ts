import type { HostThreadId, HostTurnId } from "@codexhost/shared-contracts";
import type {
  StoredThreadRecordV1,
  StoredThreadSummaryV1,
  StoredTurnMappingV1,
  StoredTurnTimingV1,
} from "./records.js";

export function cloneRecord<T>(record: T): T {
  return structuredClone(record);
}

/** Freeze stored summary/delegation records once so read-only catalog listings avoid cloning. */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      deepFreeze(value[index]);
    }
  } else {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

export function toThreadSummary(record: StoredThreadRecordV1): StoredThreadSummaryV1 {
  const { turnMappings: _turnMappings, ...summary } = record;
  return deepFreeze(summary);
}

export function hydrateRecord(
  summary: StoredThreadSummaryV1,
  turnMappings: StoredTurnMappingV1[],
): StoredThreadRecordV1 {
  const { createdAt, updatedAt, ...rest } = summary;
  return { ...rest, turnMappings, createdAt, updatedAt } as StoredThreadRecordV1;
}

export function isAbandonedProvisionalThread(
  record: StoredThreadRecordV1,
  activeGroupThreadIds?: ReadonlySet<HostThreadId>,
): boolean {
  return (
    record.state === "creating" &&
    !record.nativeSessionRef &&
    !record.importSourceRef &&
    (record.pendingInjectedText?.length ?? 0) === 0 &&
    !activeGroupThreadIds?.has(record.hostThreadId)
  );
}

export function nativeSessionKey(ref: { harnessId: string; nativeSessionId: string }): string {
  return `${ref.harnessId}\u0000${ref.nativeSessionId}`;
}

export function nativeTurnKey(mapping: StoredTurnMappingV1): string {
  const ref = mapping.nativeTurnRef;
  return `${ref.harnessId}\u0000${ref.nativeSessionId}\u0000${ref.nativeTurnKey}`;
}

export function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** The same Turns in the same order; what the Harness records about each may differ. */
export function sameTurns(left: StoredTurnMappingV1[], right: StoredTurnMappingV1[]): boolean {
  return (
    left.length === right.length &&
    left.every((mapping, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        mapping.hostTurnId === other.hostTurnId &&
        sameJson(mapping.nativeTurnRef, other.nativeTurnRef)
      );
    })
  );
}

export function retainedTurnTimes(
  turnTimes: StoredThreadRecordV1["turnTimes"],
  retained: readonly StoredTurnMappingV1[],
): StoredThreadRecordV1["turnTimes"] {
  if (!turnTimes) return undefined;
  const keepIds = new Set<string>(retained.map((mapping) => mapping.hostTurnId));
  const kept = Object.fromEntries(
    Object.entries(turnTimes).filter(([turnId]) => keepIds.has(turnId)),
  ) as Record<HostTurnId, StoredTurnTimingV1>;
  return Object.keys(kept).length ? kept : undefined;
}
