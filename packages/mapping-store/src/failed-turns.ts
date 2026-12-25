import type { HostTurnId } from "@codexhost/shared-contracts";

import type { StoredThreadRecordV1 } from "./records.js";

export type RemoveUnmappedFailedTurnsResult =
  { ok: true; record: StoredThreadRecordV1 | null } | { ok: false; message: string };

/**
 * Remove durable failed Turns only when they are confirmed unmapped (not in `turnMappings`,
 * no `nativeTurnRef`, and no `failedTurnSubmissions` entry). Returns `null` when none of the
 * target IDs are persisted (for example, a live-only failure whose write failed).
 */
export function withoutUnmappedFailedTurns(
  record: StoredThreadRecordV1,
  expectedRevision: number,
  hostTurnIds: readonly HostTurnId[],
): RemoveUnmappedFailedTurnsResult {
  if (record.revision !== expectedRevision) {
    return { ok: false, message: "Failed Turn removal source is stale" };
  }
  const targets = new Set<HostTurnId>(hostTurnIds);
  if (!targets.size) return { ok: true, record: null };
  const mappedIds = new Set<string>(record.turnMappings.map(({ hostTurnId }) => hostTurnId));
  for (const target of targets) {
    if (mappedIds.has(target)) {
      return { ok: false, message: "Cannot remove a Turn that has a Native mapping" };
    }
    if (record.failedTurnSubmissions?.[target]) {
      return { ok: false, message: "Cannot remove a failed Turn with a pending submission ID" };
    }
  }
  const durable = record.failedTurns;
  if (!durable?.length) return { ok: true, record: null };
  for (const failure of durable) {
    if (targets.has(failure.hostTurnId) && failure.nativeTurnRef) {
      return { ok: false, message: "Cannot remove a failed Turn with a Native Turn reference" };
    }
  }
  const kept = durable.filter((failure) => !targets.has(failure.hostTurnId));
  if (kept.length === durable.length) return { ok: true, record: null };
  return {
    ok: true,
    record: {
      ...record,
      failedTurns: kept.length ? kept : undefined,
    },
  };
}
