import type { HostTurnId } from "@codexhost/shared-contracts";

import type {
  RemoveFailedTurnsInput,
  StoredThreadRecordV1,
  StoredTurnMappingV1,
} from "./records.js";

function pruneFailedTurnSubmissions(
  submissions: StoredThreadRecordV1["failedTurnSubmissions"],
  keptFailedTurns: StoredThreadRecordV1["failedTurns"],
): StoredThreadRecordV1["failedTurnSubmissions"] {
  if (!submissions) return undefined;
  const keptIds = new Set<string>(keptFailedTurns?.map(({ hostTurnId }) => hostTurnId) ?? []);
  const entries = Object.entries(submissions).filter(([hostTurnId]) => keptIds.has(hostTurnId));
  return entries.length > 0
    ? (Object.fromEntries(entries) as Record<HostTurnId, string>)
    : undefined;
}

/** Retain only failed Turns that precede a rollback boundary and are not explicitly removed. */
export function failuresBeforeRollback(
  record: StoredThreadRecordV1,
  retained: StoredTurnMappingV1[],
  extraRemovedIds?: readonly HostTurnId[],
): {
  failedTurns: StoredThreadRecordV1["failedTurns"];
  failedTurnSubmissions: StoredThreadRecordV1["failedTurnSubmissions"];
} {
  if (!record.failedTurns) {
    return {
      failedTurns: undefined,
      failedTurnSubmissions: undefined,
    };
  }
  const undone = new Set<string>(
    record.turnMappings.slice(retained.length).map(({ hostTurnId }) => hostTurnId),
  );
  const extraRemoved = extraRemovedIds?.length ? new Set<string>(extraRemovedIds) : undefined;
  const kept = record.failedTurns
    .filter(
      ({ hostTurnId, afterTurnId }) =>
        !undone.has(hostTurnId) &&
        !extraRemoved?.has(hostTurnId) &&
        (afterTurnId === undefined || !undone.has(afterTurnId)),
    )
    .map((failure) => ({
      ...failure,
      nativeTurnRef: retained.find(({ hostTurnId }) => hostTurnId === failure.hostTurnId)
        ?.nativeTurnRef,
    }));
  const failedTurns = kept.length > 0 ? kept : undefined;
  return {
    failedTurns,
    failedTurnSubmissions: pruneFailedTurnSubmissions(record.failedTurnSubmissions, failedTurns),
  };
}

/** Validate and drop unmapped Host-only failed Turns without mutating Native history mappings. */
export function removeUnmappedFailedTurns(
  current: StoredThreadRecordV1,
  input: RemoveFailedTurnsInput,
  conflict: (message: string) => Error,
): StoredThreadRecordV1 | null {
  if (current.revision !== input.expectedRevision) {
    throw conflict("Failed-Turn removal source is stale");
  }
  if (input.hostTurnIds.length === 0) return null;
  const removeIds = new Set<string>(input.hostTurnIds);
  if (current.turnMappings.some(({ hostTurnId }) => removeIds.has(hostTurnId))) {
    throw conflict("Cannot remove a Turn that has Native history");
  }
  const previousFailures = current.failedTurns ?? [];
  const kept = previousFailures.filter(({ hostTurnId }) => !removeIds.has(hostTurnId));
  const nextFailedTurns = kept.length > 0 ? kept : undefined;
  const nextSubmissions = pruneFailedTurnSubmissions(
    current.failedTurnSubmissions,
    nextFailedTurns,
  );
  const previousSubmissionCount = current.failedTurnSubmissions
    ? Object.keys(current.failedTurnSubmissions).length
    : 0;
  const nextSubmissionCount = nextSubmissions ? Object.keys(nextSubmissions).length : 0;
  if (kept.length === previousFailures.length && nextSubmissionCount === previousSubmissionCount) {
    return null;
  }
  return {
    ...current,
    failedTurns: nextFailedTurns,
    failedTurnSubmissions: nextSubmissions,
  };
}
