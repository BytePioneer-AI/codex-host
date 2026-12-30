import { lstat } from "node:fs/promises";
import type {
  UpdateBackgroundDownload,
  UpdateBackgroundPhase,
  UpdateCancelRestartWhenIdleResult,
  UpdateCheckResult,
  UpdateReleaseHistoryEntry,
  UpdateReleaseHistoryResult,
  UpdateRestartWhenIdleParams,
  UpdateRestartWhenIdleResult,
  UpdateRestartWhenIdleState,
  UpdateRunningTask,
  UpdateStartParams,
  UpdateStartResult,
  UpdateStatus,
  UpdateStatusResult,
} from "@codexhost/shared-contracts";
import { RestartWhenIdleController } from "./update-restart-when-idle.js";
import {
  acquireUpdateOperationLock,
  cleanupStagedUpdates,
  cleanupTerminalUpdateState,
  compareSemanticVersions,
  createBackgroundUpdateManager,
  createNpmReleaseAvailability,
  discoverActiveUpdateStatus,
  discoverRecentCompletedUpdateStatus,
  fetchLatestCnbRelease,
  fetchLatestGitHubManifestRelease,
  fetchLatestNpmRelease,
  fetchLatestRelease,
  fetchRecentGitHubReleases,
  formatUpdateError,
  isUpdateOperationActive,
  readRuntimeMetadata,
  readStagedUpdate,
  recoverUpdateOperationLock,
  resolveInstalledUpdateContext,
  selectInstallerReleaseArtifact,
  verifyStagedArtifact,
  type BackgroundUpdateManager,
  type BackgroundUpdateStatus,
  type CodexhostLatestRelease,
  type CodexhostReleaseHistoryEntry,
  type InstalledUpdateContext,
  type NpmReleaseAvailability,
} from "@codexhost/update-manager";

const ERROR_MAX_LENGTH = 500;
const DEFAULT_BACKGROUND_INITIAL_DELAY_MS = 45_000;
const DEFAULT_BACKGROUND_INTERVAL_MS = 4 * 60 * 60 * 1000;
const DEFAULT_BACKGROUND_JITTER_MS = 5 * 60 * 1000;
const DEFAULT_BACKGROUND_RETRY_DELAYS_MS = [60_000, 5 * 60_000] as const;
const DEFAULT_BACKGROUND_MAX_AUTO_RETRIES = 2;
const DEFAULT_CHECK_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_RELEASE_HISTORY_TTL_MS = 30 * 60 * 1000;
const DEFAULT_RELEASE_HISTORY_LIMIT = 8;
export const HOST_UPDATE_DISCOVERY_TIMEOUT_MS = 10_000;

export interface HostUpdateBackgroundOptions {
  enabled?: boolean;
  initialDelayMs?: number;
  intervalMs?: number;
  jitterMs?: number;
  retryDelaysMs?: readonly number[];
  maxAutoRetries?: number;
}

export interface HostUpdateCheckOptions {
  signal?: AbortSignal;
  /** Bypass the in-memory discovery cache and fetch fresh release metadata. */
  force?: boolean;
}

export interface HostUpdateReleaseHistoryOptions {
  signal?: AbortSignal;
  force?: boolean;
  limit?: number;
}

export interface HostUpdatePendingIntent {
  fromVersion: string;
  toVersion: string;
  autoResume: boolean;
  startedAtMs: number;
}

export interface HostUpdateCoordinator {
  check(signalOrOptions?: AbortSignal | HostUpdateCheckOptions): Promise<UpdateCheckResult>;
  releases?(options?: HostUpdateReleaseHistoryOptions): Promise<UpdateReleaseHistoryResult>;
  start(options?: UpdateStartParams): Promise<UpdateStartResult>;
  status(): Promise<UpdateStatusResult>;
  restartWhenIdle?(options?: UpdateRestartWhenIdleParams): Promise<UpdateRestartWhenIdleResult>;
  cancelRestartWhenIdle?(): Promise<UpdateCancelRestartWhenIdleResult>;
  pendingUpdateIntent?(): HostUpdatePendingIntent | null;
  resolvePendingUpdateIntent?(): Promise<HostUpdatePendingIntent | null>;
  notifyActiveWorkChanged?(): void;
  setBackgroundStagingEnabled?(enabled: boolean): void;
  dispose?(): void;
}

export interface CreateHostUpdateCoordinatorOptions {
  hostRuntimePath: string;
  environment?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  architecture?: string;
  manager?: BackgroundUpdateManager;
  fetchLatest?(signal?: AbortSignal): Promise<CodexhostLatestRelease>;
  fetchRecentReleases?(options?: {
    limit?: number;
    signal?: AbortSignal;
    etag?: string | null;
    cachedReleases?: readonly CodexhostReleaseHistoryEntry[] | null;
    onEtag?(etag: string | null): void;
  }): Promise<readonly CodexhostReleaseHistoryEntry[]>;
  npmRelease?: NpmReleaseAvailability;
  runningTaskCount?(): number;
  runningTasks?(): readonly UpdateRunningTask[];
  refreshRunningTasks?(): void | Promise<void>;
  onActiveWorkChanged?(listener: () => void): () => void;
  onUpdateStarting?(intent: HostUpdatePendingIntent): void;
  diagnose?(error: unknown): void;
  restartWhenIdlePollMs?: number;
  background?: HostUpdateBackgroundOptions;
  /** Reads whether background pre-download (staging) is enabled; defaults to true. */
  readBackgroundStagingEnabled?(): Promise<boolean> | boolean;
  /** TTL for cached remote release checks (ms). Defaults to 15 minutes. */
  checkCacheTtlMs?: number;
  /** TTL for cached multi-version release history (ms). Defaults to 30 minutes. */
  releaseHistoryTtlMs?: number;
  now?(): number;
}

function boundedError(error: unknown): string {
  return formatUpdateError(error, {
    maxLength: ERROR_MAX_LENGTH,
    fallback: "Update operation failed",
  });
}

function publicStatus(status: BackgroundUpdateStatus): UpdateStatus {
  return {
    version: status.version,
    installation: status.installation,
    phase: status.phase,
    updatedAt: status.updatedAt,
    ...(status.downloadedBytes === undefined ? {} : { downloadedBytes: status.downloadedBytes }),
    ...(status.totalBytes === undefined ? {} : { totalBytes: status.totalBytes }),
    ...(status.npmDownload === undefined ? {} : { npmDownload: status.npmDownload }),
    error: status.error?.slice(0, ERROR_MAX_LENGTH) ?? null,
    ...(status.rollback === undefined ? {} : { rollback: status.rollback }),
    ...(status.serviceRecovery === undefined ? {} : { serviceRecovery: status.serviceRecovery }),
    ...(status.serviceStopOutput === undefined
      ? {}
      : { serviceStopOutput: status.serviceStopOutput }),
  };
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref?: () => void }).unref?.();
  }
}

export function createHostUpdateCoordinator(
  options: CreateHostUpdateCoordinatorOptions,
): HostUpdateCoordinator {
  const platform = options.platform ?? process.platform;
  const manager =
    options.manager ??
    createBackgroundUpdateManager({
      platform,
      ...(options.environment ? { environment: options.environment } : {}),
    });
  const npmRelease = options.npmRelease ?? createNpmReleaseAvailability();
  const now = options.now ?? (() => Date.now());
  const checkCacheTtlMs = Math.max(0, options.checkCacheTtlMs ?? DEFAULT_CHECK_CACHE_TTL_MS);
  const releaseHistoryTtlMs = Math.max(
    0,
    options.releaseHistoryTtlMs ?? DEFAULT_RELEASE_HISTORY_TTL_MS,
  );
  const backgroundConfig = {
    enabled: options.background?.enabled ?? false,
    initialDelayMs: options.background?.initialDelayMs ?? DEFAULT_BACKGROUND_INITIAL_DELAY_MS,
    intervalMs: options.background?.intervalMs ?? DEFAULT_BACKGROUND_INTERVAL_MS,
    jitterMs: options.background?.jitterMs ?? DEFAULT_BACKGROUND_JITTER_MS,
    retryDelaysMs: options.background?.retryDelaysMs ?? DEFAULT_BACKGROUND_RETRY_DELAYS_MS,
    maxAutoRetries: options.background?.maxAutoRetries ?? DEFAULT_BACKGROUND_MAX_AUTO_RETRIES,
  };

  let contextPromise: Promise<InstalledUpdateContext> | undefined;
  const installedContext = (): Promise<InstalledUpdateContext> => {
    contextPromise ??= resolveInstalledUpdateContext({
      hostRuntimePath: options.hostRuntimePath,
      ...(options.environment ? { environment: options.environment } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.architecture ? { architecture: options.architecture } : {}),
    });
    return contextPromise;
  };

  const fetchLatest = async (
    currentVersion?: string,
    signal?: AbortSignal,
  ): Promise<CodexhostLatestRelease> => {
    if (options.fetchLatest) return options.fetchLatest(signal);
    return fetchLatestRelease({
      timeoutMs: HOST_UPDATE_DISCOVERY_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
      ...(currentVersion ? { currentVersion } : {}),
      fetchGitHub: (githubSignal) => fetchLatestGitHubManifestRelease({ signal: githubSignal }),
      fetchCnb: (cnbSignal) => fetchLatestCnbRelease({ signal: cnbSignal }),
    });
  };

  /**
   * The stable version the npm registry advertises, when both formal release
   * discovery sources (GitHub and CNB) are unavailable. Only npm installations
   * can proceed without a formal Release; native ones still need it.
   */
  const npmFallbackRelease = async (
    context: InstalledUpdateContext,
    error: unknown,
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<CodexhostLatestRelease> => {
    if (signal?.aborted) throw error;
    if (context.installation.kind !== "npm") throw error;
    const remainingMs = deadlineMs - now();
    if (remainingMs <= 0) throw error;
    const npm = context.installation.options;
    const fallback = await fetchLatestNpmRelease(
      npm.nodePath,
      npm.npmCliPath,
      undefined,
      remainingMs,
    );
    if (!fallback) throw error;
    return fallback;
  };

  const resolveReleaseForContext = (
    context: InstalledUpdateContext,
    baselineVersion: string,
    signal?: AbortSignal,
  ): Promise<CodexhostLatestRelease> => {
    const deadlineMs = now() + HOST_UPDATE_DISCOVERY_TIMEOUT_MS;
    return fetchLatest(baselineVersion, signal).catch((error) =>
      npmFallbackRelease(context, error, deadlineMs, signal),
    );
  };

  let candidate: CodexhostLatestRelease | null = null;
  let cachedDiscovery: {
    release: CodexhostLatestRelease;
    checkedAt: number;
    installable: { available: boolean; error: string | null };
  } | null = null;
  let cachedVerifiedStaged: {
    version: string;
    target: string;
    artifactPath: string;
    sha256: string;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    ino: number;
  } | null = null;
  let cachedReleaseHistory: {
    entries: readonly UpdateReleaseHistoryEntry[];
    fetchedAt: number;
    etag: string | null;
    capacity: number;
  } | null = null;
  let activeReleaseHistory: {
    capacity: number;
    force: boolean;
    controller: AbortController;
    waiters: number;
    promise: Promise<UpdateReleaseHistoryResult>;
  } | null = null;
  let currentStatusPath: string | null = null;

  // In-memory background staging state; never written into status-v1.json or active-update-v1.lock.
  let backgroundPhase: UpdateBackgroundPhase = "idle";
  let backgroundDownload: UpdateBackgroundDownload | null = null;
  let backgroundError: string | null = null;
  let backgroundTargetVersion: string | null = null;
  let retryState: { version: string; failures: number } | null = null;
  let activeStaging: { version: string; promise: Promise<void> } | null = null;
  let activeBackgroundCycle: Promise<void> | null = null;
  let activeCheck: {
    promise: Promise<UpdateCheckResult>;
    controller: AbortController;
    waiters: number;
  } | null = null;
  const currentActiveStaging = (): { version: string; promise: Promise<void> } | null =>
    activeStaging;

  let disposed = false;
  let pendingIntent: HostUpdatePendingIntent | null = null;
  let backgroundStagingEnabled = true;
  let backgroundStagingEpoch = 0;
  let backgroundStagingRevision = 0;
  let pendingBackgroundStagingResume = false;
  const backgroundAbort = new AbortController();
  let scheduleTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  function currentRunningTaskCount(): number | undefined {
    if (!options.runningTaskCount) return undefined;
    const raw = options.runningTaskCount();
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
  }

  function currentRunningTasks(): UpdateRunningTask[] | undefined {
    if (!options.runningTasks) return undefined;
    return [...options.runningTasks()];
  }

  function currentWaitableTaskCount(): number {
    const tasks = currentRunningTasks();
    if (tasks !== undefined) {
      return tasks.filter((task) => task.waitable).length;
    }
    return currentRunningTaskCount() ?? 0;
  }

  function buildActiveTasksFields(): {
    runningTaskCount?: number;
    runningTasks?: UpdateRunningTask[];
  } {
    const tasks = currentRunningTasks();
    const countFromCallback = currentRunningTaskCount();
    const count =
      tasks !== undefined ? Math.max(tasks.length, countFromCallback ?? 0) : countFromCallback;
    return {
      ...(count !== undefined && count > 0 ? { runningTaskCount: count } : {}),
      ...(tasks && tasks.length > 0 ? { runningTasks: tasks } : {}),
    };
  }

  async function isUpdateOperationBusy(): Promise<boolean> {
    if (activeStaging !== null) return true;
    try {
      const context = await installedContext();
      await recoverUpdateOperationLock(context.common.stateDirectory);
      if (await isUpdateOperationActive(context.common.stateDirectory)) return true;
      const status = await latestStatus(context);
      return (
        status !== null &&
        (status.phase === "downloading" ||
          status.phase === "installing" ||
          status.phase === "waiting-for-exit" ||
          status.phase === "restarting")
      );
    } catch {
      return false;
    }
  }

  const restartWhenIdleController = new RestartWhenIdleController({
    readWaitableCount: currentWaitableTaskCount,
    isBusySync: () => activeStaging !== null,
    isBusyAsync: isUpdateOperationBusy,
    onTrigger: async ({ autoResume, restartTarget }) => {
      await coordinator.start({
        autoResume,
        ...(restartTarget !== undefined ? { restartTarget } : {}),
      });
    },
    ...(options.diagnose ? { onTriggerError: options.diagnose } : {}),
    ...(options.onActiveWorkChanged
      ? { subscribeActiveWorkChanged: options.onActiveWorkChanged }
      : {}),
    ...(options.refreshRunningTasks ? { refreshWaitableState: options.refreshRunningTasks } : {}),
    now,
    ...(options.restartWhenIdlePollMs !== undefined
      ? { pollIntervalMs: options.restartWhenIdlePollMs }
      : {}),
  });

  function buildRestartWhenIdleField(): {
    restartWhenIdle?: UpdateRestartWhenIdleState;
  } {
    const snapshot = restartWhenIdleController.snapshot();
    return snapshot ? { restartWhenIdle: snapshot } : {};
  }

  function clearRetryTimer(): void {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function clearTimers(): void {
    if (scheduleTimer !== null) {
      clearTimeout(scheduleTimer);
      scheduleTimer = null;
    }
    clearRetryTimer();
  }

  async function resolveBackgroundStagingEnabled(): Promise<boolean> {
    if (!options.readBackgroundStagingEnabled) return backgroundStagingEnabled;
    const revision = backgroundStagingRevision;
    try {
      const enabled = (await options.readBackgroundStagingEnabled()) !== false;
      if (revision === backgroundStagingRevision) {
        backgroundStagingEnabled = enabled;
      }
    } catch {
      // Fall back to the last known preference (default true) on transient read failure.
    }
    return backgroundStagingEnabled;
  }

  function resetBackgroundState(): void {
    backgroundPhase = "idle";
    backgroundDownload = null;
    backgroundError = null;
    backgroundTargetVersion = null;
  }

  function clearPendingIntentIfTerminal(status: UpdateStatus | null): void {
    if (status?.phase === "failed" || status?.phase === "succeeded") pendingIntent = null;
  }

  async function latestStatus(context: InstalledUpdateContext): Promise<UpdateStatus | null> {
    if (!currentStatusPath) {
      const active = await discoverActiveUpdateStatus(context.common.stateDirectory);
      if (!active) {
        const completed = await discoverRecentCompletedUpdateStatus(context.common.stateDirectory);
        return completed ? publicStatus(completed.status) : null;
      }
      currentStatusPath = active.statusPath;
    }
    const status = await manager.readStatus(currentStatusPath);
    return status ? publicStatus(status) : null;
  }

  /**
   * Whether this installation can install the release now. `error` is set when that cannot
   * be determined or never will be; `false` without an error means the release is not yet in
   * the npm registry this installation updates from, and is offered once it is.
   */
  async function installable(
    context: InstalledUpdateContext,
    release: CodexhostLatestRelease,
  ): Promise<{ available: boolean; error: string | null }> {
    if (context.installation.kind === "npm") {
      const npm = context.installation.options;
      try {
        const available = await npmRelease.installable({
          nodePath: npm.nodePath,
          npmCliPath: npm.npmCliPath,
          packageRoot: npm.packageRoot,
          version: release.version,
        });
        return { available, error: null };
      } catch (error) {
        return { available: false, error: boundedError(error) };
      }
    }
    try {
      selectInstallerReleaseArtifact(release, context.metadata.target);
      return { available: true, error: null };
    } catch {
      return {
        available: false,
        error: "The latest GitHub Release has no verified asset for this installation",
      };
    }
  }

  async function hasVerifiedStagedRelease(
    context: InstalledUpdateContext,
    release: CodexhostLatestRelease,
  ): Promise<boolean> {
    if (context.installation.kind === "npm") {
      const npm = context.installation.options;
      return manager.verifyStagedNpm({
        stateDirectory: context.common.stateDirectory,
        target: context.metadata.target,
        npmTarget: {
          nodePath: npm.nodePath,
          npmCliPath: npm.npmCliPath,
          packageRoot: npm.packageRoot,
          version: release.version,
        },
      });
    }
    const staged = await readStagedUpdate(context.common.stateDirectory);
    if (
      !staged ||
      staged.version !== release.version ||
      staged.target !== context.metadata.target ||
      staged.distribution !== "installer" ||
      !staged.artifactPath ||
      !staged.sha256
    ) {
      cachedVerifiedStaged = null;
      return false;
    }
    try {
      const selected = selectInstallerReleaseArtifact(release, context.metadata.target);
      const cached = cachedVerifiedStaged;
      const metaBefore = await lstat(staged.artifactPath);
      if (!metaBefore.isFile() || metaBefore.isSymbolicLink()) {
        cachedVerifiedStaged = null;
        return false;
      }
      if (
        cached &&
        cached.version === staged.version &&
        cached.target === staged.target &&
        cached.artifactPath === staged.artifactPath &&
        cached.sha256 === selected.source.sha256 &&
        staged.sha256 === selected.source.sha256 &&
        (selected.source.size === undefined || staged.size === selected.source.size) &&
        metaBefore.size === cached.size &&
        metaBefore.mtimeMs === cached.mtimeMs &&
        metaBefore.ctimeMs === cached.ctimeMs &&
        metaBefore.ino === cached.ino
      ) {
        return true;
      }
      const verified = await verifyStagedArtifact(
        context.common.stateDirectory,
        staged,
        selected.source,
      );
      if (!verified) {
        cachedVerifiedStaged = null;
        return false;
      }
      const metaAfter = await lstat(staged.artifactPath);
      if (
        metaAfter.isFile() &&
        !metaAfter.isSymbolicLink() &&
        metaAfter.size === verified.size &&
        metaAfter.size === metaBefore.size &&
        metaAfter.mtimeMs === metaBefore.mtimeMs &&
        metaAfter.ctimeMs === metaBefore.ctimeMs &&
        metaAfter.ino === metaBefore.ino
      ) {
        cachedVerifiedStaged = {
          version: staged.version,
          target: staged.target,
          artifactPath: staged.artifactPath,
          sha256: selected.source.sha256,
          size: metaAfter.size,
          mtimeMs: metaAfter.mtimeMs,
          ctimeMs: metaAfter.ctimeMs,
          ino: metaAfter.ino,
        };
        return true;
      }
      cachedVerifiedStaged = null;
      return false;
    } catch {
      cachedVerifiedStaged = null;
      return false;
    }
  }

  function scheduleNextPeriodicCheck(): void {
    if (disposed || !backgroundConfig.enabled) return;
    if (scheduleTimer !== null) clearTimeout(scheduleTimer);
    const jitter =
      backgroundConfig.jitterMs > 0 ? Math.floor(Math.random() * backgroundConfig.jitterMs) : 0;
    const delayMs = Math.max(1, backgroundConfig.intervalMs + jitter);
    scheduleTimer = setTimeout(() => {
      scheduleTimer = null;
      void runBackgroundCycle();
    }, delayMs);
    unrefTimer(scheduleTimer);
  }

  function scheduleBackgroundRetry(version: string, failureCount: number): void {
    if (disposed || !backgroundConfig.enabled) return;
    if (failureCount > backgroundConfig.maxAutoRetries) return;
    const delayIndex = Math.min(failureCount - 1, backgroundConfig.retryDelaysMs.length - 1);
    const retryDelay = backgroundConfig.retryDelaysMs[delayIndex];
    if (retryDelay === undefined || retryDelay < 0) return;
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (disposed) return;
      if (retryState && retryState.version !== version) return;
      void runBackgroundCycle();
    }, retryDelay);
    unrefTimer(retryTimer);
  }

  async function stageReleaseInBackground(
    context: InstalledUpdateContext,
    release: CodexhostLatestRelease,
  ): Promise<void> {
    const epoch = backgroundStagingEpoch;
    if (disposed || !backgroundStagingEnabled) return;
    if (activeStaging) {
      if (activeStaging.version === release.version) {
        await activeStaging.promise;
      }
      return;
    }
    await recoverUpdateOperationLock(context.common.stateDirectory);
    if (disposed || !backgroundStagingEnabled || epoch !== backgroundStagingEpoch) return;
    if (await isUpdateOperationActive(context.common.stateDirectory)) return;
    if (disposed || !backgroundStagingEnabled || epoch !== backgroundStagingEpoch) return;

    if (await hasVerifiedStagedRelease(context, release)) {
      if (disposed) return;
      backgroundPhase = "ready";
      backgroundDownload = null;
      backgroundError = null;
      backgroundTargetVersion = release.version;
      retryState = null;
      return;
    }

    // Re-check concurrency and lifecycle guards after awaiting disk/npm checks.
    if (disposed || !backgroundStagingEnabled || epoch !== backgroundStagingEpoch) return;
    const concurrentStaging = currentActiveStaging();
    if (concurrentStaging) {
      if (concurrentStaging.version === release.version) {
        await concurrentStaging.promise;
      }
      return;
    }
    if (await isUpdateOperationActive(context.common.stateDirectory)) return;
    if (disposed || !backgroundStagingEnabled || epoch !== backgroundStagingEpoch) return;

    const jobVersion = release.version;
    backgroundTargetVersion = jobVersion;
    backgroundPhase = "downloading";
    backgroundDownload = null;
    backgroundError = null;

    let stagingEntry: { version: string; promise: Promise<void> } | null = null;
    const job = (async (): Promise<void> => {
      try {
        if (context.installation.kind === "npm") {
          const npm = context.installation.options;
          await manager.stageNpm({
            stateDirectory: context.common.stateDirectory,
            version: jobVersion,
            target: context.metadata.target,
            npmTarget: {
              nodePath: npm.nodePath,
              npmCliPath: npm.npmCliPath,
              packageRoot: npm.packageRoot,
              version: jobVersion,
            },
          });
        } else {
          const selected = selectInstallerReleaseArtifact(release, context.metadata.target);
          await manager.stageArtifact({
            stateDirectory: context.common.stateDirectory,
            version: jobVersion,
            target: context.metadata.target,
            assetName: selected.name,
            source: selected.source,
            ...(context.common.dataDirectory
              ? { dataDirectory: context.common.dataDirectory }
              : {}),
            onProgress: (progress) => {
              if (disposed) return;
              if (progress.totalBytes !== undefined && progress.totalBytes > 0) {
                backgroundDownload = {
                  downloadedBytes: Math.min(progress.downloadedBytes, progress.totalBytes),
                  totalBytes: progress.totalBytes,
                };
              }
            },
          });
        }
        if (disposed) return;
        backgroundPhase = "ready";
        backgroundDownload = null;
        backgroundError = null;
        retryState = null;
      } catch (error) {
        if (disposed) return;
        if (!backgroundStagingEnabled || epoch !== backgroundStagingEpoch) {
          resetBackgroundState();
          retryState = null;
          return;
        }
        backgroundPhase = "failed";
        backgroundDownload = null;
        backgroundError = boundedError(error);
        const failures =
          retryState && retryState.version === jobVersion ? retryState.failures + 1 : 1;
        retryState = { version: jobVersion, failures };
        scheduleBackgroundRetry(jobVersion, failures);
      } finally {
        if (stagingEntry !== null && activeStaging === stagingEntry) {
          activeStaging = null;
        }
        restartWhenIdleController.notifyActivityChanged();
      }
    })();

    stagingEntry = { version: jobVersion, promise: job };
    activeStaging = stagingEntry;
    await job;
  }

  function runBackgroundCycle(): Promise<void> {
    if (disposed || !backgroundConfig.enabled) return Promise.resolve();
    if (activeBackgroundCycle) return activeBackgroundCycle;
    let cycle: Promise<void> | null = null;
    cycle = (async (): Promise<void> => {
      let context: InstalledUpdateContext;
      try {
        context = await installedContext();
      } catch {
        // Source checkout or incomplete runtime metadata: permanently disable background checks.
        clearTimers();
        return;
      }
      try {
        await recoverUpdateOperationLock(context.common.stateDirectory);
        await cleanupStagedUpdates(context.common.stateDirectory, {
          currentVersion: context.metadata.version,
        });
        if (await isUpdateOperationActive(context.common.stateDirectory)) {
          return;
        }
        await cleanupTerminalUpdateState(context.common.stateDirectory);
        const release = await resolveReleaseForContext(
          context,
          context.metadata.version,
          backgroundAbort.signal,
        );
        if (disposed) return;
        candidate = release;
        const updateAvailable =
          compareSemanticVersions(context.metadata.version, release.version) < 0;
        const installableResult = updateAvailable
          ? await installable(context, release)
          : { available: false, error: null };
        if (disposed) return;
        cachedDiscovery = {
          release,
          checkedAt: now(),
          installable: installableResult,
        };
        if (!updateAvailable) {
          resetBackgroundState();
          retryState = null;
          return;
        }
        if (!installableResult.available) return;
        if (!(await resolveBackgroundStagingEnabled())) {
          clearRetryTimer();
          retryState = null;
          if (backgroundPhase === "failed") resetBackgroundState();
          return;
        }
        if (retryState && retryState.version !== release.version) {
          retryState = null;
          backgroundError = null;
        }
        await stageReleaseInBackground(context, release);
      } catch {
        // Discovery failure in background is non-fatal and retried on the next scheduled cycle.
      } finally {
        if (cycle !== null && activeBackgroundCycle === cycle) {
          activeBackgroundCycle = null;
        }
        if (
          !disposed &&
          pendingBackgroundStagingResume &&
          backgroundStagingEnabled &&
          backgroundConfig.enabled &&
          !activeStaging
        ) {
          pendingBackgroundStagingResume = false;
          void runBackgroundCycle();
        } else {
          scheduleNextPeriodicCheck();
        }
      }
    })();
    activeBackgroundCycle = cycle;
    return cycle;
  }

  if (backgroundConfig.enabled) {
    scheduleTimer = setTimeout(
      () => {
        scheduleTimer = null;
        void runBackgroundCycle();
      },
      Math.max(0, backgroundConfig.initialDelayMs),
    );
    unrefTimer(scheduleTimer);
  }

  function buildBackgroundFields(
    updateAvailable: boolean,
    releaseVersion: string | null,
    verifiedStaged: boolean,
  ): Pick<
    UpdateCheckResult,
    "stagedVersion" | "backgroundPhase" | "backgroundDownload" | "backgroundError"
  > {
    if (!updateAvailable || !releaseVersion) {
      return {};
    }
    if (activeStaging && activeStaging.version === releaseVersion) {
      return {
        backgroundPhase: "downloading",
        ...(backgroundDownload ? { backgroundDownload } : {}),
      };
    }
    if (verifiedStaged) {
      backgroundPhase = "ready";
      backgroundDownload = null;
      backgroundError = null;
      backgroundTargetVersion = releaseVersion;
      return {
        stagedVersion: releaseVersion,
        backgroundPhase: "ready",
      };
    }
    if (backgroundPhase === "failed" && backgroundTargetVersion === releaseVersion) {
      return {
        backgroundPhase: "failed",
        ...(backgroundError ? { backgroundError } : {}),
      };
    }
    if (backgroundTargetVersion !== releaseVersion) {
      resetBackgroundState();
    }
    return {};
  }

  async function awaitCheckFlight(
    flight: NonNullable<typeof activeCheck>,
    signal?: AbortSignal,
  ): Promise<UpdateCheckResult> {
    flight.waiters += 1;
    let released = false;
    const release = (aborted: boolean): void => {
      if (released) return;
      released = true;
      flight.waiters -= 1;
      if (aborted && flight.waiters === 0) {
        flight.controller.abort(signal?.reason);
      }
    };
    const onAbort = (): void => release(true);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await flight.promise;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      release(false);
    }
  }

  function normalizeCheckOptions(signalOrOptions?: AbortSignal | HostUpdateCheckOptions): {
    signal?: AbortSignal;
    force: boolean;
  } {
    if (!signalOrOptions) return { force: false };
    if ("aborted" in signalOrOptions) {
      return { signal: signalOrOptions, force: false };
    }
    return {
      ...(signalOrOptions.signal ? { signal: signalOrOptions.signal } : {}),
      force: signalOrOptions.force === true,
    };
  }

  async function buildResultFromRelease(
    context: InstalledUpdateContext,
    release: CodexhostLatestRelease,
    installableResult: { available: boolean; error: string | null },
    status: UpdateStatus | null,
    activeTasksField: {
      runningTaskCount?: number;
      runningTasks?: UpdateRunningTask[];
      restartWhenIdle?: UpdateRestartWhenIdleState;
    },
    checkedAt: number,
    stale = false,
  ): Promise<UpdateCheckResult> {
    const updateAvailable = compareSemanticVersions(context.metadata.version, release.version) < 0;
    const installationAvailable = updateAvailable ? installableResult.available : false;
    const error = updateAvailable ? installableResult.error : null;
    const verifiedStaged =
      updateAvailable && installationAvailable
        ? await hasVerifiedStagedRelease(context, release)
        : false;
    const backgroundFields = buildBackgroundFields(
      updateAvailable,
      release.version,
      verifiedStaged,
    );
    return {
      currentVersion: context.metadata.version,
      installation: context.installation.kind,
      latestVersion: release.version,
      updateAvailable,
      installationAvailable,
      releaseNotes: release.releaseNotes,
      releaseNotesUrl: release.releaseNotesUrl,
      status,
      error,
      checkedAt,
      ...(stale ? { stale: true } : {}),
      ...backgroundFields,
      ...activeTasksField,
    };
  }

  async function runLiveCheck(signal?: AbortSignal): Promise<UpdateCheckResult> {
    const activeTasksField = {
      ...buildActiveTasksFields(),
      ...buildRestartWhenIdleField(),
    };
    let context: InstalledUpdateContext;
    try {
      context = await installedContext();
      await recoverUpdateOperationLock(context.common.stateDirectory);
      await cleanupTerminalUpdateState(context.common.stateDirectory);
      await cleanupStagedUpdates(context.common.stateDirectory, {
        currentVersion: context.metadata.version,
      });
    } catch (error) {
      const runtime = await readRuntimeMetadata(options.hostRuntimePath, options.environment).catch(
        () => null,
      );
      return {
        currentVersion: runtime?.distribution === "development" ? runtime.version : "0.0.0",
        installation: null,
        latestVersion: null,
        updateAvailable: false,
        installationAvailable: false,
        releaseNotes: null,
        releaseNotesUrl: null,
        status: null,
        error: boundedError(error),
        ...activeTasksField,
      };
    }
    const status = await latestStatus(context);
    try {
      const release = await resolveReleaseForContext(context, context.metadata.version, signal);
      candidate = release;
      const updateAvailable =
        compareSemanticVersions(context.metadata.version, release.version) < 0;
      const installableResult = updateAvailable
        ? await installable(context, release)
        : { available: false, error: null };
      const checkedAt = now();
      cachedDiscovery = {
        release,
        checkedAt,
        installable: installableResult,
      };
      return await buildResultFromRelease(
        context,
        release,
        installableResult,
        status,
        activeTasksField,
        checkedAt,
      );
    } catch (error) {
      return {
        currentVersion: context.metadata.version,
        installation: context.installation.kind,
        latestVersion: null,
        updateAvailable: false,
        installationAvailable: false,
        releaseNotes: null,
        releaseNotesUrl: null,
        status,
        error: boundedError(error),
        ...activeTasksField,
      };
    }
  }

  function startOrJoinLiveCheck(signal?: AbortSignal): Promise<UpdateCheckResult> {
    if (signal?.aborted) {
      return runLiveCheck(signal);
    }
    let flight = activeCheck;
    if (!flight) {
      const controller = new AbortController();
      const entry = {
        controller,
        waiters: 0,
        promise: undefined as unknown as Promise<UpdateCheckResult>,
      };
      activeCheck = entry;
      entry.promise = runLiveCheck(controller.signal).finally(() => {
        if (activeCheck === entry) activeCheck = null;
      });
      flight = entry;
    }
    return awaitCheckFlight(flight, signal);
  }

  function triggerSilentDiscoveryRefresh(): void {
    if (disposed || activeCheck !== null) return;
    void startOrJoinLiveCheck(backgroundAbort.signal).catch(() => undefined);
  }

  function fallbackReleaseHistory(limit: number): UpdateReleaseHistoryResult {
    if (cachedReleaseHistory && cachedReleaseHistory.entries.length > 0) {
      return {
        releases: cachedReleaseHistory.entries.slice(0, limit),
        fetchedAt: cachedReleaseHistory.fetchedAt,
        degraded: true,
      };
    }
    const fallback = cachedDiscovery?.release ?? candidate;
    if (fallback) {
      return {
        releases: [
          {
            version: fallback.version,
            publishedAt: fallback.publishedAt ?? null,
            releaseNotes: fallback.releaseNotes,
            releaseNotesUrl: fallback.releaseNotesUrl,
          },
        ].slice(0, limit),
        fetchedAt: cachedDiscovery?.checkedAt ?? null,
        degraded: true,
      };
    }
    return { releases: [], fetchedAt: null, degraded: true };
  }

  async function fetchReleaseHistoryLive(
    limit: number,
    signal?: AbortSignal,
  ): Promise<UpdateReleaseHistoryResult> {
    const reusableCache =
      cachedReleaseHistory !== null && cachedReleaseHistory.capacity >= limit
        ? cachedReleaseHistory
        : null;
    let nextEtag = reusableCache ? reusableCache.etag : null;
    try {
      const fetcher =
        options.fetchRecentReleases ?? ((fetchOptions) => fetchRecentGitHubReleases(fetchOptions));
      const fetched = await fetcher({
        limit,
        ...(signal ? { signal } : {}),
        ...(nextEtag ? { etag: nextEtag } : {}),
        ...(reusableCache
          ? {
              cachedReleases: reusableCache.entries.map((entry) => ({
                version: entry.version,
                tagName: `v${entry.version}`,
                publishedAt: entry.publishedAt,
                releaseNotes: entry.releaseNotes,
                releaseNotesUrl:
                  entry.releaseNotesUrl ??
                  `https://github.com/BytePioneer-AI/codex-host/releases/tag/v${entry.version}`,
              })),
            }
          : {}),
        onEtag: (etag) => {
          nextEtag = etag;
        },
      });
      const entries: readonly UpdateReleaseHistoryEntry[] = Object.freeze(
        fetched.map((entry) => ({
          version: entry.version,
          publishedAt: entry.publishedAt,
          releaseNotes: entry.releaseNotes,
          releaseNotesUrl: entry.releaseNotesUrl,
        })),
      );
      const fetchedAt = now();
      if (entries.length > 0) {
        const previousAgeMs = cachedReleaseHistory
          ? Math.max(0, fetchedAt - cachedReleaseHistory.fetchedAt)
          : Infinity;
        const previousStale = releaseHistoryTtlMs === 0 || previousAgeMs >= releaseHistoryTtlMs;
        if (!cachedReleaseHistory || limit >= cachedReleaseHistory.capacity || previousStale) {
          cachedReleaseHistory = { entries, fetchedAt, etag: nextEtag, capacity: limit };
        }
        return {
          releases: entries.slice(0, limit),
          fetchedAt,
        };
      }
      return fallbackReleaseHistory(limit);
    } catch {
      return fallbackReleaseHistory(limit);
    }
  }

  function startReleaseHistoryFlight(
    limit: number,
    force: boolean,
  ): NonNullable<typeof activeReleaseHistory> {
    const controller = new AbortController();
    const flight = {
      capacity: limit,
      force,
      controller,
      waiters: 0,
      promise: undefined as unknown as Promise<UpdateReleaseHistoryResult>,
    };
    flight.promise = fetchReleaseHistoryLive(limit, controller.signal).finally(() => {
      if (activeReleaseHistory === flight) activeReleaseHistory = null;
    });
    activeReleaseHistory = flight;
    return flight;
  }

  function awaitReleaseHistoryFlight(
    flight: NonNullable<typeof activeReleaseHistory>,
    limit: number,
    signal?: AbortSignal,
  ): Promise<UpdateReleaseHistoryResult> {
    if (signal?.aborted) {
      return Promise.resolve(fallbackReleaseHistory(limit));
    }
    flight.waiters += 1;
    let settled = false;
    const releaseWaiter = (): void => {
      if (settled) return;
      settled = true;
      flight.waiters = Math.max(0, flight.waiters - 1);
      if (flight.waiters === 0) flight.controller.abort();
    };
    if (!signal) {
      return flight.promise.then(
        (result) => {
          releaseWaiter();
          return { ...result, releases: result.releases.slice(0, limit) };
        },
        (error: unknown) => {
          releaseWaiter();
          throw error;
        },
      );
    }
    return new Promise<UpdateReleaseHistoryResult>((resolve, reject) => {
      const onAbort = (): void => {
        releaseWaiter();
        resolve(fallbackReleaseHistory(limit));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      flight.promise.then(
        (result) => {
          signal.removeEventListener("abort", onAbort);
          releaseWaiter();
          resolve({ ...result, releases: result.releases.slice(0, limit) });
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          releaseWaiter();
          reject(error);
        },
      );
    });
  }

  const coordinator: HostUpdateCoordinator = Object.freeze({
    async check(
      signalOrOptions?: AbortSignal | HostUpdateCheckOptions,
    ): Promise<UpdateCheckResult> {
      const { signal, force } = normalizeCheckOptions(signalOrOptions);
      if (!force && !signal?.aborted && cachedDiscovery !== null) {
        const activeTasksField = {
          ...buildActiveTasksFields(),
          ...buildRestartWhenIdleField(),
        };
        try {
          const context = await installedContext();
          await recoverUpdateOperationLock(context.common.stateDirectory);
          await cleanupTerminalUpdateState(context.common.stateDirectory);
          await cleanupStagedUpdates(context.common.stateDirectory, {
            currentVersion: context.metadata.version,
          });
          const status = await latestStatus(context);
          const ageMs = Math.max(0, now() - cachedDiscovery.checkedAt);
          const isStale = checkCacheTtlMs === 0 || ageMs >= checkCacheTtlMs;
          if (isStale) {
            triggerSilentDiscoveryRefresh();
          }
          return await buildResultFromRelease(
            context,
            cachedDiscovery.release,
            cachedDiscovery.installable,
            status,
            activeTasksField,
            cachedDiscovery.checkedAt,
            isStale,
          );
        } catch {
          // Fall through to live check if context resolution fails.
        }
      }
      return startOrJoinLiveCheck(signal);
    },

    async releases(
      releaseOptions: HostUpdateReleaseHistoryOptions = {},
    ): Promise<UpdateReleaseHistoryResult> {
      const limit = Math.max(
        1,
        Math.min(20, Math.floor(releaseOptions.limit ?? DEFAULT_RELEASE_HISTORY_LIMIT)),
      );
      const force = releaseOptions.force === true;
      if (
        !force &&
        cachedReleaseHistory !== null &&
        cachedReleaseHistory.entries.length > 0 &&
        cachedReleaseHistory.capacity >= limit
      ) {
        const ageMs = Math.max(0, now() - cachedReleaseHistory.fetchedAt);
        const isStale = releaseHistoryTtlMs === 0 || ageMs >= releaseHistoryTtlMs;
        if (isStale && !disposed && activeReleaseHistory === null) {
          const refresh = startReleaseHistoryFlight(cachedReleaseHistory.capacity, false);
          void awaitReleaseHistoryFlight(
            refresh,
            cachedReleaseHistory.capacity,
            backgroundAbort.signal,
          ).catch(() => undefined);
        }
        return {
          releases: cachedReleaseHistory.entries.slice(0, limit),
          fetchedAt: cachedReleaseHistory.fetchedAt,
        };
      }
      if (releaseOptions.signal?.aborted) {
        return fallbackReleaseHistory(limit);
      }
      const existing = activeReleaseHistory;
      const flight =
        !existing || existing.capacity < limit || (force && !existing.force)
          ? startReleaseHistoryFlight(Math.max(limit, existing?.capacity ?? limit), force)
          : existing;
      return awaitReleaseHistoryFlight(flight, limit, releaseOptions.signal);
    },

    async start(startOptions?: UpdateStartParams): Promise<UpdateStartResult> {
      restartWhenIdleController.cancel();
      const autoResume = startOptions?.autoResume ?? true;
      const context = await installedContext();
      await recoverUpdateOperationLock(context.common.stateDirectory);
      const lock = await acquireUpdateOperationLock(context.common.stateDirectory);
      if (!lock) {
        const existing = await latestStatus(context);
        if (existing) return { status: existing };
        throw new Error("Another update operation is already active");
      }

      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }

      currentStatusPath = null;
      let resolvePrepared!: (info: {
        version: string;
        installation: BackgroundUpdateStatus["installation"];
        statusPath: string;
      }) => void;
      let rejectPrepared!: (error: unknown) => void;
      const preparedReady = new Promise<{
        version: string;
        installation: BackgroundUpdateStatus["installation"];
        statusPath: string;
      }>((resolve, reject) => {
        resolvePrepared = resolve;
        rejectPrepared = reject;
      });

      try {
        const release = await resolveReleaseForContext(
          context,
          candidate?.version ?? context.metadata.version,
        );
        if (
          compareSemanticVersions(context.metadata.version, release.version) >= 0 ||
          (candidate && candidate.version !== release.version)
        ) {
          throw new Error("The selected update is no longer the current GitHub Release");
        }
        const intent: HostUpdatePendingIntent = {
          fromVersion: context.metadata.version,
          toVersion: release.version,
          autoResume,
          startedAtMs: now(),
        };
        pendingIntent = intent;
        options.onUpdateStarting?.(intent);
        const inFlightStaging =
          activeStaging && activeStaging.version === release.version ? activeStaging.promise : null;
        const waitForStaged = inFlightStaging
          ? () => inFlightStaging.catch(() => undefined)
          : undefined;

        const onPrepared = async (info: {
          version: string;
          installation: BackgroundUpdateStatus["installation"];
          statusPath: string;
        }): Promise<void> => {
          await lock.setStatusPath(info.statusPath);
          currentStatusPath = info.statusPath;
          resolvePrepared(info);
        };
        const restartTargetOverride =
          startOptions?.restartTarget !== undefined
            ? { restartTarget: startOptions.restartTarget }
            : {};
        const prepareAndStart = async (): Promise<void> => {
          try {
            let prepared;
            if (context.installation.kind === "npm") {
              prepared = await manager.prepareNpm({
                ...context.installation.options,
                ...restartTargetOverride,
                version: release.version,
                target: context.metadata.target,
                onPrepared,
                ...(waitForStaged ? { waitForStaged } : {}),
              });
            } else {
              const artifact = selectInstallerReleaseArtifact(
                release,
                context.metadata.target,
              ).source;
              const installation = context.installation;
              const commonPrepareOptions = {
                ...restartTargetOverride,
                version: release.version,
                artifact,
                onPrepared,
                ...(waitForStaged ? { waitForStaged } : {}),
              };
              prepared =
                installation.kind === "windows-installer"
                  ? await manager.prepareWindowsInstaller({
                      ...installation.options,
                      ...commonPrepareOptions,
                    })
                  : installation.kind === "macos-dmg"
                    ? await manager.prepareMacOsDmg({
                        ...installation.options,
                        ...commonPrepareOptions,
                      })
                    : await manager.prepareLinuxArchive({
                        ...installation.options,
                        ...commonPrepareOptions,
                      });
            }
            // The Launcher starts the Updater on macOS and Windows. On Windows the
            // Host Runtime runs in the Shim's kill-on-close Job, so an Updater it
            // started would be killed together with the Desktop it waits for.
            if (!context.common.serviceManaged && platform !== "darwin" && platform !== "win32")
              await manager.start(prepared, (pid) => lock.transferTo(pid));
          } catch (error) {
            if (pendingIntent === intent) pendingIntent = null;
            await lock.release();
            rejectPrepared(error);
          }
        };
        void prepareAndStart();
        const prepared = await preparedReady;
        const status = await manager.readStatus(prepared.statusPath);
        if (!status) throw new Error("Background update did not create status");
        return { status: publicStatus(status) };
      } catch (error) {
        pendingIntent = null;
        await lock.release();
        throw error;
      }
    },

    async status(): Promise<UpdateStatusResult> {
      const extraFields = {
        ...buildActiveTasksFields(),
        ...buildRestartWhenIdleField(),
      };
      try {
        const context = await installedContext();
        await recoverUpdateOperationLock(context.common.stateDirectory);
        const current = await latestStatus(context);
        clearPendingIntentIfTerminal(current);
        return {
          status: current,
          ...extraFields,
        };
      } catch {
        return {
          status: null,
          ...extraFields,
        };
      }
    },

    async restartWhenIdle(
      restartOptions?: UpdateRestartWhenIdleParams,
    ): Promise<UpdateRestartWhenIdleResult> {
      return {
        restartWhenIdle: restartWhenIdleController.arm(restartOptions),
      };
    },

    async cancelRestartWhenIdle(): Promise<UpdateCancelRestartWhenIdleResult> {
      return {
        cancelled: restartWhenIdleController.cancel(),
        restartWhenIdle: null,
      };
    },

    pendingUpdateIntent(): HostUpdatePendingIntent | null {
      return pendingIntent;
    },

    async resolvePendingUpdateIntent(): Promise<HostUpdatePendingIntent | null> {
      if (!pendingIntent) return null;
      try {
        const context = await installedContext();
        await recoverUpdateOperationLock(context.common.stateDirectory);
        clearPendingIntentIfTerminal(await latestStatus(context));
      } catch {
        // Keep the in-memory intent when update state cannot be read.
      }
      return pendingIntent;
    },

    notifyActiveWorkChanged(): void {
      restartWhenIdleController.notifyActivityChanged();
    },

    setBackgroundStagingEnabled(enabled: boolean): void {
      if (disposed) return;
      const previous = backgroundStagingEnabled;
      backgroundStagingRevision += 1;
      backgroundStagingEnabled = enabled;
      if (!enabled) {
        backgroundStagingEpoch += 1;
        pendingBackgroundStagingResume = false;
        clearRetryTimer();
        retryState = null;
        if (backgroundPhase === "failed") {
          resetBackgroundState();
        }
        return;
      }
      if (
        !previous &&
        backgroundConfig.enabled &&
        cachedDiscovery &&
        cachedDiscovery.installable.available
      ) {
        if (!activeStaging && !activeBackgroundCycle) {
          void runBackgroundCycle();
        } else {
          pendingBackgroundStagingResume = true;
        }
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      restartWhenIdleController.dispose();
      clearTimers();
      backgroundAbort.abort();
    },
  });
  return coordinator;
}
