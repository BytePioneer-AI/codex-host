import path from "node:path";
import { dataDirectory } from "./paths.js";

import type {
  UpdateCheckResult,
  UpdateInstallation,
  UpdateReleaseHistoryEntry,
  UpdateReleaseHistoryResult,
  UpdateStartResult,
  UpdateStatus,
  UpdateStatusResult,
} from "@codexhost/shared-contracts";
import {
  acquireUpdateOperationLock,
  cleanupStagedUpdates,
  cleanupTerminalUpdateState,
  compareSemanticVersions,
  createBackgroundUpdateManager,
  defaultUpdateStateDirectory,
  discoverActiveUpdateStatus,
  discoverRecentCompletedUpdateStatus,
  createNpmReleaseAvailability,
  fetchLatestCnbRelease,
  fetchLatestGitHubManifestRelease,
  fetchLatestNpmRelease,
  fetchLatestRelease,
  fetchRecentGitHubReleases,
  formatUpdateError,
  readStagedUpdate,
  recoverUpdateOperationLock,
  resolveNpmRuntimePaths,
  selectInstallerReleaseArtifact,
  readRuntimeMetadata,
  verifyStagedArtifact,
  type BackgroundUpdateManager,
  type BackgroundUpdateStatus,
  type CodexhostLatestRelease,
  type CodexhostReleaseHistoryEntry,
  type CommonUpdateOptions,
  type DistributionMetadata,
  type NpmRuntimePaths,
  type PreparedBackgroundUpdate,
  type NpmReleaseAvailability,
} from "@codexhost/update-manager";

const ERROR_MAX_LENGTH = 500;
const DEFAULT_CONSOLE_CHECK_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_CONSOLE_RELEASES_TTL_MS = 30 * 60 * 1000;
const DEFAULT_CONSOLE_RELEASES_LIMIT = 8;

export class ConsoleUpdateError extends Error {
  constructor(
    readonly code: "codex-running" | "unsupported" | "busy" | "stale" | "failed",
    message: string,
  ) {
    super(message);
    this.name = "ConsoleUpdateError";
  }
}

/** What the console knows about the installation at the time of the request. */
export interface ConsoleUpdateTarget {
  distribution: DistributionMetadata | null;
  appDirectory: string;
  /** Launcher runtime descriptor path from `inspect --json`. */
  runtimeDescriptorPath: string | null;
  codexhostRunning: boolean;
  dataDirectory?: string;
  restartTarget?: "desktop" | "web";
  restartDesktopShell?: boolean;
}

export interface ConsoleUpdates {
  check(
    target: ConsoleUpdateTarget,
    signalOrOptions?: AbortSignal | { signal?: AbortSignal; force?: boolean },
  ): Promise<UpdateCheckResult>;
  releases?(options?: {
    force?: boolean;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<UpdateReleaseHistoryResult>;
  start(target: ConsoleUpdateTarget): Promise<UpdateStartResult>;
  status(): Promise<UpdateStatusResult>;
}

export interface CreateConsoleUpdatesOptions {
  /** Called once the Updater owns the update; the console must then exit. */
  onHandedOff(): void;
  /** Terminal commands must stay alive until the Updater confirms handoff. */
  waitForHandoff?: boolean;
  environment?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Process the Updater waits on before installing: this console. */
  processId?: number;
  processExecutable?: string;
  stateDirectory?: string;
  manager?: BackgroundUpdateManager;
  fetchLatest?(signal?: AbortSignal): Promise<CodexhostLatestRelease>;
  fetchRecentReleases?(options?: {
    limit?: number;
    signal?: AbortSignal;
  }): Promise<readonly CodexhostReleaseHistoryEntry[]>;
  npmRelease?: NpmReleaseAvailability;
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

function installationKind(metadata: DistributionMetadata): UpdateInstallation {
  if (metadata.distribution === "npm") return "npm";
  if (metadata.target.startsWith("windows-")) return "windows-installer";
  if (metadata.target.startsWith("macos-")) return "macos-dmg";
  return "linux-archive";
}

export function createConsoleUpdates(options: CreateConsoleUpdatesOptions): ConsoleUpdates {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const manager = options.manager ?? createBackgroundUpdateManager({ platform, environment });
  const npmRelease = options.npmRelease ?? createNpmReleaseAvailability();
  const stateDirectory = (): string =>
    options.stateDirectory ?? defaultUpdateStateDirectory(platform, environment);
  const fetchLatest = async (
    currentVersion?: string,
    signal?: AbortSignal,
  ): Promise<CodexhostLatestRelease> => {
    if (options.fetchLatest) return options.fetchLatest(signal);
    return fetchLatestRelease({
      timeoutMs: 15_000,
      ...(signal ? { signal } : {}),
      ...(currentVersion ? { currentVersion } : {}),
      fetchGitHub: (githubSignal) => fetchLatestGitHubManifestRelease({ signal: githubSignal }),
      fetchCnb: (cnbSignal) => fetchLatestCnbRelease({ signal: cnbSignal }),
    });
  };
  let candidate: CodexhostLatestRelease | null = null;
  let cachedCheck: {
    versionKey: string;
    release: CodexhostLatestRelease;
    checkedAt: number;
    installable: { available: boolean; error: string | null };
  } | null = null;
  let cachedReleases: {
    entries: readonly UpdateReleaseHistoryEntry[];
    fetchedAt: number;
    capacity: number;
  } | null = null;
  let activeCheckRefresh: Promise<void> | null = null;
  let activeReleases: {
    capacity: number;
    promise: Promise<UpdateReleaseHistoryResult>;
  } | null = null;
  let handedOff = false;

  const resolveConsoleNpmPaths = async (target: ConsoleUpdateTarget): Promise<NpmRuntimePaths> => {
    try {
      return await resolveNpmRuntimePaths({
        packageRoot: path.dirname(target.appDirectory),
        environment,
        platform,
      });
    } catch (error) {
      throw new ConsoleUpdateError("unsupported", boundedError(error));
    }
  };

  /**
   * The stable version the npm registry advertises, when both formal release
   * discovery sources (GitHub and CNB) are unavailable. Only npm installations
   * can proceed without a formal Release; native ones still need it.
   */
  const npmFallbackRelease = async (
    metadata: DistributionMetadata,
    target: ConsoleUpdateTarget,
    error: unknown,
    signal?: AbortSignal,
  ): Promise<CodexhostLatestRelease> => {
    if (signal?.aborted) throw error;
    if (!metadata || installationKind(metadata) !== "npm") throw error;
    const npm = await resolveConsoleNpmPaths(target);
    const fallback = await fetchLatestNpmRelease(npm.nodePath, npm.npmCliPath);
    if (!fallback) throw error;
    return fallback;
  };

  const resolveReleaseForTarget = (
    metadata: DistributionMetadata,
    target: ConsoleUpdateTarget,
    baselineVersion: string,
    signal?: AbortSignal,
  ): Promise<CodexhostLatestRelease> =>
    fetchLatest(baselineVersion, signal).catch((error) =>
      npmFallbackRelease(metadata, target, error, signal),
    );

  let currentStatusPath: string | null = null;

  async function latestStatus(): Promise<UpdateStatus | null> {
    if (!currentStatusPath) {
      const active = await discoverActiveUpdateStatus(stateDirectory());
      if (!active) {
        const completed = await discoverRecentCompletedUpdateStatus(stateDirectory());
        return completed ? publicStatus(completed.status) : null;
      }
      currentStatusPath = active.statusPath;
    }
    const status = await manager.readStatus(currentStatusPath);
    return status ? publicStatus(status) : null;
  }

  /**
   * `false` without an error means the release is not yet in the npm registry this
   * installation updates from; it is offered once it is.
   */
  async function installable(
    metadata: DistributionMetadata,
    target: ConsoleUpdateTarget,
    release: CodexhostLatestRelease,
  ): Promise<{ available: boolean; error: string | null }> {
    if (installationKind(metadata) === "npm") {
      try {
        const npm = await resolveConsoleNpmPaths(target);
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
      selectInstallerReleaseArtifact(release, metadata.target);
      return { available: true, error: null };
    } catch {
      return {
        available: false,
        error: "The latest GitHub Release has no verified asset for this installation",
      };
    }
  }

  async function prepare(
    metadata: DistributionMetadata,
    target: ConsoleUpdateTarget,
    release: CodexhostLatestRelease,
    onPrepared: NonNullable<CommonUpdateOptions["onPrepared"]>,
  ): Promise<PreparedBackgroundUpdate> {
    const resourcesRoot = path.dirname(target.appDirectory);
    const common: CommonUpdateOptions = {
      version: release.version,
      launcherPid: options.processId ?? process.pid,
      launcherExecutable: options.processExecutable ?? process.execPath,
      runtimeDescriptorPath: target.runtimeDescriptorPath as string,
      updaterExecutable: path.join(
        resourcesRoot,
        "libexec",
        platform === "win32" ? "codexhost-updater.exe" : "codexhost-updater",
      ),
      stateDirectory: stateDirectory(),
      dataDirectory: target.dataDirectory ?? dataDirectory(environment),
      restartTarget: target.restartTarget ?? "web",
      ...(target.restartDesktopShell ? { restartDesktopShell: true } : {}),
      onPrepared,
    };
    const kind = installationKind(metadata);
    if (kind === "npm") {
      const npm = await resolveConsoleNpmPaths(target);
      return manager.prepareNpm({
        ...common,
        packageRoot: npm.packageRoot,
        target: metadata.target,
        nodePath: npm.nodePath,
        npmCliPath: npm.npmCliPath,
        npmLauncherPath: npm.npmLauncherPath,
      });
    }
    const artifact = selectInstallerReleaseArtifact(release, metadata.target).source;
    if (kind === "windows-installer") {
      return manager.prepareWindowsInstaller({ ...common, artifact, installRoot: resourcesRoot });
    }
    if (kind === "linux-archive") {
      return manager.prepareLinuxArchive({ ...common, artifact, installRoot: resourcesRoot });
    }
    // Contents/Resources/app → the .app bundle.
    const appPath = path.dirname(path.dirname(resourcesRoot));
    return manager.prepareMacOsDmg({ ...common, artifact, appPath });
  }

  return Object.freeze({
    async check(
      target: ConsoleUpdateTarget,
      signalOrOptions?: AbortSignal | { signal?: AbortSignal; force?: boolean },
    ): Promise<UpdateCheckResult> {
      const signal =
        signalOrOptions && "aborted" in signalOrOptions ? signalOrOptions : signalOrOptions?.signal;
      const force =
        signalOrOptions && !("aborted" in signalOrOptions) ? signalOrOptions.force === true : false;
      const metadata = target.distribution;
      const runtime = metadata
        ? null
        : await readRuntimeMetadata(path.join(target.appDirectory, "main.js"), environment).catch(
            () => null,
          );
      const empty: UpdateCheckResult = {
        currentVersion: metadata?.version ?? runtime?.version ?? "0.0.0",
        installation: metadata ? installationKind(metadata) : null,
        latestVersion: null,
        updateAvailable: false,
        installationAvailable: false,
        releaseNotes: null,
        releaseNotesUrl: null,
        status: null,
        error: null,
      };
      if (!metadata) {
        return { ...empty, error: "This codexhost is a source checkout without release metadata" };
      }
      let status: UpdateStatus | null = null;
      try {
        await recoverUpdateOperationLock(stateDirectory());
        await cleanupTerminalUpdateState(stateDirectory());
        await cleanupStagedUpdates(stateDirectory(), { currentVersion: metadata.version });
        status = await latestStatus();
        const versionKey = `${metadata.version}:${metadata.distribution}:${metadata.target}`;
        const cacheMatches =
          !force && cachedCheck !== null && cachedCheck.versionKey === versionKey;
        let release: CodexhostLatestRelease;
        let installationAvailable: boolean;
        let error: string | null;
        let checkedAt: number;
        let stale = false;
        if (cacheMatches && cachedCheck) {
          release = cachedCheck.release;
          const updateAvailable = compareSemanticVersions(metadata.version, release.version) < 0;
          installationAvailable = updateAvailable ? cachedCheck.installable.available : false;
          error = updateAvailable ? cachedCheck.installable.error : null;
          checkedAt = cachedCheck.checkedAt;
          stale = Date.now() - cachedCheck.checkedAt >= DEFAULT_CONSOLE_CHECK_CACHE_TTL_MS;
          if (stale && !activeCheckRefresh) {
            const refresh = (async () => {
              try {
                const freshRelease = await resolveReleaseForTarget(
                  metadata,
                  target,
                  metadata.version,
                );
                candidate = freshRelease;
                const freshUpdateAvailable =
                  compareSemanticVersions(metadata.version, freshRelease.version) < 0;
                const freshInstallable = freshUpdateAvailable
                  ? await installable(metadata, target, freshRelease)
                  : { available: false, error: null };
                cachedCheck = {
                  versionKey,
                  release: freshRelease,
                  checkedAt: Date.now(),
                  installable: freshInstallable,
                };
              } catch {
                // Keep the stale cached snapshot when background refresh fails.
              }
            })().finally(() => {
              if (activeCheckRefresh === refresh) activeCheckRefresh = null;
            });
            activeCheckRefresh = refresh;
          }
        } else {
          release = await resolveReleaseForTarget(metadata, target, metadata.version, signal);
          candidate = release;
          const updateAvailable = compareSemanticVersions(metadata.version, release.version) < 0;
          const installableResult = updateAvailable
            ? await installable(metadata, target, release)
            : { available: false, error: null };
          installationAvailable = installableResult.available;
          error = installableResult.error;
          checkedAt = Date.now();
          cachedCheck = {
            versionKey,
            release,
            checkedAt,
            installable: installableResult,
          };
        }
        const updateAvailable = compareSemanticVersions(metadata.version, release.version) < 0;
        let stagedVersion: string | null = null;
        if (updateAvailable && installationAvailable) {
          if (installationKind(metadata) === "npm") {
            try {
              const npm = await resolveConsoleNpmPaths(target);
              const verified = await manager.verifyStagedNpm({
                stateDirectory: stateDirectory(),
                target: metadata.target,
                npmTarget: {
                  nodePath: npm.nodePath,
                  npmCliPath: npm.npmCliPath,
                  packageRoot: npm.packageRoot,
                  version: release.version,
                },
              });
              if (verified) stagedVersion = release.version;
            } catch {
              // Missing npm paths or changed configuration falls back to live download.
            }
          } else {
            const staged = await readStagedUpdate(stateDirectory());
            if (
              staged &&
              staged.distribution === "installer" &&
              staged.version === release.version &&
              staged.target === metadata.target
            ) {
              try {
                const selected = selectInstallerReleaseArtifact(release, metadata.target);
                const verified = await verifyStagedArtifact(
                  stateDirectory(),
                  staged,
                  selected.source,
                );
                if (verified) stagedVersion = staged.version;
              } catch {
                // Invalid or missing staged artifact falls back to live download.
              }
            }
          }
        }
        return {
          ...empty,
          latestVersion: release.version,
          updateAvailable,
          installationAvailable,
          releaseNotes: release.releaseNotes,
          releaseNotesUrl: release.releaseNotesUrl,
          status,
          error,
          checkedAt,
          ...(stale ? { stale: true } : {}),
          ...(stagedVersion ? { stagedVersion, backgroundPhase: "ready" as const } : {}),
        };
      } catch (error) {
        return { ...empty, status, error: boundedError(error) };
      }
    },

    async releases(
      releaseOptions: { force?: boolean; limit?: number; signal?: AbortSignal } = {},
    ): Promise<UpdateReleaseHistoryResult> {
      const limit = Math.max(
        1,
        Math.min(20, Math.floor(releaseOptions.limit ?? DEFAULT_CONSOLE_RELEASES_LIMIT)),
      );
      if (
        !releaseOptions.force &&
        cachedReleases !== null &&
        cachedReleases.entries.length > 0 &&
        cachedReleases.capacity >= limit &&
        Date.now() - cachedReleases.fetchedAt < DEFAULT_CONSOLE_RELEASES_TTL_MS
      ) {
        return {
          releases: cachedReleases.entries.slice(0, limit),
          fetchedAt: cachedReleases.fetchedAt,
        };
      }
      if (!releaseOptions.force && activeReleases && activeReleases.capacity >= limit) {
        const joined = await activeReleases.promise;
        return {
          ...joined,
          releases: joined.releases.slice(0, limit),
        };
      }
      const fetchReleases = async (): Promise<UpdateReleaseHistoryResult> => {
        try {
          const fetched = options.fetchRecentReleases
            ? await options.fetchRecentReleases({
                limit,
                ...(releaseOptions.signal ? { signal: releaseOptions.signal } : {}),
              })
            : await fetchRecentGitHubReleases({
                limit,
                ...(releaseOptions.signal ? { signal: releaseOptions.signal } : {}),
              });
          const entries: readonly UpdateReleaseHistoryEntry[] = Object.freeze(
            fetched.map((entry) => ({
              version: entry.version,
              publishedAt: entry.publishedAt,
              releaseNotes: entry.releaseNotes,
              releaseNotesUrl: entry.releaseNotesUrl,
            })),
          );
          const fetchedAt = Date.now();
          if (entries.length > 0) {
            if (
              !cachedReleases ||
              limit >= cachedReleases.capacity ||
              Date.now() - cachedReleases.fetchedAt >= DEFAULT_CONSOLE_RELEASES_TTL_MS
            ) {
              cachedReleases = { entries, fetchedAt, capacity: limit };
            }
            return { releases: entries.slice(0, limit), fetchedAt };
          }
        } catch {
          // Fall through to cached or candidate fallback.
        }
        if (cachedReleases && cachedReleases.entries.length > 0) {
          return {
            releases: cachedReleases.entries.slice(0, limit),
            fetchedAt: cachedReleases.fetchedAt,
            degraded: true,
          };
        }
        if (candidate) {
          return {
            releases: [
              {
                version: candidate.version,
                publishedAt: candidate.publishedAt ?? null,
                releaseNotes: candidate.releaseNotes,
                releaseNotesUrl: candidate.releaseNotesUrl,
              },
            ].slice(0, limit),
            fetchedAt: cachedCheck?.checkedAt ?? null,
            degraded: true,
          };
        }
        return { releases: [], fetchedAt: null, degraded: true };
      };
      const flight = {
        capacity: limit,
        promise: fetchReleases().finally(() => {
          if (activeReleases === flight) activeReleases = null;
        }),
      };
      activeReleases = flight;
      const result = await flight.promise;
      return {
        ...result,
        releases: result.releases.slice(0, limit),
      };
    },

    async start(target: ConsoleUpdateTarget): Promise<UpdateStartResult> {
      if (target.codexhostRunning) {
        throw new ConsoleUpdateError(
          "codex-running",
          "codexhost is running; update from Codex settings or quit Codex Desktop first",
        );
      }
      const metadata = target.distribution;
      if (!metadata) {
        throw new ConsoleUpdateError("unsupported", "A source checkout cannot update itself");
      }
      if (!target.runtimeDescriptorPath || !path.isAbsolute(target.runtimeDescriptorPath)) {
        throw new ConsoleUpdateError("unsupported", "The Launcher runtime path is unavailable");
      }
      if (handedOff) {
        const existing = await latestStatus();
        if (existing) return { status: existing };
      }
      const directory = stateDirectory();
      await recoverUpdateOperationLock(directory);
      const lock = await acquireUpdateOperationLock(directory);
      if (!lock) {
        const existing = await latestStatus();
        if (existing) return { status: existing };
        throw new ConsoleUpdateError("busy", "Another update operation is already active");
      }
      currentStatusPath = null;
      try {
        const release = await resolveReleaseForTarget(
          metadata,
          target,
          candidate?.version ?? metadata.version,
        );
        if (
          compareSemanticVersions(metadata.version, release.version) >= 0 ||
          (candidate && candidate.version !== release.version)
        ) {
          throw new ConsoleUpdateError(
            "stale",
            "The selected update is no longer the current GitHub Release",
          );
        }
        let resolvePrepared!: (statusPath: string) => void;
        let rejectPrepared!: (error: unknown) => void;
        const preparedReady = new Promise<string>((resolve, reject) => {
          resolvePrepared = resolve;
          rejectPrepared = reject;
        });
        const run = async (): Promise<void> => {
          try {
            const prepared = await prepare(metadata, target, release, async (info) => {
              await lock.setStatusPath(info.statusPath);
              currentStatusPath = info.statusPath;
              resolvePrepared(info.statusPath);
            });
            // The console runs outside the Codex Desktop process tree on every
            // platform, so it starts the Updater itself and then exits so the
            // Updater's wait on this process completes.
            await manager.start(prepared, (pid) => lock.transferTo(pid));
            handedOff = true;
            options.onHandedOff();
          } catch (error) {
            await lock.release();
            throw error;
          }
        };
        const completion = run();
        void completion.catch(rejectPrepared);
        const statusPath = await preparedReady;
        if (options.waitForHandoff) await completion;
        const status = await manager.readStatus(statusPath);
        if (!status) throw new Error("Background update did not create status");
        return { status: publicStatus(status) };
      } catch (error) {
        await lock.release();
        throw error;
      }
    },

    async status(): Promise<UpdateStatusResult> {
      try {
        await recoverUpdateOperationLock(stateDirectory());
        return { status: await latestStatus() };
      } catch {
        return { status: null };
      }
    },
  });
}
