import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { UpdateRunningTask } from "@codexhost/shared-contracts";
import type { ExternalThread } from "./external-thread-runtime.js";

export const UPDATE_RECOVERY_MANIFEST_FILENAME = "update-recovery-v1.json";
export const UPDATE_RECOVERY_MANIFEST_VERSION = 1;
export const UPDATE_SHUTDOWN_CANCEL_BUDGET_MS = 4_000;
const UPDATE_RECOVERY_MANIFEST_MAX_BYTES = 512 * 1024;

export const updateRecoveryThreadSnapshotSchema = z.strictObject({
  threadId: z.string().min(1).max(1_024),
  harnessId: z.string().min(1).max(128),
  title: z.string().max(500),
  turnId: z.string().min(1).max(1_024).nullable(),
  parentThreadId: z.string().min(1).max(1_024).nullable(),
  wasWaitingForInteraction: z.boolean(),
  interruptedAtMs: z.number().int().nonnegative(),
});

export const updateRecoveryManifestSchema = z.strictObject({
  version: z.literal(UPDATE_RECOVERY_MANIFEST_VERSION),
  fromVersion: z.string().min(1).max(64),
  toVersion: z.string().min(1).max(64),
  createdAtMs: z.number().int().nonnegative(),
  autoResume: z.boolean(),
  threads: z.array(updateRecoveryThreadSnapshotSchema),
});

export type UpdateRecoveryThreadSnapshot = z.infer<typeof updateRecoveryThreadSnapshotSchema>;
export type UpdateRecoveryManifest = z.infer<typeof updateRecoveryManifestSchema>;

export function updateRecoveryManifestPath(dataDirectory: string): string {
  return path.join(dataDirectory, UPDATE_RECOVERY_MANIFEST_FILENAME);
}

/** Atomically persists `<dataDir>/update-recovery-v1.json` with owner-only permissions. */
export async function writeUpdateRecoveryManifest(
  dataDirectory: string,
  manifest: UpdateRecoveryManifest,
): Promise<string> {
  const validated = updateRecoveryManifestSchema.parse(manifest);
  const target = updateRecoveryManifestPath(dataDirectory);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, target);
    return target;
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function parseBoundedRegularManifest(
  filePath: string,
): Promise<UpdateRecoveryManifest | null> {
  let stats;
  try {
    stats = await lstat(filePath);
  } catch {
    return null;
  }
  if (
    !stats.isFile() ||
    stats.isSymbolicLink() ||
    stats.size > UPDATE_RECOVERY_MANIFEST_MAX_BYTES
  ) {
    return null;
  }
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = updateRecoveryManifestSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Reads `<dataDir>/update-recovery-v1.json` without removing it; returns null if absent or invalid. */
export async function readUpdateRecoveryManifest(
  dataDirectory: string,
): Promise<UpdateRecoveryManifest | null> {
  return parseBoundedRegularManifest(updateRecoveryManifestPath(dataDirectory));
}

/**
 * Atomically claims and removes `<dataDir>/update-recovery-v1.json` so concurrent
 * startup paths cannot double-consume recovery instructions.
 */
export async function consumeUpdateRecoveryManifest(
  dataDirectory: string,
): Promise<UpdateRecoveryManifest | null> {
  const target = updateRecoveryManifestPath(dataDirectory);
  const claimed = `${target}.${randomUUID()}.consuming`;
  try {
    await rename(target, claimed);
  } catch {
    return null;
  }
  try {
    return await parseBoundedRegularManifest(claimed);
  } finally {
    await rm(claimed, { force: true }).catch(() => undefined);
  }
}

/**
 * Sends `turn.cancel` in parallel to active External sessions under a single total
 * wall-clock budget so Harnesses can flush completed tools/messages before `close()`.
 */
export async function cancelActiveExternalTurnsBounded(
  threads: readonly Pick<
    ExternalThread,
    "session" | "activeTurnId" | "admittingTurnId" | "sessionUnavailable"
  >[],
  budgetMs = UPDATE_SHUTDOWN_CANCEL_BUDGET_MS,
): Promise<void> {
  const targets = threads.filter((thread) => {
    if (thread.sessionUnavailable) return false;
    return (thread.activeTurnId ?? thread.admittingTurnId) !== null;
  });
  if (targets.length === 0) return;

  const cancelAll = Promise.allSettled(
    targets.map(async (thread) => {
      const turnId = thread.activeTurnId ?? thread.admittingTurnId;
      if (turnId === null) return;
      try {
        await thread.session.execute({ type: "turn.cancel", turnId });
      } catch {
        // Individual session cancellation failures must not block sibling sessions or shutdown.
      }
    }),
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, budgetMs));
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as { unref?: () => void }).unref?.();
    }
  });
  try {
    await Promise.race([cancelAll, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Deduplicates active task snapshots by threadId while preserving the richest metadata. */
export function mergeUpdateRunningTasks(
  lists: readonly (readonly UpdateRunningTask[])[],
): UpdateRunningTask[] {
  const byThreadId = new Map<string, UpdateRunningTask>();
  for (const list of lists) {
    for (const task of list) {
      const existing = byThreadId.get(task.threadId);
      if (!existing) {
        byThreadId.set(task.threadId, task);
        continue;
      }
      byThreadId.set(task.threadId, {
        ...existing,
        title: existing.title || task.title,
        startedAtMs: Math.min(existing.startedAtMs, task.startedAtMs),
        waitable: existing.waitable || task.waitable,
        kind: existing.kind === "subagent" || task.kind === "subagent" ? "subagent" : "turn",
        ...((existing.parentThreadId ?? task.parentThreadId)
          ? { parentThreadId: existing.parentThreadId ?? task.parentThreadId }
          : {}),
      });
    }
  }
  return [...byThreadId.values()];
}

/** Deduplicates interrupted thread snapshots by threadId while preserving richer metadata. */
export function mergeUpdateRecoveryThreads(
  lists: readonly (readonly UpdateRecoveryThreadSnapshot[])[],
): UpdateRecoveryThreadSnapshot[] {
  const byThreadId = new Map<string, UpdateRecoveryThreadSnapshot>();
  for (const list of lists) {
    for (const entry of list) {
      const existing = byThreadId.get(entry.threadId);
      if (!existing) {
        byThreadId.set(entry.threadId, entry);
        continue;
      }
      byThreadId.set(entry.threadId, {
        ...existing,
        title: existing.title || entry.title,
        turnId: existing.turnId ?? entry.turnId,
        parentThreadId: existing.parentThreadId ?? entry.parentThreadId,
        wasWaitingForInteraction:
          existing.wasWaitingForInteraction || entry.wasWaitingForInteraction,
        interruptedAtMs: Math.min(existing.interruptedAtMs, entry.interruptedAtMs),
      });
    }
  }
  return [...byThreadId.values()];
}

export interface HostActiveTaskSource {
  externalThreads: readonly Pick<
    ExternalThread,
    | "id"
    | "harnessId"
    | "running"
    | "activeTurnId"
    | "admittingTurnId"
    | "record"
    | "retainedPreview"
  >[];
  officialActiveTurns: ReadonlyMap<string, string>;
  officialOwnerActiveThreadIds: readonly string[];
  officialOwnerActiveTurnId(threadId: string): string | undefined;
  isDelegatedChild(threadId: string): boolean;
  isWaitingForInteraction(threadId: string): boolean;
  startedAtMsMap: Map<string, number>;
  delegationParents?: ReadonlyMap<string, string>;
  nowMs?: number;
}

function isExternalThreadActive(
  thread: Pick<ExternalThread, "running" | "activeTurnId" | "admittingTurnId">,
): boolean {
  return thread.running || thread.activeTurnId !== null || thread.admittingTurnId !== null;
}

function resolveStartedAtMs(map: Map<string, number>, threadId: string, nowMs: number): number {
  const existing = map.get(threadId);
  if (existing !== undefined) return existing;
  map.set(threadId, nowMs);
  return nowMs;
}

/** Collects waitable active Turn/Subagent task snapshots from a Host instance and prunes stale start times. */
export function collectHostRunningTasks(source: HostActiveTaskSource): UpdateRunningTask[] {
  const nowMs = source.nowMs ?? Date.now();
  const tasks: UpdateRunningTask[] = [];
  const activeIds = new Set<string>();

  for (const thread of source.externalThreads) {
    if (!isExternalThreadActive(thread)) continue;
    activeIds.add(thread.id);
    const parentThreadId =
      thread.record.subagent?.parentHostThreadId ??
      thread.record.attachedToThreadId ??
      source.delegationParents?.get(thread.id);
    const isSubagent = Boolean(thread.record.subagent) || source.isDelegatedChild(thread.id);
    tasks.push({
      threadId: thread.id,
      title: (thread.record.title || thread.retainedPreview || "").slice(0, 500),
      harnessId: thread.harnessId,
      startedAtMs: resolveStartedAtMs(source.startedAtMsMap, thread.id, nowMs),
      waitable: true,
      kind: isSubagent ? "subagent" : "turn",
      ...(parentThreadId ? { parentThreadId } : {}),
    });
  }

  const officialIds = new Set([
    ...source.officialActiveTurns.keys(),
    ...source.officialOwnerActiveThreadIds,
  ]);
  for (const threadId of officialIds) {
    activeIds.add(threadId);
    const parentThreadId = source.delegationParents?.get(threadId);
    const isSubagent = source.isDelegatedChild(threadId) || Boolean(parentThreadId);
    tasks.push({
      threadId,
      title: "",
      harnessId: "codex",
      startedAtMs: resolveStartedAtMs(source.startedAtMsMap, threadId, nowMs),
      waitable: true,
      kind: isSubagent ? "subagent" : "turn",
      ...(parentThreadId ? { parentThreadId } : {}),
    });
  }

  for (const id of [...source.startedAtMsMap.keys()]) {
    if (!activeIds.has(id)) source.startedAtMsMap.delete(id);
  }
  return mergeUpdateRunningTasks([tasks]);
}

/** Collects interrupted thread recovery snapshots from a Host instance at update-shutdown time. */
export function collectHostRecoveryThreads(
  source: HostActiveTaskSource,
): UpdateRecoveryThreadSnapshot[] {
  const nowMs = source.nowMs ?? Date.now();
  const snapshots: UpdateRecoveryThreadSnapshot[] = [];

  for (const thread of source.externalThreads) {
    if (!isExternalThreadActive(thread)) continue;
    const parentThreadId =
      thread.record.subagent?.parentHostThreadId ??
      thread.record.attachedToThreadId ??
      source.delegationParents?.get(thread.id) ??
      null;
    snapshots.push({
      threadId: thread.id,
      harnessId: thread.harnessId,
      title: (thread.record.title || thread.retainedPreview || "").slice(0, 500),
      turnId: thread.activeTurnId ?? thread.admittingTurnId ?? null,
      parentThreadId,
      wasWaitingForInteraction: source.isWaitingForInteraction(thread.id),
      interruptedAtMs: nowMs,
    });
  }

  const officialIds = new Set([
    ...source.officialActiveTurns.keys(),
    ...source.officialOwnerActiveThreadIds,
  ]);
  for (const threadId of officialIds) {
    snapshots.push({
      threadId,
      harnessId: "codex",
      title: "",
      turnId:
        source.officialActiveTurns.get(threadId) ??
        source.officialOwnerActiveTurnId(threadId) ??
        null,
      parentThreadId: source.delegationParents?.get(threadId) ?? null,
      wasWaitingForInteraction: source.isWaitingForInteraction(threadId),
      interruptedAtMs: nowMs,
    });
  }

  return mergeUpdateRecoveryThreads([snapshots]);
}

export interface HostUpdateShutdownOptions {
  fromVersion?: string;
  toVersion?: string;
  autoResume?: boolean;
  dataDirectory?: string;
  cancelBudgetMs?: number;
  additionalThreads?: readonly UpdateRecoveryThreadSnapshot[];
  additionalExternalThreads?: readonly Pick<
    ExternalThread,
    "session" | "activeTurnId" | "admittingTurnId" | "sessionUnavailable"
  >[];
}

export async function runHostUpdateShutdown(input: {
  source: HostActiveTaskSource;
  externalThreads: readonly Pick<
    ExternalThread,
    "session" | "activeTurnId" | "admittingTurnId" | "sessionUnavailable"
  >[];
  fromVersion: string;
  toVersion: string;
  autoResume: boolean;
  dataDirectory: string;
  cancelBudgetMs?: number;
  additionalThreads?: readonly UpdateRecoveryThreadSnapshot[];
  nowMs?: number;
}): Promise<UpdateRecoveryManifest> {
  const nowMs = input.nowMs ?? Date.now();
  const threads = mergeUpdateRecoveryThreads([
    collectHostRecoveryThreads({ ...input.source, nowMs }),
    input.additionalThreads ?? [],
  ]);
  const manifest: UpdateRecoveryManifest = {
    version: UPDATE_RECOVERY_MANIFEST_VERSION,
    fromVersion: input.fromVersion,
    toVersion: input.toVersion,
    createdAtMs: nowMs,
    autoResume: input.autoResume,
    threads,
  };
  await writeUpdateRecoveryManifest(input.dataDirectory, manifest);
  await cancelActiveExternalTurnsBounded(input.externalThreads, input.cancelBudgetMs);
  return manifest;
}

export async function readDelegationParentMap(
  listDelegations: () => Promise<
    readonly { childHostThreadId: string; parentHostThreadId: string }[]
  >,
): Promise<Map<string, string>> {
  const delegations = await listDelegations().catch(() => []);
  return new Map(
    delegations.map((entry) => [entry.childHostThreadId, entry.parentHostThreadId] as const),
  );
}
