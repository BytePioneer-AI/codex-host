import type { DelegationStatus, StoredDelegationRecordV1 } from "@codexhost/mapping-store";

/** Delegation statuses that mean the child Thread is still working on its task. */
export const BUSY_DELEGATION_STATUSES: ReadonlySet<DelegationStatus> = new Set([
  "creating",
  "running",
]);

/** Whether a Delegation has not reached a settled state yet. */
export function isBusyDelegationStatus(status: DelegationStatus): boolean {
  return BUSY_DELEGATION_STATUSES.has(status);
}

/**
 * Child Thread ids whose persisted Delegation has not reached a settled state.
 *
 * A Delegation that finished is locked to its terminal status by the store, so a
 * busy lookup never resurrects a completed / failed / interrupted child.
 */
export function busyDelegationChildIds(
  delegations: readonly StoredDelegationRecordV1[],
): ReadonlySet<string> {
  return new Set(
    delegations
      .filter((delegation) => BUSY_DELEGATION_STATUSES.has(delegation.status))
      .map((delegation) => delegation.childHostThreadId),
  );
}
