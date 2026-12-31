import { hostThreadIdSchema, type HostThreadId } from "@codexhost/shared-contracts";
import { MappingStoreError } from "./errors.js";
import {
  storedDelegationRecordV1Schema,
  type CreateDelegationInput,
  type DelegationStatus,
  type FindRecentDelegationInput,
  type StoredDelegationRecordV1,
} from "./records.js";

const TERMINAL_DELEGATION_STATUSES = new Set<DelegationStatus>([
  "completed",
  "failed",
  "interrupted",
]);

/** Returns the updated delegation record for a status transition, or `null` for a no-op. */
export function buildUpdatedDelegationStatusRecord(
  current: StoredDelegationRecordV1 | undefined,
  status: DelegationStatus,
  now: Date,
): StoredDelegationRecordV1 | null {
  if (!current) {
    throw new MappingStoreError("DELEGATION_NOT_FOUND", "Delegation was not found");
  }
  if (current.status === status) return null;
  if (
    TERMINAL_DELEGATION_STATUSES.has(current.status) &&
    !TERMINAL_DELEGATION_STATUSES.has(status)
  ) {
    return null;
  }
  return storedDelegationRecordV1Schema.parse({
    ...current,
    revision: current.revision + 1,
    status,
    updatedAt: now.toISOString(),
  }) as StoredDelegationRecordV1;
}

export interface CreateDelegationContext {
  delegations: ReadonlyMap<HostThreadId, StoredDelegationRecordV1>;
  delegationChildren: ReadonlyMap<HostThreadId, HostThreadId>;
  delegationRequests: ReadonlyMap<string, HostThreadId>;
  input: CreateDelegationInput;
  now: Date;
}

/** Validates uniqueness invariants and constructs a new persisted delegation record. */
export function buildCreatedDelegationRecord(
  context: CreateDelegationContext,
): StoredDelegationRecordV1 {
  const { input } = context;
  if (context.delegations.has(input.delegationId)) {
    throw new MappingStoreError("DUPLICATE_DELEGATION_ID", "Delegation ID already exists");
  }
  if (context.delegationChildren.has(input.childHostThreadId)) {
    throw new MappingStoreError("MAPPING_CONFLICT", "Child Thread already has a Delegation");
  }
  if (input.requestId && context.delegationRequests.has(input.requestId)) {
    throw new MappingStoreError("DUPLICATE_CREATE_REQUEST", "Delegation Request ID already exists");
  }
  const timestamp = context.now.toISOString();
  return storedDelegationRecordV1Schema.parse({
    formatVersion: 1,
    revision: 1,
    ...input,
    status: input.status ?? "creating",
    createdAt: timestamp,
    updatedAt: timestamp,
  }) as StoredDelegationRecordV1;
}

export interface ReparentDelegationsContext {
  delegations: ReadonlyMap<HostThreadId, StoredDelegationRecordV1>;
  delegationChildren: ReadonlyMap<HostThreadId, HostThreadId>;
  fromParentHostThreadId: HostThreadId;
  toParentHostThreadId: HostThreadId;
  replaceDelegationFile: (record: StoredDelegationRecordV1) => Promise<void>;
  setDelegation: (delegationId: HostThreadId, record: StoredDelegationRecordV1) => void;
  onError?: ((error: unknown, delegationId: HostThreadId) => void) | undefined;
}

/**
 * Selects live direct children of `fromParent` that can move under `toParent` without
 * introducing a self-loop or cycle. Detached records are excluded from both candidate matching
 * and ancestor traversal because they no longer represent live parent edges.
 */
export function selectReparentDelegationCandidates(
  delegations: ReadonlyMap<HostThreadId, StoredDelegationRecordV1>,
  delegationChildren: ReadonlyMap<HostThreadId, HostThreadId>,
  fromParent: HostThreadId,
  toParent: HostThreadId,
): StoredDelegationRecordV1[] {
  const targetAncestors = new Set<HostThreadId>();
  let ancestor: HostThreadId | undefined = toParent;
  while (ancestor && !targetAncestors.has(ancestor)) {
    targetAncestors.add(ancestor);
    const delegationId = delegationChildren.get(ancestor);
    const record = delegationId ? delegations.get(delegationId) : undefined;
    ancestor = record && !record.detached ? record.parentHostThreadId : undefined;
  }
  return [...delegations.values()].filter(
    (record) =>
      !record.detached &&
      record.parentHostThreadId === fromParent &&
      !targetAncestors.has(record.childHostThreadId),
  );
}

/**
 * Rewrites persisted direct child delegation edges from `fromParentHostThreadId` to
 * `toParentHostThreadId`, preserving `createdAt` / `updatedAt` timestamps.
 */
export async function applyReparentDelegations(
  context: ReparentDelegationsContext,
): Promise<StoredDelegationRecordV1[]> {
  const fromParent = hostThreadIdSchema.parse(context.fromParentHostThreadId);
  const toParent = hostThreadIdSchema.parse(context.toParentHostThreadId);
  if (fromParent === toParent) return [];
  const candidates = selectReparentDelegationCandidates(
    context.delegations,
    context.delegationChildren,
    fromParent,
    toParent,
  );
  const updated: StoredDelegationRecordV1[] = [];
  for (const current of candidates) {
    const next = storedDelegationRecordV1Schema.parse({
      ...current,
      revision: current.revision + 1,
      parentHostThreadId: toParent,
    }) as StoredDelegationRecordV1;
    try {
      await context.replaceDelegationFile(next);
      context.setDelegation(current.delegationId, next);
      updated.push(structuredClone(next));
    } catch (error) {
      if (!context.onError) throw error;
      context.onError(error, current.delegationId);
    }
  }
  return updated;
}

export function findRecentDelegationRecord(
  delegations: Iterable<StoredDelegationRecordV1>,
  input: FindRecentDelegationInput,
): StoredDelegationRecordV1 | null {
  const threshold = input.since.getTime();
  return (
    [...delegations]
      .filter(
        (record) =>
          record.parentHostThreadId === input.parentHostThreadId &&
          record.targetHarnessId === input.targetHarnessId &&
          record.taskDigest === input.taskDigest &&
          Date.parse(record.createdAt) >= threshold,
      )
      .toSorted((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0] ??
    null
  );
}

export function buildDetachedDelegationRecord(
  current: StoredDelegationRecordV1 | undefined,
  now: Date,
): StoredDelegationRecordV1 | null {
  if (!current || current.detached || current.status === "creating") return null;
  return {
    ...current,
    detached: true as const,
    revision: current.revision + 1,
    updatedAt: now.toISOString(),
  };
}
