import { hostThreadIdSchema, type HostThreadId } from "@codexhost/shared-contracts";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, rename, rm, type FileHandle } from "node:fs/promises";
import { ZodError, z } from "zod";
import { MappingStoreError } from "./errors.js";
import type { StoredDelegationRecordV1 } from "./records.js";

/** Dedicated filename so legacy deprecated `thread-tree-placements.json` files are never resurrected. */
export const THREAD_TREE_PLACEMENTS_FILE = "thread-tree-manual-parents.json";

const isoDateSchema = z.string().refine((value) => !Number.isNaN(Date.parse(value)), {
  message: "Timestamp must be an ISO date",
});

export const storedThreadTreePlacementV1Schema = z
  .object({
    hostThreadId: hostThreadIdSchema,
    parentThreadId: hostThreadIdSchema,
    placedAt: isoDateSchema,
  })
  .strict()
  .refine((entry) => entry.hostThreadId !== entry.parentThreadId, {
    path: ["parentThreadId"],
    message: "Thread tree placement cannot reference itself as parent",
  });

export type StoredThreadTreePlacementV1 = z.infer<typeof storedThreadTreePlacementV1Schema>;

const storedThreadTreePlacementsFileV1Schema = z
  .object({
    formatVersion: z.literal(1),
    placements: z.array(storedThreadTreePlacementV1Schema),
  })
  .strict()
  .refine(
    ({ placements }) =>
      new Set(placements.map((entry) => entry.hostThreadId)).size === placements.length,
    "A Thread can have only one manual tree placement",
  );

function systemErrorCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

export function isThreadTreePlacementParseError(error: unknown): boolean {
  return error instanceof SyntaxError || error instanceof ZodError;
}

export async function readThreadTreePlacementsFile(
  file: string,
): Promise<Map<HostThreadId, StoredThreadTreePlacementV1>> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (systemErrorCode(error) === "ENOENT") return new Map();
    throw error;
  }
  const parsed = storedThreadTreePlacementsFileV1Schema.parse(JSON.parse(raw));
  return new Map(parsed.placements.map((entry) => [entry.hostThreadId, entry]));
}

export async function writeThreadTreePlacementsFile(
  file: string,
  placements: ReadonlyMap<HostThreadId, StoredThreadTreePlacementV1>,
): Promise<Map<HostThreadId, StoredThreadTreePlacementV1>> {
  const ordered = [...placements.values()].sort((a, b) =>
    a.hostThreadId.localeCompare(b.hostThreadId),
  );
  const parsed = storedThreadTreePlacementsFileV1Schema.parse({
    formatVersion: 1,
    placements: ordered,
  });
  const temp = `${file}.tmp-${randomUUID()}`;
  let handle: FileHandle | null = null;
  try {
    handle = await open(temp, "wx", constants.S_IRUSR | constants.S_IWUSR);
    await handle.writeFile(`${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temp, file);
    return new Map(parsed.placements.map((entry) => [entry.hostThreadId, entry]));
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function buildEffectiveParents(
  delegations: ReadonlyMap<HostThreadId, StoredDelegationRecordV1>,
  placements: ReadonlyMap<HostThreadId, StoredThreadTreePlacementV1>,
): Map<HostThreadId, HostThreadId> {
  const effective = new Map<HostThreadId, HostThreadId>();
  for (const delegation of delegations.values()) {
    if (!delegation.detached) {
      effective.set(delegation.childHostThreadId, delegation.parentHostThreadId);
    }
  }
  for (const placement of placements.values()) {
    effective.set(placement.hostThreadId, placement.parentThreadId);
  }
  return effective;
}

function hasCycleFrom(
  start: HostThreadId,
  parents: ReadonlyMap<HostThreadId, HostThreadId>,
): boolean {
  const visited = new Set<HostThreadId>([start]);
  let cursor = parents.get(start);
  while (cursor !== undefined) {
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    cursor = parents.get(cursor);
  }
  return false;
}

export interface ThreadTreePlacementMutationContext {
  readonly file: string;
  readonly nowIso: () => string;
  readonly delegations: ReadonlyMap<HostThreadId, StoredDelegationRecordV1>;
  readonly delegationChildren: ReadonlyMap<HostThreadId, HostThreadId>;
  readonly placements: ReadonlyMap<HostThreadId, StoredThreadTreePlacementV1>;
  readonly persistDetachedDelegation: (record: StoredDelegationRecordV1) => Promise<void>;
}

async function detachDelegationsCausingCycles(
  context: ThreadTreePlacementMutationContext,
  nextPlacements: ReadonlyMap<HostThreadId, StoredThreadTreePlacementV1>,
  candidateChildren: Iterable<HostThreadId>,
): Promise<void> {
  for (const childId of candidateChildren) {
    if (nextPlacements.has(childId)) continue;
    const delegationId = context.delegationChildren.get(childId);
    const delegation = delegationId ? context.delegations.get(delegationId) : undefined;
    if (!delegation || delegation.detached) continue;
    const effective = buildEffectiveParents(context.delegations, nextPlacements);
    if (!hasCycleFrom(childId, effective)) continue;
    // Removing a manual override would resurrect a superseded delegation edge that
    // now forms a cycle (e.g. A->B delegated, B moved under C, A moved under B, C deleted).
    // Detach the superseded delegation so the persisted effective parent graph stays acyclic.
    await context.persistDetachedDelegation({
      ...delegation,
      detached: true as const,
      revision: delegation.revision + 1,
      updatedAt: context.nowIso(),
    });
  }
}

export async function applySetThreadTreePlacement(
  context: ThreadTreePlacementMutationContext,
  hostThreadId: HostThreadId,
  parentThreadId: HostThreadId,
): Promise<{
  nextPlacements: Map<HostThreadId, StoredThreadTreePlacementV1> | null;
  placed: boolean;
  previousParentThreadId: HostThreadId | null;
}> {
  if (hostThreadId === parentThreadId) {
    throw new MappingStoreError(
      "MAPPING_CONFLICT",
      "Cannot attach a Thread under itself or one of its descendants",
    );
  }
  const effectiveParents = buildEffectiveParents(context.delegations, context.placements);
  const previousParentThreadId = effectiveParents.get(hostThreadId) ?? null;
  if (previousParentThreadId === parentThreadId) {
    return { nextPlacements: null, placed: false, previousParentThreadId };
  }
  // Walk up from the target parent to ensure `hostThreadId` is not an ancestor.
  const visited = new Set<HostThreadId>([hostThreadId]);
  let cursor: HostThreadId | undefined = parentThreadId;
  while (cursor !== undefined) {
    if (visited.has(cursor)) {
      throw new MappingStoreError(
        "MAPPING_CONFLICT",
        "Cannot attach a Thread under itself or one of its descendants",
      );
    }
    visited.add(cursor);
    cursor = effectiveParents.get(cursor);
  }
  const next = new Map(context.placements);
  const delegationId = context.delegationChildren.get(hostThreadId);
  const activeDelegation = delegationId ? context.delegations.get(delegationId) : undefined;
  if (
    activeDelegation &&
    !activeDelegation.detached &&
    activeDelegation.parentHostThreadId === parentThreadId
  ) {
    // Placing a delegated child back under its live delegation parent clears the override.
    next.delete(hostThreadId);
  } else {
    next.set(hostThreadId, {
      hostThreadId,
      parentThreadId,
      placedAt: context.nowIso(),
    });
  }
  const nextPlacements = await writeThreadTreePlacementsFile(context.file, next);
  return { nextPlacements, placed: true, previousParentThreadId };
}

export async function applyRemoveThreadTreePlacement(
  context: ThreadTreePlacementMutationContext,
  hostThreadId: HostThreadId,
): Promise<{
  nextPlacements: Map<HostThreadId, StoredThreadTreePlacementV1>;
  removed: StoredThreadTreePlacementV1;
} | null> {
  const existing = context.placements.get(hostThreadId);
  if (!existing) return null;
  const next = new Map(context.placements);
  next.delete(hostThreadId);
  await detachDelegationsCausingCycles(context, next, [hostThreadId]);
  const nextPlacements = await writeThreadTreePlacementsFile(context.file, next);
  return { nextPlacements, removed: existing };
}

export async function applyRemoveThreadTreePlacementsForThread(
  context: ThreadTreePlacementMutationContext,
  hostThreadId: HostThreadId,
): Promise<Map<HostThreadId, StoredThreadTreePlacementV1> | null> {
  const removedChildren: HostThreadId[] = [];
  const next = new Map(context.placements);
  for (const [key, entry] of next) {
    if (key === hostThreadId || entry.parentThreadId === hostThreadId) {
      next.delete(key);
      if (key !== hostThreadId) removedChildren.push(key);
    }
  }
  if (next.size === context.placements.size) return null;
  await detachDelegationsCausingCycles(context, next, removedChildren);
  return writeThreadTreePlacementsFile(context.file, next);
}
