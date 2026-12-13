import path from "node:path";
import { dataDirectory } from "./paths.js";

import type {
  UpdateCheckResult,
  UpdateInstallation,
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
  fetchLatestGitHubRelease,
  fetchLatestGitHubReleaseWithGitHubCli,
  fetchLatestNpmRelease,
  fetchLatestRelease,
  readStagedUpdate,
  recoverUpdateOperationLock,
  resolveNpmRuntimePaths,
  selectInstallerReleaseArtifact,
  readRuntimeMetadata,
  verifyStagedArtifact,
  type BackgroundUpdateManager,
  type BackgroundUpdateStatus,
  type CodexhostLatestRelease,
  type CommonUpdateOptions,
  type DistributionMetadata,
  type NpmRuntimePaths,
  type PreparedBackgroundUpdate,
  type NpmReleaseAvailability,
} from "@codexhost/update-manager";

const ERROR_MAX_LENGTH = 500;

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
}

export interface ConsoleUpdates {
  check(target: ConsoleUpdateTarget, signal?: AbortSignal): Promise<UpdateCheckResult>;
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
  npmRelease?: NpmReleaseAvailability;
}

function boundedError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, ERROR_MAX_LENGTH) || "Update operation failed";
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
      fetchGitHub: async (githubSignal) => {
        const authenticated = await fetchLatestGitHubReleaseWithGitHubCli({
          environment,
          platform,
          signal: githubSignal,
        });
        return authenticated ?? fetchLatestGitHubRelease({ signal: githubSignal });
      },
      fetchCnb: (cnbSignal) => fetchLatestCnbRelease({ signal: cnbSignal }),
    });
  };
  let candidate: CodexhostLatestRelease | null = null;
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
   * The stable version the npm registry advertises, when GitHub Release version
   * discovery is unavailable (e.g. anonymous API rate limiting). Only npm
   * installations can proceed without the Release; native ones still need it.
   */
  const npmFallbackRelease = async (
    metadata: DistributionMetadata,
    target: ConsoleUpdateTarget,
    error: unknown,
  ): Promise<CodexhostLatestRelease> => {
    if (!metadata || installationKind(metadata) !== "npm") throw error;
    const npm = await resolveConsoleNpmPaths(target);
    const fallback = await fetchLatestNpmRelease(npm.nodePath, npm.npmCliPath);
    if (!fallback) throw error;
    return fallback;
  };

  const resolveReleaseForTarget = async (
    metadata: DistributionMetadata,
    target: ConsoleUpdateTarget,
    baselineVersion: string,
    signal?: AbortSignal,
  ): Promise<CodexhostLatestRelease> => {
    const release = await fetchLatest(baselineVersion, signal).catch((error) =>
      npmFallbackRelease(metadata, target, error),
    );
    if (
      signal?.aborted ||
      installationKind(metadata) !== "npm" ||
      !release.githubDiscoveryError ||
      compareSemanticVersions(metadata.version, release.version) < 0
    ) {
      return release;
    }
    try {
      const npm = await resolveConsoleNpmPaths(target);
      const fallback = await fetchLatestNpmRelease(npm.nodePath, npm.npmCliPath);
      if (fallback && compareSemanticVersions(release.version, fallback.version) < 0) {
        return fallback;
      }
    } catch {
      // Keep the discovered CNB release if npm fallback is unavailable.
    }
    return release;
  };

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
      restartTarget: target.restartTarget ?? "desktop",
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
    async check(target: ConsoleUpdateTarget, signal?: AbortSignal): Promise<UpdateCheckResult> {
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
        const release = await resolveReleaseForTarget(metadata, target, metadata.version, signal);
        candidate = release;
        const updateAvailable = compareSemanticVersions(metadata.version, release.version) < 0;
        const { available: installationAvailable, error } = updateAvailable
          ? await installable(metadata, target, release)
          : { available: false, error: null };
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
          ...(stagedVersion ? { stagedVersion, backgroundPhase: "ready" as const } : {}),
        };
      } catch (error) {
        return { ...empty, status, error: boundedError(error) };
      }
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
