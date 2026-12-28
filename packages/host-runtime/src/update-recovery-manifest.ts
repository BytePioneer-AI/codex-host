import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { UpdateRunningTask } from "@codexhost/shared-contracts";
import {
  SHARED_DELEGATION_METHOD,
  isSharedDelegationAdmissionOperation,
} from "./shared-delegation.js";
import type { ExternalThread } from "./external-thread-runtime.js";

export const UPDATE_RECOVERY_MANIFEST_FILENAME = "update-recovery-v1.json";
export const UPDATE_RECOVERY_MANIFEST_VERSION = 1;
export const UPDATE_SHUTDOWN_CANCEL_BUDGET_MS = 4_000;
export const UPDATE_RECOVERY_MANIFEST_MAX_BYTES = 512 * 1024;
export const UNOBSERVED_SUBAGENT_REFRESH_CONCURRENCY = 2;
export const UNOBSERVED_SUBAGENT_REFRESH_TIMEOUT_MS = 5_000;

const NEW_TASK_ADMISSION_METHODS: ReadonlySet<string> = new Set([
  "turn/start",
  "turn/steer",
  "thread/start",
  "thread/fork",
  "thread/queue/add",
  "thread/queue/start",
  "codexhost/thread/queue/send-now",
  "codexhost/thread/command/execute",
  "review/start",
  "thread/realtime/start",
  "thread/goal/set",
]);

/** Returns true for RPC methods/operations that admit or trigger a new Turn or task. */
export function isNewTaskAdmissionMethod(method: string, params?: unknown): boolean {
  if (NEW_TASK_ADMISSION_METHODS.has(method)) return true;
  if (method === SHARED_DELEGATION_METHOD) return isSharedDelegationAdmissionOperation(params);
  return false;
}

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
  const serialized = `${JSON.stringify(validated, null, 2)}\n`;
  const byteLength = Buffer.byteLength(serialized, "utf8");
  if (byteLength > UPDATE_RECOVERY_MANIFEST_MAX_BYTES) {
    throw new Error(
      `Update recovery manifest (${byteLength} bytes) exceeds maximum size (${UPDATE_RECOVERY_MANIFEST_MAX_BYTES} bytes)`,
    );
  }
  const target = updateRecoveryManifestPath(dataDirectory);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporary, serialized, {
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

export type CancelableExternalThread = Pick<
  ExternalThread,
  "session" | "activeTurnId" | "admittingTurnId" | "sessionUnavailable"
>;

export interface ExternalTurnCancelTarget {
  session: ExternalThread["session"];
  turnId: NonNullable<ExternalThread["activeTurnId"]>;
}

function captureExternalTurnCancelTargets(
  threads: readonly CancelableExternalThread[],
): ExternalTurnCancelTarget[] {
  const targets: ExternalTurnCancelTarget[] = [];
  for (const thread of threads) {
    if (thread.sessionUnavailable) continue;
    const turnId = thread.activeTurnId ?? thread.admittingTurnId;
    if (turnId === null) continue;
    targets.push({ session: thread.session, turnId });
  }
  return targets;
}

async function cancelCapturedExternalTurnsBounded(
  targets: readonly ExternalTurnCancelTarget[],
  budgetMs = UPDATE_SHUTDOWN_CANCEL_BUDGET_MS,
): Promise<void> {
  if (targets.length === 0) return;

  const cancelAll = Promise.allSettled(
    targets.map(async ({ session, turnId }) => {
      try {
        await session.execute({ type: "turn.cancel", turnId });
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

/**
 * Sends `turn.cancel` in parallel to active External sessions under a single total
 * wall-clock budget so Harnesses can flush completed tools/messages before `close()`.
 */
export async function cancelActiveExternalTurnsBounded(
  threads: readonly CancelableExternalThread[],
  budgetMs = UPDATE_SHUTDOWN_CANCEL_BUDGET_MS,
): Promise<void> {
  await cancelCapturedExternalTurnsBounded(captureExternalTurnCancelTargets(threads), budgetMs);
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

export interface ActiveSubagentSnapshot {
  threadId: string;
  parentThreadId: string | null;
  harnessId: string;
  title?: string;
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
  activeSubagents?: readonly ActiveSubagentSnapshot[];
  officialActiveTurns: ReadonlyMap<string, string>;
  officialOwnerActiveThreadIds: readonly string[];
  officialPendingTurnStartThreadIds?: readonly string[];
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

export interface ThreadSummaryHint {
  harnessId: string;
  title?: string;
  subagent?: { parentHostThreadId: string } | undefined;
}

export interface HostActiveTaskSourceAdapters {
  externalThreads: () => readonly ExternalThread[];
  subagentThreadStatuses: () => ReadonlyMap<string, "active" | "idle">;
  runningSubagentsByParent: () => ReadonlyMap<string, ReadonlySet<string>>;
  readThreadSummary?: (threadId: string) => ThreadSummaryHint | null | undefined;
  delegationParents?: () => ReadonlyMap<string, string>;
  officialActiveTurns: ReadonlyMap<string, string>;
  officialOwnerActiveThreadIds: () => readonly string[];
  officialOwnerPendingTurnStartThreadIds?: () => readonly string[];
  officialOwnerActiveTurnId: (threadId: string) => string | undefined;
  pendingOfficialTurnStartThreadIds: () => readonly string[];
  isDelegatedChild: (threadId: string) => boolean;
  isWaitingForInteraction: (threadId: string) => boolean;
  startedAtMsMap: Map<string, number>;
}

export function buildHostActiveTaskSource(
  adapters: HostActiveTaskSourceAdapters,
  delegationParents?: ReadonlyMap<string, string>,
  nowMs?: number,
): HostActiveTaskSource {
  const resolvedDelegationParents = delegationParents ?? adapters.delegationParents?.();
  const externalThreads = adapters.externalThreads();
  const externalById = new Map<string, ExternalThread>(
    externalThreads.map((thread) => [thread.id, thread] as const),
  );
  const subagentParents = new Map<string, string>();
  const activeSubagentIds = new Set<string>();
  for (const [parentId, childIds] of adapters.runningSubagentsByParent()) {
    for (const childId of childIds) {
      activeSubagentIds.add(childId);
      subagentParents.set(childId, parentId);
    }
  }
  for (const [childId, status] of adapters.subagentThreadStatuses()) {
    if (status === "active") activeSubagentIds.add(childId);
  }
  const activeSubagents: ActiveSubagentSnapshot[] = [];
  for (const childId of activeSubagentIds) {
    const loaded = externalById.get(childId);
    if (loaded && isExternalThreadActive(loaded)) continue;
    const summary = loaded ? undefined : (adapters.readThreadSummary?.(childId) ?? undefined);
    const parentThreadId =
      subagentParents.get(childId) ??
      loaded?.record.subagent?.parentHostThreadId ??
      summary?.subagent?.parentHostThreadId ??
      resolvedDelegationParents?.get(childId) ??
      null;
    const parentThread = parentThreadId ? externalById.get(parentThreadId) : undefined;
    const parentSummary =
      !loaded && !parentThread && parentThreadId
        ? (adapters.readThreadSummary?.(parentThreadId) ?? undefined)
        : undefined;
    const title = loaded
      ? (loaded.record.title || loaded.retainedPreview || "").slice(0, 500)
      : summary?.title?.slice(0, 500);
    activeSubagents.push({
      threadId: childId,
      parentThreadId,
      harnessId:
        loaded?.harnessId ??
        summary?.harnessId ??
        parentThread?.harnessId ??
        parentSummary?.harnessId ??
        "external",
      ...(title !== undefined ? { title } : {}),
    });
  }
  const officialPendingTurnStartThreadIds = [
    ...new Set([
      ...adapters.pendingOfficialTurnStartThreadIds(),
      ...(adapters.officialOwnerPendingTurnStartThreadIds?.() ?? []),
    ]),
  ];
  return {
    externalThreads,
    activeSubagents,
    officialActiveTurns: adapters.officialActiveTurns,
    officialOwnerActiveThreadIds: adapters.officialOwnerActiveThreadIds(),
    officialPendingTurnStartThreadIds,
    officialOwnerActiveTurnId: adapters.officialOwnerActiveTurnId,
    isDelegatedChild: adapters.isDelegatedChild,
    isWaitingForInteraction: adapters.isWaitingForInteraction,
    startedAtMsMap: adapters.startedAtMsMap,
    ...(resolvedDelegationParents ? { delegationParents: resolvedDelegationParents } : {}),
    ...(nowMs !== undefined ? { nowMs } : {}),
  };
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

  for (const subagent of source.activeSubagents ?? []) {
    activeIds.add(subagent.threadId);
    const parentThreadId =
      subagent.parentThreadId ?? source.delegationParents?.get(subagent.threadId);
    tasks.push({
      threadId: subagent.threadId,
      title: (subagent.title ?? "").slice(0, 500),
      harnessId: subagent.harnessId,
      startedAtMs: resolveStartedAtMs(source.startedAtMsMap, subagent.threadId, nowMs),
      waitable: true,
      kind: "subagent",
      ...(parentThreadId ? { parentThreadId } : {}),
    });
  }

  const officialIds = new Set([
    ...source.officialActiveTurns.keys(),
    ...source.officialOwnerActiveThreadIds,
    ...(source.officialPendingTurnStartThreadIds ?? []),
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

  for (const subagent of source.activeSubagents ?? []) {
    snapshots.push({
      threadId: subagent.threadId,
      harnessId: subagent.harnessId,
      title: (subagent.title ?? "").slice(0, 500),
      turnId: null,
      parentThreadId:
        subagent.parentThreadId ?? source.delegationParents?.get(subagent.threadId) ?? null,
      wasWaitingForInteraction: source.isWaitingForInteraction(subagent.threadId),
      interruptedAtMs: nowMs,
    });
  }

  const officialIds = new Set([
    ...source.officialActiveTurns.keys(),
    ...source.officialOwnerActiveThreadIds,
    ...(source.officialPendingTurnStartThreadIds ?? []),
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
  additionalExternalThreads?: readonly CancelableExternalThread[];
}

export async function runHostUpdateShutdown(input: {
  source: HostActiveTaskSource;
  externalThreads: readonly CancelableExternalThread[];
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
  const cancelTargets = captureExternalTurnCancelTargets(input.externalThreads);
  const manifest: UpdateRecoveryManifest = {
    version: UPDATE_RECOVERY_MANIFEST_VERSION,
    fromVersion: input.fromVersion,
    toVersion: input.toVersion,
    createdAtMs: nowMs,
    autoResume: input.autoResume,
    threads,
  };
  try {
    await writeUpdateRecoveryManifest(input.dataDirectory, manifest);
  } finally {
    await cancelCapturedExternalTurnsBounded(cancelTargets, input.cancelBudgetMs).catch(
      () => undefined,
    );
  }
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

function hasLiveSubagentObserver(
  runningSubagentsByParent: ReadonlyMap<string, ReadonlySet<string>>,
  childId: string,
): boolean {
  for (const children of runningSubagentsByParent.values()) {
    if (children.has(childId)) return true;
  }
  return false;
}

async function probeWithTimeout(
  probe: Promise<"active" | "idle" | null>,
  timeoutMs: number,
): Promise<"active" | "idle" | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, timeoutMs));
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as { unref?: () => void }).unref?.();
    }
  });
  try {
    return await Promise.race([probe.catch(() => null), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface UnobservedSubagentProbeDeps<TRef = unknown> {
  getLoadedRecord(childId: string):
    | {
        harnessId: string;
        cwd: string;
        subagent?: { parentHostThreadId: string; nativeSubagentId: string } | undefined;
      }
    | undefined;
  findSummary(threadId: string): Promise<{
    harnessId: string;
    cwd: string;
    nativeSessionRef?: TRef | undefined;
    subagent?: { parentHostThreadId: string; nativeSubagentId: string } | undefined;
  } | null>;
  getLoadedParentRef(parentHostThreadId: string): TRef | undefined;
  getReadStatus(
    harnessId: string,
  ):
    | ((input: { parent: TRef; nativeSubagentId: string; cwd: string }) => Promise<string | null>)
    | undefined;
}

/** Resolves native status for an unobserved subagent thread without loading its session. */
export async function probeUnobservedSubagentStatus<TRef>(
  deps: UnobservedSubagentProbeDeps<TRef>,
  childId: string,
): Promise<"active" | "idle" | null> {
  const record =
    deps.getLoadedRecord(childId) ?? (await deps.findSummary(childId).catch(() => null));
  const subagent = record?.subagent;
  if (!subagent) return null;
  const readStatus = deps.getReadStatus(record.harnessId);
  if (!readStatus) return null;
  const parentRef =
    deps.getLoadedParentRef(subagent.parentHostThreadId) ??
    (await deps.findSummary(subagent.parentHostThreadId).catch(() => null))?.nativeSessionRef;
  if (!parentRef) return null;
  const status = await readStatus({
    parent: parentRef,
    nativeSubagentId: subagent.nativeSubagentId,
    cwd: record.cwd,
  });
  if (status === "completed" || status === "failed" || status === "interrupted") return "idle";
  return status === "running" || status === "pending" ? "active" : null;
}

/**
 * Probes native status for cached `"active"` subagents that have no live parent observer
 * using bounded concurrency and timeout. Timed-out probes retain their concurrency slot
 * and are reused across rounds until the underlying promise settles. Only verified terminal
 * outcomes mark a child idle; unknown, missing, failing, or timed-out probes keep it active.
 */
export async function refreshUnobservedActiveSubagents(input: {
  activeStatuses: () => ReadonlyMap<string, "active" | "idle">;
  runningSubagentsByParent: () => ReadonlyMap<string, ReadonlySet<string>>;
  isLoadedActive: (threadId: string) => boolean;
  isClosed: () => boolean;
  probeStatus: (childId: string) => Promise<"active" | "idle" | null>;
  markIdle: (childId: string) => Promise<void>;
  concurrency?: number;
  timeoutMs?: number;
  inFlightProbes?: Map<string, Promise<"active" | "idle" | null>>;
}): Promise<void> {
  if (input.isClosed()) return;
  const runningByParent = input.runningSubagentsByParent();
  const candidates: string[] = [];
  for (const [childId, status] of input.activeStatuses()) {
    if (status !== "active") continue;
    if (hasLiveSubagentObserver(runningByParent, childId)) continue;
    if (input.isLoadedActive(childId)) continue;
    candidates.push(childId);
  }
  if (candidates.length === 0) return;

  const limit = Math.max(1, input.concurrency ?? UNOBSERVED_SUBAGENT_REFRESH_CONCURRENCY);
  const timeoutMs = input.timeoutMs ?? UNOBSERVED_SUBAGENT_REFRESH_TIMEOUT_MS;
  const inFlightProbes =
    input.inFlightProbes ?? new Map<string, Promise<"active" | "idle" | null>>();
  const reusedCandidates: string[] = [];
  const freshCandidates: string[] = [];
  for (const childId of candidates) {
    if (inFlightProbes.has(childId)) reusedCandidates.push(childId);
    else freshCandidates.push(childId);
  }
  if (reusedCandidates.length === 0 && inFlightProbes.size >= limit) return;

  const startProbe = (childId: string): Promise<"active" | "idle" | null> => {
    let raw: Promise<"active" | "idle" | null>;
    try {
      raw = Promise.resolve(input.probeStatus(childId));
    } catch {
      raw = Promise.resolve(null);
    }
    const tracked = raw
      .catch(() => null)
      .finally(() => {
        if (inFlightProbes.get(childId) === tracked) {
          inFlightProbes.delete(childId);
        }
      });
    inFlightProbes.set(childId, tracked);
    return tracked;
  };

  let nextReused = 0;
  let nextFresh = 0;
  const worker = async (): Promise<void> => {
    while (!input.isClosed()) {
      let childId: string | undefined;
      let tracked: Promise<"active" | "idle" | null> | undefined;
      if (nextReused < reusedCandidates.length) {
        childId = reusedCandidates[nextReused++];
        if (childId) tracked = inFlightProbes.get(childId) ?? startProbe(childId);
      } else if (nextFresh < freshCandidates.length) {
        if (inFlightProbes.size >= limit) return;
        childId = freshCandidates[nextFresh++];
        if (childId) tracked = inFlightProbes.get(childId) ?? startProbe(childId);
      } else {
        return;
      }
      if (!childId || !tracked) continue;
      const outcome = await probeWithTimeout(tracked, timeoutMs);
      if (outcome !== "idle" || input.isClosed()) continue;
      if (input.activeStatuses().get(childId) !== "active") continue;
      if (hasLiveSubagentObserver(input.runningSubagentsByParent(), childId)) continue;
      if (input.isLoadedActive(childId)) continue;
      await input.markIdle(childId).catch(() => undefined);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, candidates.length) }, () => worker()));
}

export interface HostUpdateShutdownStateOptions {
  adapters: HostActiveTaskSourceAdapters;
  listDelegations: () => Promise<
    readonly { childHostThreadId: string; parentHostThreadId: string }[]
  >;
  pendingIntent: () => { fromVersion: string; toVersion: string; autoResume: boolean } | null;
  defaultDataDirectory: () => string;
}

/** Coordinates safe-update task snapshots, listener fanout, and update-shutdown recovery state. */
export class HostUpdateShutdownState {
  readonly #options: HostUpdateShutdownStateOptions;
  readonly #listeners = new Set<() => void>();
  readonly #inFlightSubagentProbes = new Map<string, Promise<"active" | "idle" | null>>();
  #reason: string | undefined;
  #admissionClosed = false;
  #prepared = false;
  #captured: UpdateRecoveryThreadSnapshot[] | undefined;
  #delegationParents: Map<string, string> | undefined;
  #unobservedRefresh: Promise<void> | null = null;
  #delegationParentsRefresh: Promise<void> | null = null;

  constructor(options: HostUpdateShutdownStateOptions) {
    this.#options = options;
  }

  closeAdmission(): void {
    this.#admissionClosed = true;
  }

  isAdmissionClosed(): boolean {
    return this.#admissionClosed;
  }

  #resolvedDelegationParents(
    override?: ReadonlyMap<string, string>,
  ): ReadonlyMap<string, string> | undefined {
    if (override) return override;
    if (this.#options.adapters.delegationParents) {
      return this.#options.adapters.delegationParents();
    }
    return this.#delegationParents;
  }

  source(delegationParents?: ReadonlyMap<string, string>, nowMs?: number): HostActiveTaskSource {
    return buildHostActiveTaskSource(
      this.#options.adapters,
      this.#resolvedDelegationParents(delegationParents),
      nowMs,
    );
  }

  runningTasks(): UpdateRunningTask[] {
    return collectHostRunningTasks(this.source());
  }

  refreshDelegationParents(): Promise<void> {
    if (this.#delegationParentsRefresh) return this.#delegationParentsRefresh;
    const pending = readDelegationParentMap(this.#options.listDelegations)
      .then((parents) => {
        this.#delegationParents = parents;
      })
      .finally(() => {
        this.#delegationParentsRefresh = null;
      });
    this.#delegationParentsRefresh = pending;
    return pending;
  }

  refreshUnobservedSubagents(input: {
    isClosed: () => boolean;
    probeStatus: (childId: string) => Promise<"active" | "idle" | null>;
    markIdle: (childId: string) => Promise<void>;
    concurrency?: number;
    timeoutMs?: number;
  }): Promise<void> {
    if (this.#unobservedRefresh) return this.#unobservedRefresh;
    const pending = (async () => {
      await this.refreshDelegationParents();
      await refreshUnobservedActiveSubagents({
        activeStatuses: () => this.#options.adapters.subagentThreadStatuses(),
        runningSubagentsByParent: () => this.#options.adapters.runningSubagentsByParent(),
        isLoadedActive: (id) =>
          this.#options.adapters
            .externalThreads()
            .some((thread) => thread.id === id && isExternalThreadActive(thread)),
        isClosed: input.isClosed,
        probeStatus: input.probeStatus,
        markIdle: input.markIdle,
        inFlightProbes: this.#inFlightSubagentProbes,
        ...(input.concurrency !== undefined ? { concurrency: input.concurrency } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      });
    })().finally(() => {
      this.#unobservedRefresh = null;
    });
    this.#unobservedRefresh = pending;
    return pending;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  notify(): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch {
        /* ignore */
      }
    }
  }

  noteClose(reason?: string): void {
    if (reason) this.#reason = reason;
    if (!this.#prepared && (this.#reason === "update" || Boolean(this.#options.pendingIntent()))) {
      this.#captured = collectHostRecoveryThreads(this.source());
    }
  }

  async flushOnShutdown(): Promise<void> {
    if (this.#prepared || (this.#reason !== "update" && !this.#options.pendingIntent())) return;
    await this.prepare({ additionalThreads: this.#captured ?? [] });
  }

  async captureSnapshot(interruptedAtMs = Date.now()): Promise<UpdateRecoveryThreadSnapshot[]> {
    const parents = await readDelegationParentMap(this.#options.listDelegations);
    this.#delegationParents = parents;
    return collectHostRecoveryThreads(this.source(parents, interruptedAtMs));
  }

  claimExternalThreads(): readonly ExternalThread[] {
    this.#prepared = true;
    return this.#options.adapters.externalThreads();
  }

  async prepare(options?: HostUpdateShutdownOptions): Promise<UpdateRecoveryManifest> {
    this.#prepared = true;
    const intent = this.#options.pendingIntent();
    const parents = await readDelegationParentMap(this.#options.listDelegations);
    this.#delegationParents = parents;
    return runHostUpdateShutdown({
      source: this.source(parents),
      externalThreads: [
        ...this.#options.adapters.externalThreads(),
        ...(options?.additionalExternalThreads ?? []),
      ],
      fromVersion: options?.fromVersion ?? intent?.fromVersion ?? "0.0.0",
      toVersion: options?.toVersion ?? intent?.toVersion ?? "0.0.0",
      autoResume: options?.autoResume ?? intent?.autoResume ?? true,
      dataDirectory: options?.dataDirectory ?? this.#options.defaultDataDirectory(),
      ...(options?.cancelBudgetMs !== undefined ? { cancelBudgetMs: options.cancelBudgetMs } : {}),
      ...(options?.additionalThreads ? { additionalThreads: options.additionalThreads } : {}),
    });
  }
}
