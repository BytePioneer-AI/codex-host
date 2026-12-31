/**
 * Parallel in-place CLI updater shared across the sidebar pill and popover.
 * Mirrors Settings' Promise.all batch semantics and writes results back into
 * `sharedCliInstallationCache` so sidebar and Settings stay in real-time sync.
 */
import type {
  CodexInstallationReasonCode,
  CodexInstallationState,
  CodexInstallationTask,
  HarnessInstallationErrorKind,
  HarnessInstallationState,
  HarnessInstallationTask,
} from "@codexhost/shared-contracts";
import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import { HostRpcError, opsStripApi } from "./api.ts";
import {
  sharedCliInstallationCache,
  summarizeCachedCliUpdates,
  type CliInstallationCache,
} from "./cli-installation-cache.ts";
import type { OpsCliUpdate } from "./cli-update-summary.ts";
import {
  areCliUpdatesDismissed,
  type DismissedCliUpdateVersions,
} from "./ops-preferences-store.ts";

export const CLI_UPDATE_POLL_INTERVAL_MS = 500;
const CLI_UPDATE_RPC_TIMEOUT_MS = 15_000;
const CLI_UPDATE_DIRECT_TIMEOUT_MS = 1_860_000;
const CLI_CHECK_CONCURRENCY = 1;
const CLI_CHECK_RPC_TIMEOUT_MS = 12_000;

async function runCheckWithTimeout<T>(
  signal: AbortSignal,
  timeoutMs: number,
  run: (timeoutSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (signal.aborted) return run(signal);
  const controller = new AbortController();
  const onAbort = (): void => {
    controller.abort(signal.reason);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = globalThis.setTimeout(() => {
    controller.abort(new DOMException("Timed out", "TimeoutError"));
  }, timeoutMs);
  try {
    return await run(controller.signal);
  } finally {
    globalThis.clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

async function mapSettledBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  worker: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const runWorker = async (): Promise<void> => {
    while (!signal.aborted) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        results[index] = { status: "fulfilled", value: await worker(items[index]!) };
      } catch (reason: unknown) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results.filter((entry): entry is PromiseSettledResult<R> => entry !== undefined);
}

/** Checks installed Harness CLIs and Codex CLI and refreshes `sharedCliInstallationCache`. */
export async function fetchCliUpdates(
  signal: AbortSignal,
  options?: { readonly force?: boolean },
): Promise<OpsCliUpdate[]> {
  const force = options?.force === true;
  const { plugins } = await runCheckWithTimeout(signal, CLI_CHECK_RPC_TIMEOUT_MS, (timeoutSignal) =>
    opsStripApi.listHarnessPlugins(timeoutSignal),
  );
  const sessionPlugins = plugins.filter((plugin) => plugin.kind !== "usage");
  if (signal.aborted) return summarizeCachedCliUpdates(sharedCliInstallationCache);

  let succeededCount = 0;
  if (sessionPlugins.length > 0) {
    const checked = await mapSettledBounded(
      sessionPlugins,
      CLI_CHECK_CONCURRENCY,
      signal,
      async (plugin): Promise<void> => {
        if (!force) {
          const cached = sharedCliInstallationCache.getHarness(plugin.id);
          if (cached) {
            if (!cached.pluginName) {
              sharedCliInstallationCache.setHarness(plugin.id, cached.state, {
                checkedAt: cached.checkedAt,
                pluginName: plugin.name,
                silent: true,
              });
            }
            return;
          }
        }
        const state = await runCheckWithTimeout(signal, CLI_CHECK_RPC_TIMEOUT_MS, (timeoutSignal) =>
          opsStripApi.checkHarnessInstallation(plugin.id, timeoutSignal),
        );
        if (signal.aborted) return;
        sharedCliInstallationCache.setHarness(plugin.id, state, {
          pluginName: plugin.name,
          silent: true,
        });
      },
    );
    succeededCount += checked.filter((entry) => entry.status === "fulfilled").length;
  }

  if (!signal.aborted) {
    const cachedCodex = !force ? sharedCliInstallationCache.getCodex() : undefined;
    if (cachedCodex) {
      succeededCount += 1;
    } else {
      try {
        const codexState = await runCheckWithTimeout(
          signal,
          CLI_CHECK_RPC_TIMEOUT_MS,
          (timeoutSignal) => opsStripApi.checkCodexInstallation(timeoutSignal),
        );
        if (!signal.aborted) {
          sharedCliInstallationCache.setCodex(codexState, { silent: true });
          succeededCount += 1;
        }
      } catch {
        // Older Hosts or unsupported environments may lack codexhost/codex/installation.
      }
    }
  }

  if (signal.aborted) return summarizeCachedCliUpdates(sharedCliInstallationCache);
  if (sessionPlugins.length > 0 && succeededCount === 0) {
    throw new Error("All harness installation checks failed");
  }
  const activeIds = new Set(sessionPlugins.map((plugin) => plugin.id));
  for (const cachedId of sharedCliInstallationCache.listHarnesses().keys()) {
    if (!activeIds.has(cachedId)) {
      sharedCliInstallationCache.invalidateHarness(cachedId);
    }
  }
  sharedCliInstallationCache.notify();
  return summarizeCachedCliUpdates(sharedCliInstallationCache);
}

export type CliUpdateErrorKind =
  | Exclude<CodexInstallationReasonCode, "ok" | "alreadyInstalled">
  | HarnessInstallationErrorKind
  | "unsupported"
  | "failed";

export type CliUpdateItemStatus = "idle" | "updating" | "confirming" | "updated" | "failed";

export interface CliUpdateRow {
  readonly harnessId: string;
  readonly harnessName: string;
  readonly currentVersion: string;
  readonly latestVersion: string;
  readonly status: CliUpdateItemStatus;
  readonly fromVersion: string;
  readonly toVersion?: string;
  readonly targetVersion?: string;
  readonly verifiedVersion?: string;
  readonly errorKind?: CliUpdateErrorKind;
  readonly errorMessage?: string;
  readonly errorDetail?: string;
  readonly manualUpdateCommand?: string;
}

export interface CliUpdateRunnerSnapshot {
  readonly rows: readonly CliUpdateRow[];
  readonly updatingCount: number;
  readonly failedCount: number;
  readonly updatedCount: number;
  readonly confirmingCount: number;
  readonly pendingCount: number;
  readonly waveTotal: number;
  readonly waveCompleted: number;
  readonly hasRunningUpdates: boolean;
  readonly completedAllInBackground: boolean;
}

export type CliUpdateSingleOutcome = "updated" | "failed" | "confirming" | "skipped";

export interface CliUpdateRpcClient {
  startHarnessUpdate(
    harnessId: string,
    confirmedVersion: string | undefined,
    signal: AbortSignal,
  ): Promise<HarnessInstallationTask>;
  getHarnessUpdateStatus(taskId: string, signal: AbortSignal): Promise<HarnessInstallationTask>;
  updateHarnessInstallationDirect(
    harnessId: string,
    confirmedVersion: string | undefined,
    signal: AbortSignal,
  ): Promise<HarnessInstallationState>;
  startCodexUpdate(signal: AbortSignal): Promise<CodexInstallationTask>;
  getCodexUpdateStatus(taskId: string, signal: AbortSignal): Promise<CodexInstallationTask>;
  updateCodexInstallationDirect(signal: AbortSignal): Promise<CodexInstallationState>;
}

export interface CliUpdateTransport {
  updateHarness(harnessId: string, confirmedVersion?: string): Promise<HarnessInstallationState>;
  updateCodex(): Promise<CodexInstallationState>;
}

interface TrackedItemState {
  readonly harnessId: string;
  readonly harnessName: string;
  readonly currentVersion: string;
  readonly latestVersion: string;
  readonly status: Exclude<CliUpdateItemStatus, "idle">;
  readonly fromVersion: string;
  readonly toVersion?: string;
  readonly targetVersion?: string;
  readonly verifiedVersion?: string;
  readonly errorKind?: CliUpdateErrorKind;
  readonly errorMessage?: string;
  readonly errorDetail?: string;
  readonly manualUpdateCommand?: string;
}

function isMethodNotFoundError(error: unknown): boolean {
  if (error instanceof HostRpcError && error.code === -32601) return true;
  if (typeof error === "object" && error !== null && "code" in error && error.code === -32601) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /method not found|unknown method|unsupported method/iu.test(message);
}

function isUnsupportedInstallationError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    return error.code === -32601 || error.code === -32078;
  }
  return false;
}

function createTimedSignal(timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => {
    controller.abort(new DOMException("Timed out", "TimeoutError"));
  }, timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => globalThis.clearTimeout(timer),
  };
}

async function withTimedSignal<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const { signal, cleanup } = createTimedSignal(timeoutMs);
  try {
    return await run(signal);
  } finally {
    cleanup();
  }
}

export function createCliUpdateTransport(options?: {
  readonly rpc?: CliUpdateRpcClient;
  readonly pollIntervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}): CliUpdateTransport {
  const rpc = options?.rpc ?? opsStripApi;
  const pollIntervalMs = options?.pollIntervalMs ?? CLI_UPDATE_POLL_INTERVAL_MS;
  const sleep =
    options?.sleep ??
    ((ms: number) => new Promise<void>((resolve) => globalThis.setTimeout(resolve, ms)));

  return {
    async updateHarness(harnessId, confirmedVersion) {
      let task: HarnessInstallationTask;
      try {
        task = await withTimedSignal(CLI_UPDATE_RPC_TIMEOUT_MS, (signal) =>
          rpc.startHarnessUpdate(harnessId, confirmedVersion, signal),
        );
      } catch (error) {
        if (isMethodNotFoundError(error)) {
          return withTimedSignal(CLI_UPDATE_DIRECT_TIMEOUT_MS, (signal) =>
            rpc.updateHarnessInstallationDirect(harnessId, confirmedVersion, signal),
          );
        }
        throw error;
      }
      const taskId = task.taskId;
      while (task.status === "running") {
        await sleep(pollIntervalMs);
        task = await withTimedSignal(CLI_UPDATE_RPC_TIMEOUT_MS, (signal) =>
          rpc.getHarnessUpdateStatus(taskId, signal),
        );
        if (task.taskId !== taskId) {
          throw new Error("Harness installation task identity changed");
        }
      }
      if (task.status === "failed") {
        const data =
          task.error.reason || task.error.detail || task.error.manualUpdateCommand
            ? {
                ...(task.error.reason ? { reason: task.error.reason } : {}),
                ...(task.error.detail ? { detail: task.error.detail } : {}),
                ...(task.error.manualUpdateCommand
                  ? { manualUpdateCommand: task.error.manualUpdateCommand }
                  : {}),
              }
            : undefined;
        throw new HostRpcError(task.error.message, task.error.code, data);
      }
      return task.result;
    },

    async updateCodex() {
      let task: CodexInstallationTask;
      try {
        task = await withTimedSignal(CLI_UPDATE_RPC_TIMEOUT_MS, (signal) =>
          rpc.startCodexUpdate(signal),
        );
      } catch (error) {
        if (isMethodNotFoundError(error)) {
          return withTimedSignal(CLI_UPDATE_DIRECT_TIMEOUT_MS, (signal) =>
            rpc.updateCodexInstallationDirect(signal),
          );
        }
        throw error;
      }
      const taskId = task.taskId;
      while (task.status === "running") {
        await sleep(pollIntervalMs);
        task = await withTimedSignal(CLI_UPDATE_RPC_TIMEOUT_MS, (signal) =>
          rpc.getCodexUpdateStatus(taskId, signal),
        );
        if (task.taskId !== taskId) {
          throw new Error("Codex installation task identity changed");
        }
      }
      if (task.status === "failed") {
        const data =
          task.error.reason || task.error.detail || task.error.manualUpdateCommand
            ? {
                ...(task.error.reason ? { reason: task.error.reason } : {}),
                ...(task.error.detail ? { detail: task.error.detail } : {}),
                ...(task.error.manualUpdateCommand
                  ? { manualUpdateCommand: task.error.manualUpdateCommand }
                  : {}),
              }
            : undefined;
        throw new HostRpcError(task.error.message, task.error.code, data);
      }
      return task.result;
    },
  };
}

export interface CliUpdateRunner extends HostObservable<CliUpdateRunnerSnapshot> {
  updateOne(
    harnessId: string,
    options?: { readonly confirmedVersion?: string },
  ): Promise<CliUpdateSingleOutcome>;
  updateAll(): Promise<void>;
  retryFailed(): Promise<void>;
  confirmUpdate(harnessId: string): Promise<CliUpdateSingleOutcome>;
  skipConfirmation(harnessId: string): void;
  setPopoverOpen(open: boolean): void;
  clearBackgroundCompletion(): void;
  clearNonRunning(): void;
  dispose(): void;
}

export type CliUpdatesPillState =
  | { readonly mode: "hidden" }
  | { readonly mode: "idle"; readonly count: number }
  | { readonly mode: "updating"; readonly done: number; readonly total: number }
  | { readonly mode: "failed"; readonly count: number }
  | { readonly mode: "done" };

export function resolveCliUpdatesPillState(input: {
  readonly wide: boolean;
  readonly muted: boolean;
  readonly popoverOpen: boolean;
  readonly dismissedVersions: DismissedCliUpdateVersions;
  readonly snapshot: CliUpdateRunnerSnapshot;
}): CliUpdatesPillState {
  if (!input.wide || input.muted) return { mode: "hidden" };
  const { snapshot, popoverOpen, dismissedVersions } = input;
  if (snapshot.updatingCount > 0) {
    return {
      mode: "updating",
      done: snapshot.waveCompleted,
      total: snapshot.waveTotal,
    };
  }
  if (snapshot.failedCount > 0) {
    return { mode: "failed", count: snapshot.failedCount };
  }
  if (snapshot.confirmingCount > 0) {
    return { mode: "idle", count: snapshot.pendingCount };
  }
  if (popoverOpen && snapshot.rows.length > 0) {
    if (snapshot.pendingCount === 0 && snapshot.updatedCount > 0) {
      return { mode: "done" };
    }
    return { mode: "idle", count: snapshot.pendingCount };
  }
  if (snapshot.completedAllInBackground) {
    return { mode: "done" };
  }
  if (snapshot.pendingCount > 0) {
    const pendingItems = snapshot.rows.filter((row) => row.status === "idle");
    if (areCliUpdatesDismissed(pendingItems, dismissedVersions)) {
      return { mode: "hidden" };
    }
    return { mode: "idle", count: snapshot.pendingCount };
  }
  return { mode: "hidden" };
}

function normalizeCodexErrorKind(
  reasonCode: CodexInstallationReasonCode | undefined,
): CliUpdateErrorKind {
  switch (reasonCode) {
    case "activeWork":
    case "desktopBundled":
    case "manualChannel":
    case "notInstalled":
    case "npmUnavailable":
    case "failed":
      return reasonCode;
    default:
      return "failed";
  }
}

function sanitizeErrorMessage(value: unknown): string | undefined {
  const raw = value instanceof Error ? value.message : typeof value === "string" ? value : "";
  const trimmed = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
  if (trimmed.length === 0) return undefined;
  return trimmed.length > 360 ? `${trimmed.slice(0, 357)}…` : trimmed;
}

function isHarnessErrorKind(value: unknown): value is HarnessInstallationErrorKind {
  return (
    value === "timeout" ||
    value === "command_failed" ||
    value === "not_installed" ||
    value === "version_unconfirmed"
  );
}

function extractStructuredErrorDetails(error: unknown): {
  readonly reason?: HarnessInstallationErrorKind;
  readonly detail?: string;
  readonly manualUpdateCommand?: string;
} {
  if (typeof error !== "object" || error === null) return {};
  const source =
    "data" in error && typeof error.data === "object" && error.data !== null
      ? (error.data as Record<string, unknown>)
      : (error as Record<string, unknown>);
  const reason = isHarnessErrorKind(source.reason) ? source.reason : undefined;
  const detail =
    typeof source.detail === "string" ? sanitizeErrorMessage(source.detail) : undefined;
  const rawCommand =
    typeof source.manualUpdateCommand === "string" ? source.manualUpdateCommand.trim() : "";
  const manualUpdateCommand =
    rawCommand.length > 0 && rawCommand.length <= 512 && !/[\r\n]/u.test(rawCommand)
      ? rawCommand
      : undefined;
  return {
    ...(reason ? { reason } : {}),
    ...(detail ? { detail } : {}),
    ...(manualUpdateCommand ? { manualUpdateCommand } : {}),
  };
}

export function createCliUpdateRunner(options?: {
  readonly cache?: CliInstallationCache;
  readonly transport?: CliUpdateTransport;
}): CliUpdateRunner {
  const cache = options?.cache ?? sharedCliInstallationCache;
  const transport = options?.transport ?? createCliUpdateTransport();
  const listeners = new Set<() => void>();
  const tracked = new Map<string, TrackedItemState>();
  const inflight = new Map<string, Promise<CliUpdateSingleOutcome>>();
  const waveIds = new Set<string>();
  let popoverOpen = false;
  let completedAllInBackground = false;

  const computeSnapshot = (): CliUpdateRunnerSnapshot => {
    const cachedUpdates = summarizeCachedCliUpdates(cache);
    const cachedById = new Map<string, OpsCliUpdate>(
      cachedUpdates.map((entry) => [entry.harnessId, entry]),
    );
    const rows: CliUpdateRow[] = [];
    const seen = new Set<string>();

    for (const entry of cachedUpdates) {
      seen.add(entry.harnessId);
      const state = tracked.get(entry.harnessId);
      if (state) {
        rows.push({
          harnessId: entry.harnessId,
          harnessName: entry.harnessName || state.harnessName,
          currentVersion: entry.currentVersion,
          latestVersion: entry.latestVersion,
          status: state.status,
          fromVersion: state.fromVersion,
          ...(state.toVersion ? { toVersion: state.toVersion } : {}),
          ...(state.targetVersion ? { targetVersion: state.targetVersion } : {}),
          ...(state.verifiedVersion ? { verifiedVersion: state.verifiedVersion } : {}),
          ...(state.errorKind ? { errorKind: state.errorKind } : {}),
          ...(state.errorMessage ? { errorMessage: state.errorMessage } : {}),
          ...(state.errorDetail ? { errorDetail: state.errorDetail } : {}),
          ...(state.manualUpdateCommand ? { manualUpdateCommand: state.manualUpdateCommand } : {}),
        });
      } else {
        rows.push({
          harnessId: entry.harnessId,
          harnessName: entry.harnessName,
          currentVersion: entry.currentVersion,
          latestVersion: entry.latestVersion,
          status: "idle",
          fromVersion: entry.currentVersion,
          ...(entry.latestVerifiedVersion ? { verifiedVersion: entry.latestVerifiedVersion } : {}),
        });
      }
    }

    for (const [harnessId, state] of tracked) {
      if (seen.has(harnessId)) continue;
      rows.push({
        harnessId: state.harnessId,
        harnessName: state.harnessName,
        currentVersion: state.currentVersion,
        latestVersion: state.latestVersion,
        status: state.status,
        fromVersion: state.fromVersion,
        ...(state.toVersion ? { toVersion: state.toVersion } : {}),
        ...(state.targetVersion ? { targetVersion: state.targetVersion } : {}),
        ...(state.verifiedVersion ? { verifiedVersion: state.verifiedVersion } : {}),
        ...(state.errorKind ? { errorKind: state.errorKind } : {}),
        ...(state.errorMessage ? { errorMessage: state.errorMessage } : {}),
        ...(state.errorDetail ? { errorDetail: state.errorDetail } : {}),
        ...(state.manualUpdateCommand ? { manualUpdateCommand: state.manualUpdateCommand } : {}),
      });
    }

    rows.sort((left, right) => left.harnessName.localeCompare(right.harnessName));

    let updatingCount = 0;
    let failedCount = 0;
    let updatedCount = 0;
    let confirmingCount = 0;
    let pendingCount = 0;
    for (const row of rows) {
      if (row.status === "updating") updatingCount += 1;
      else if (row.status === "failed") {
        failedCount += 1;
        pendingCount += 1;
      } else if (row.status === "confirming") {
        confirmingCount += 1;
        pendingCount += 1;
      } else if (row.status === "updated") {
        updatedCount += 1;
      } else {
        pendingCount += 1;
      }
    }

    let waveCompleted = 0;
    if (waveIds.size > 0) {
      for (const id of waveIds) {
        const entry = tracked.get(id);
        if (!entry || entry.status !== "updating") {
          waveCompleted += 1;
        }
      }
    }

    // Clear stale wave once no updates are running and nothing failed/updated needs its denominator.
    const activeWaveTotal = updatingCount > 0 ? Math.max(waveIds.size, updatingCount) : 0;
    const activeWaveCompleted = activeWaveTotal > 0 ? Math.min(activeWaveTotal, waveCompleted) : 0;

    return {
      rows,
      updatingCount,
      failedCount,
      updatedCount,
      confirmingCount,
      pendingCount,
      waveTotal: activeWaveTotal,
      waveCompleted: activeWaveCompleted,
      hasRunningUpdates: updatingCount > 0,
      completedAllInBackground:
        completedAllInBackground &&
        !popoverOpen &&
        updatingCount === 0 &&
        failedCount === 0 &&
        confirmingCount === 0 &&
        cachedById.size === 0,
    };
  };

  let snapshot: CliUpdateRunnerSnapshot = computeSnapshot();

  const emit = (): void => {
    snapshot = computeSnapshot();
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors.
      }
    }
  };

  const reconcileFromCache = (): void => {
    const cachedUpdates = summarizeCachedCliUpdates(cache);
    const updatableIds = new Set(cachedUpdates.map((item) => item.harnessId));
    for (const [id, state] of tracked) {
      if (state.status === "updating") continue;
      if (state.status === "updated" && updatableIds.has(id)) {
        // A newer version became available after a refresh; return the row to idle.
        tracked.delete(id);
        continue;
      }
      if (state.status === "failed" || state.status === "confirming") {
        // If Settings or a refresh confirmed this CLI is now up to date, drop the stale row state.
        const freshEntry = id === "codex" ? cache.getCodex() : cache.getHarness(id);
        if (freshEntry && !updatableIds.has(id)) {
          tracked.delete(id);
        }
      }
    }
    if (updatableIds.size > 0 && completedAllInBackground) {
      completedAllInBackground = false;
    }
    emit();
  };

  const unsubscribeCache = cache.subscribe(reconcileFromCache);

  const findTargetInfo = (harnessId: string): OpsCliUpdate | null => {
    const cached = summarizeCachedCliUpdates(cache).find((item) => item.harnessId === harnessId);
    if (cached) return cached;
    const existing = tracked.get(harnessId);
    if (!existing) return null;
    return {
      harnessId: existing.harnessId,
      harnessName: existing.harnessName,
      currentVersion: existing.currentVersion,
      latestVersion: existing.latestVersion,
      canUpdate: true,
      versionKind: "cli",
      ...(existing.verifiedVersion ? { latestVerifiedVersion: existing.verifiedVersion } : {}),
    };
  };

  const finishWaveIfIdle = (): void => {
    const hasRunning = [...tracked.values()].some((item) => item.status === "updating");
    if (hasRunning) return;
    waveIds.clear();
    const cachedRemaining = summarizeCachedCliUpdates(cache);
    const hasFailureOrConfirm = [...tracked.values()].some(
      (item) => item.status === "failed" || item.status === "confirming",
    );
    const hasUpdated = [...tracked.values()].some((item) => item.status === "updated");
    if (!popoverOpen && cachedRemaining.length === 0 && !hasFailureOrConfirm && hasUpdated) {
      completedAllInBackground = true;
    }
  };

  const runSingle = (
    harnessId: string,
    runOptions?: { readonly confirmedVersion?: string; readonly partOfBatch?: boolean },
  ): Promise<CliUpdateSingleOutcome> => {
    const existingPromise = inflight.get(harnessId);
    if (existingPromise) return existingPromise;

    const target = findTargetInfo(harnessId);
    if (!target) return Promise.resolve("skipped");

    const currentTracked = tracked.get(harnessId);
    if (currentTracked?.status === "updated") return Promise.resolve("skipped");

    // Preflight unverified-version gate before invoking the installer.
    if (
      harnessId !== "codex" &&
      runOptions?.confirmedVersion === undefined &&
      target.latestVerifiedVersion
    ) {
      tracked.set(harnessId, {
        harnessId: target.harnessId,
        harnessName: target.harnessName,
        currentVersion: target.currentVersion,
        latestVersion: target.latestVersion,
        status: "confirming",
        fromVersion: currentTracked?.fromVersion ?? target.currentVersion,
        targetVersion: target.latestVersion,
        verifiedVersion: target.latestVerifiedVersion,
      });
      emit();
      return Promise.resolve("confirming");
    }

    const fromVersion = currentTracked?.fromVersion ?? target.currentVersion;
    if (!runOptions?.partOfBatch) {
      const anyRunning = [...tracked.values()].some((item) => item.status === "updating");
      if (!anyRunning) waveIds.clear();
      waveIds.add(harnessId);
    }
    completedAllInBackground = false;
    tracked.set(harnessId, {
      harnessId: target.harnessId,
      harnessName: target.harnessName,
      currentVersion: target.currentVersion,
      latestVersion: target.latestVersion,
      status: "updating",
      fromVersion,
    });
    emit();

    const taskPromise = (async (): Promise<CliUpdateSingleOutcome> => {
      try {
        if (harnessId === "codex") {
          const result = await transport.updateCodex();
          cache.setCodex(result, { silent: true });
          if (
            result.reasonCode &&
            result.reasonCode !== "ok" &&
            result.reasonCode !== "alreadyInstalled"
          ) {
            const errorKind: CliUpdateErrorKind =
              result.reasonCode === "failed" && result.errorReason
                ? result.errorReason
                : normalizeCodexErrorKind(result.reasonCode);
            const errorDetail = sanitizeErrorMessage(result.errorDetail);
            const errorMessage = sanitizeErrorMessage(result.message);
            tracked.set(harnessId, {
              harnessId: target.harnessId,
              harnessName: target.harnessName,
              currentVersion: result.currentVersion ?? target.currentVersion,
              latestVersion: result.latestVersion || target.latestVersion,
              status: "failed",
              fromVersion,
              errorKind,
              ...(errorMessage ? { errorMessage } : {}),
              ...(errorDetail ? { errorDetail } : {}),
              ...(result.manualUpdateCommand
                ? { manualUpdateCommand: result.manualUpdateCommand }
                : {}),
            });
            cache.notify();
            return "failed";
          }
          if (result.updateAvailable) {
            const errorDetail = sanitizeErrorMessage(result.errorDetail);
            const errorMessage = sanitizeErrorMessage(result.message);
            tracked.set(harnessId, {
              harnessId: target.harnessId,
              harnessName: target.harnessName,
              currentVersion: result.currentVersion ?? target.currentVersion,
              latestVersion: result.latestVersion || target.latestVersion,
              status: "failed",
              fromVersion,
              errorKind: result.errorReason ?? "version_unconfirmed",
              ...(errorMessage ? { errorMessage } : {}),
              ...(errorDetail ? { errorDetail } : {}),
              ...(result.manualUpdateCommand
                ? { manualUpdateCommand: result.manualUpdateCommand }
                : {}),
            });
            cache.notify();
            return "failed";
          }
          tracked.set(harnessId, {
            harnessId: target.harnessId,
            harnessName: target.harnessName,
            currentVersion: result.currentVersion ?? target.latestVersion,
            latestVersion: result.latestVersion || target.latestVersion,
            status: "updated",
            fromVersion,
            toVersion: result.currentVersion ?? target.latestVersion,
          });
          cache.notify();
          return "updated";
        }

        const result = await transport.updateHarness(harnessId, runOptions?.confirmedVersion);
        cache.setHarness(harnessId, result, { pluginName: target.harnessName, silent: true });

        if (result.confirmationRequired) {
          tracked.set(harnessId, {
            harnessId: target.harnessId,
            harnessName: target.harnessName,
            currentVersion: result.currentVersion,
            latestVersion: result.latestVersion,
            status: "confirming",
            fromVersion,
            targetVersion: result.latestVersion,
            ...(result.latestVerifiedVersion
              ? { verifiedVersion: result.latestVerifiedVersion }
              : {}),
          });
          cache.notify();
          return "confirming";
        }

        if (result.updateAvailable) {
          tracked.set(harnessId, {
            harnessId: target.harnessId,
            harnessName: target.harnessName,
            currentVersion: result.currentVersion,
            latestVersion: result.latestVersion,
            status: "failed",
            fromVersion,
            errorKind: "failed",
            ...(sanitizeErrorMessage(result.message)
              ? { errorMessage: sanitizeErrorMessage(result.message) }
              : {}),
          });
          cache.notify();
          return "failed";
        }

        tracked.set(harnessId, {
          harnessId: target.harnessId,
          harnessName: target.harnessName,
          currentVersion: result.currentVersion,
          latestVersion: result.latestVersion,
          status: "updated",
          fromVersion,
          toVersion: result.currentVersion || target.latestVersion,
        });
        cache.notify();
        return "updated";
      } catch (error) {
        const message = sanitizeErrorMessage(error);
        const structured = extractStructuredErrorDetails(error);
        const errorKind: CliUpdateErrorKind = isUnsupportedInstallationError(error)
          ? "unsupported"
          : (structured.reason ?? "failed");
        tracked.set(harnessId, {
          harnessId: target.harnessId,
          harnessName: target.harnessName,
          currentVersion: target.currentVersion,
          latestVersion: target.latestVersion,
          status: "failed",
          fromVersion,
          errorKind,
          ...(message ? { errorMessage: message } : {}),
          ...(structured.detail ? { errorDetail: structured.detail } : {}),
          ...(structured.manualUpdateCommand
            ? { manualUpdateCommand: structured.manualUpdateCommand }
            : {}),
        });
        return "failed";
      } finally {
        inflight.delete(harnessId);
        finishWaveIfIdle();
        emit();
      }
    })();

    inflight.set(harnessId, taskPromise);
    return taskPromise;
  };

  const runBatch = async (targets: readonly CliUpdateRow[]): Promise<void> => {
    if (targets.length === 0) return;
    const anyRunning = [...tracked.values()].some((item) => item.status === "updating");
    if (!anyRunning) waveIds.clear();
    for (const target of targets) {
      waveIds.add(target.harnessId);
    }
    completedAllInBackground = false;
    // Match Settings' parallel Promise.all update semantics (no serial queue).
    await Promise.all(targets.map((target) => runSingle(target.harnessId, { partOfBatch: true })));
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    updateOne(harnessId, runOptions) {
      return runSingle(harnessId, runOptions);
    },
    async updateAll() {
      const targets = snapshot.rows.filter(
        (row) => row.status === "idle" || row.status === "failed",
      );
      await runBatch(targets);
    },
    async retryFailed() {
      const targets = snapshot.rows.filter((row) => row.status === "failed");
      await runBatch(targets);
    },
    confirmUpdate(harnessId) {
      const current = tracked.get(harnessId);
      const targetVersion = current?.targetVersion ?? current?.latestVersion;
      return runSingle(harnessId, { confirmedVersion: targetVersion });
    },
    skipConfirmation(harnessId) {
      const current = tracked.get(harnessId);
      if (current?.status !== "confirming") return;
      tracked.delete(harnessId);
      finishWaveIfIdle();
      emit();
    },
    setPopoverOpen(open) {
      if (popoverOpen === open) return;
      popoverOpen = open;
      if (open) {
        completedAllInBackground = false;
        emit();
        return;
      }
      const hasRunning = [...tracked.values()].some((item) => item.status === "updating");
      if (!hasRunning) {
        for (const [id, item] of tracked) {
          if (item.status === "updated") {
            tracked.delete(id);
          }
        }
        waveIds.clear();
      }
      emit();
    },
    clearBackgroundCompletion() {
      completedAllInBackground = false;
      const hasRunning = [...tracked.values()].some((item) => item.status === "updating");
      if (!hasRunning) {
        for (const [id, item] of tracked) {
          if (item.status === "updated") {
            tracked.delete(id);
          }
        }
        waveIds.clear();
      }
      emit();
    },
    clearNonRunning() {
      completedAllInBackground = false;
      for (const [id, item] of tracked) {
        if (item.status !== "updating") {
          tracked.delete(id);
        }
      }
      if (![...tracked.values()].some((item) => item.status === "updating")) {
        waveIds.clear();
      }
      emit();
    },
    dispose() {
      unsubscribeCache();
      listeners.clear();
    },
  };
}

/** Singleton CLI update runner shared by the sidebar pill and popover. */
export const sharedCliUpdateRunner: CliUpdateRunner = createCliUpdateRunner();
