import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  downloadArtifact,
  validateArtifact,
  verifyArtifactFile,
  verifyDownloadedArtifact,
  type ArtifactDownloadProgress,
  type ArtifactDownloader,
  type ArtifactSource,
} from "./artifact.js";
import {
  reportReleaseDownload,
  type DownloadPingPlatform,
  type ReleaseDownloadReporter,
} from "./download-telemetry.js";
import type { ReleaseTarget } from "./github-release.js";
import {
  prefetchNpmRelease,
  resolveNpmConfiguration,
  resolveNpmPackageCacheFiles,
  type NpmConfiguration,
  type NpmDownloadProgress,
  type NpmReleaseTarget,
} from "./npm-registry.js";
import { OPERATION_ARTIFACT_FILES } from "./operation-state.js";
import {
  readStagedUpdate,
  stageArtifact as stageArtifactToDisk,
  stageNpm as stageNpmToDisk,
  verifyStagedArtifact,
  verifyStagedNpm as verifyStagedNpmRecord,
  type StageArtifactOptions,
  type StagedUpdateRecord,
  type StageNpmOptions,
} from "./staging.js";
import {
  parseUpdateStatus,
  requireSemanticVersion,
  type BackgroundUpdateInstallation,
  type BackgroundUpdateStatus,
} from "./status.js";

import { formatUpdateError } from "./error-format.js";
import { waitForUpdaterReady } from "./updater-ready.js";

const REQUEST_SCHEMA_VERSION = 1;
const WINDOWS_RENAME_RETRY_DELAYS_MS = [10, 30, 70, 150, 300] as const;

export interface PreparedUpdateInfo {
  version: string;
  installation: BackgroundUpdateInstallation;
  statusPath: string;
}

export interface CommonUpdateOptions {
  version: string;
  launcherPid: number;
  launcherExecutable: string;
  runtimeDescriptorPath: string;
  updaterExecutable: string;
  stateDirectory: string;
  /** The independent Host supervisor hands the prepared operation to the Updater. */
  serviceManaged?: boolean;
  restartTarget?: "desktop" | "web";
  restartDesktopShell?: boolean;
  dataDirectory?: string;
  onPrepared?(info: PreparedUpdateInfo): void | Promise<void>;
  /** Waits for an in-flight background staging job for this version before reusing or downloading. */
  waitForStaged?(): Promise<void>;
}

export interface NpmUpdateOptions extends CommonUpdateOptions {
  nodePath: string;
  npmCliPath: string;
  npmLauncherPath: string;
  packageRoot: string;
  target?: ReleaseTarget;
  npmConfigSha256?: string;
}

export interface WindowsInstallerUpdateOptions extends CommonUpdateOptions {
  artifact: ArtifactSource;
  installRoot: string;
}

export interface MacOsDmgUpdateOptions extends CommonUpdateOptions {
  artifact: ArtifactSource;
  appPath: string;
}

export interface LinuxArchiveUpdateOptions extends CommonUpdateOptions {
  artifact: ArtifactSource;
  installRoot: string;
}

export interface PreparedBackgroundUpdate {
  version: string;
  installation: BackgroundUpdateInstallation;
  requestPath: string;
  statusPath: string;
  helperPath: string;
  artifactPath?: string;
}

export interface StartedBackgroundUpdate extends PreparedBackgroundUpdate {
  updaterPid: number;
}

export interface BackgroundUpdateManagerDependencies {
  platform?: NodeJS.Platform;
  environment?: NodeJS.ProcessEnv;
  randomId?(): string;
  download?: ArtifactDownloader;
  reportDownload?: ReleaseDownloadReporter;
  spawnUpdater?(executable: string, requestPath: string): ChildProcess;
  /** Downloads an npm release into the npm cache before any service stops. */
  prefetchNpm?(
    target: NpmReleaseTarget,
    onProgress: (progress: NpmDownloadProgress) => Promise<void>,
  ): Promise<void>;
  /** Resolves global npm configuration digest and cache directory for config-drift checks. */
  resolveNpmConfiguration?(target: NpmReleaseTarget): Promise<NpmConfiguration>;
  /** Resolves relative `_cacache` content paths for the target npm packages. */
  resolveNpmPackageCacheFiles?(target: NpmReleaseTarget): Promise<string[]>;
  now?(): number;
}

export interface BackgroundUpdateManager {
  prepareNpm(options: NpmUpdateOptions): Promise<PreparedBackgroundUpdate>;
  prepareWindowsInstaller(
    options: WindowsInstallerUpdateOptions,
  ): Promise<PreparedBackgroundUpdate>;
  prepareMacOsDmg(options: MacOsDmgUpdateOptions): Promise<PreparedBackgroundUpdate>;
  prepareLinuxArchive(options: LinuxArchiveUpdateOptions): Promise<PreparedBackgroundUpdate>;
  stageArtifact(
    options: Omit<StageArtifactOptions, "download" | "now">,
  ): Promise<StagedUpdateRecord>;
  stageNpm(options: Omit<StageNpmOptions, "prefetchNpm" | "now">): Promise<StagedUpdateRecord>;
  verifyStagedNpm(options: {
    stateDirectory: string;
    npmTarget: NpmReleaseTarget;
    target?: ReleaseTarget;
  }): Promise<boolean>;
  /** Resolves only after the Updater validates the owner and is waiting for its exit. */
  start(
    prepared: PreparedBackgroundUpdate,
    transferOwnership?: (updaterPid: number) => Promise<void>,
  ): Promise<StartedBackgroundUpdate>;
  readStatus(statusPath: string): Promise<BackgroundUpdateStatus | null>;
}

interface InternalRequest {
  schema_version: 1;
  version: string;
  wait_pid: number;
  wait_executable: string;
  runtime_descriptor_path: string;
  status_path: string;
  service_managed?: true;
  restart_target?: "desktop" | "web";
  restart_desktop_shell?: true;
  data_directory?: string;
  installation:
    | {
        kind: "npm";
        node_path: string;
        npm_cli_path: string;
        npm_launcher_path: string;
        npm_package_root: string;
        npm_config_sha256?: string;
      }
    | {
        kind: "windows-installer";
        installer_path: string;
        artifact_sha256: string;
        install_root: string;
      }
    | {
        kind: "macos-dmg";
        dmg_path: string;
        artifact_sha256: string;
        app_path: string;
      }
    | {
        kind: "linux-archive";
        archive_path: string;
        artifact_sha256: string;
        install_root: string;
      };
}

interface PreparedCommonUpdate {
  version: string;
  launcherPid: number;
  launcherExecutable: string;
  runtimeDescriptorPath: string;
  stateDirectory: string;
  workDirectory: string;
  helperPath: string;
  requestPath: string;
  statusPath: string;
  serviceManaged?: boolean;
  restartTarget?: "desktop" | "web";
  restartDesktopShell?: boolean;
  dataDirectory?: string;
}

function errorMessage(error: unknown): string {
  return formatUpdateError(error, { fallback: "Update operation failed" });
}

function systemErrorCode(error: unknown): string | null {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : null;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function replaceStatusFile(temporaryPath: string, statusPath: string): Promise<void> {
  let retryIndex = 0;
  for (;;) {
    try {
      await rename(temporaryPath, statusPath);
      return;
    } catch (error) {
      const retryDelay = WINDOWS_RENAME_RETRY_DELAYS_MS[retryIndex];
      const code = systemErrorCode(error);
      if (
        process.platform !== "win32" ||
        retryDelay === undefined ||
        (code !== "EACCES" && code !== "EBUSY" && code !== "EPERM")
      ) {
        throw error;
      }
      retryIndex += 1;
      await delay(retryDelay);
    }
  }
}

function requireAbsolutePath(value: string, label: string): string {
  if (!path.isAbsolute(value)) throw new Error(`${label} must be an absolute path`);
  return path.normalize(value);
}

async function requireRegularFile(value: string, label: string): Promise<string> {
  const filePath = requireAbsolutePath(value, label);
  const metadata = await lstat(filePath).catch((error) => {
    throw new Error(`${label} is unavailable: ${errorMessage(error)}`);
  });
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`${label} must be a regular file`);
  }
  return filePath;
}

function requireLauncherPid(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("Launcher PID must be a positive integer");
  }
  return value;
}

async function writePrivateJson(filePath: string, value: unknown): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(value)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
}

function defaultSpawnUpdater(executable: string, requestPath: string): ChildProcess {
  const child = spawn(executable, ["apply", "--request", requestPath], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  return child;
}

function fallbackPlatformForInstallation(
  installation: BackgroundUpdateInstallation,
): DownloadPingPlatform | undefined {
  if (installation === "macos-dmg") return "macos";
  if (installation === "windows-installer") return "windows";
  if (installation === "linux-archive") return "linux";
  return undefined;
}

export function createBackgroundUpdateManager(
  dependencies: BackgroundUpdateManagerDependencies = {},
): BackgroundUpdateManager {
  const platform = dependencies.platform ?? process.platform;
  const randomId = dependencies.randomId ?? randomUUID;
  const download = dependencies.download ?? downloadArtifact;
  const reportDownload = dependencies.reportDownload ?? reportReleaseDownload;
  const spawnUpdater = dependencies.spawnUpdater ?? defaultSpawnUpdater;
  const prefetchNpm: NonNullable<BackgroundUpdateManagerDependencies["prefetchNpm"]> =
    dependencies.prefetchNpm ??
    ((target, onProgress) => prefetchNpmRelease(target, undefined, onProgress));
  const resolveNpmConfig =
    dependencies.resolveNpmConfiguration ??
    (dependencies.prefetchNpm ? undefined : resolveNpmConfiguration);
  const resolveNpmCacheFiles =
    dependencies.resolveNpmPackageCacheFiles ??
    (dependencies.prefetchNpm ? undefined : resolveNpmPackageCacheFiles);
  const now = dependencies.now ?? Date.now;
  const preparedRequests = new Set<string>();

  async function writeStatusSnapshot(
    statusPath: string,
    status: BackgroundUpdateStatus,
  ): Promise<void> {
    const temporaryPath = path.join(path.dirname(statusPath), `.update-status-${randomId()}.tmp`);
    try {
      await writeFile(temporaryPath, `${JSON.stringify(status)}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      await replaceStatusFile(temporaryPath, statusPath);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  }

  function statusSnapshot(
    version: string,
    installation: BackgroundUpdateInstallation,
    phase: BackgroundUpdateStatus["phase"],
    progress?: ArtifactDownloadProgress,
    error?: unknown,
  ): BackgroundUpdateStatus {
    return {
      schemaVersion: 1,
      version,
      installation,
      phase,
      updatedAt: Math.floor(now() / 1000),
      ...(progress?.downloadedBytes === undefined
        ? {}
        : { downloadedBytes: progress.downloadedBytes }),
      ...(progress?.totalBytes === undefined ? {} : { totalBytes: progress.totalBytes }),
      ...(error === undefined ? {} : { error: errorMessage(error) }),
    };
  }

  async function writeFailedStatus(
    statusPath: string,
    version: string,
    installation: BackgroundUpdateInstallation,
    error: unknown,
  ): Promise<void> {
    await writeStatusSnapshot(
      statusPath,
      statusSnapshot(version, installation, "failed", undefined, error),
    ).catch(() => undefined);
  }

  function progressReporter(
    statusPath: string,
    version: string,
    installation: BackgroundUpdateInstallation,
    totalBytes: number | undefined,
  ): { update(progress: ArtifactDownloadProgress): void; flush(): Promise<void> } {
    let lastProgress: ArtifactDownloadProgress = { downloadedBytes: 0, totalBytes };
    let lastWriteAt = 0;
    let queued = Promise.resolve();
    const enqueue = (progress: ArtifactDownloadProgress, force = false): void => {
      lastProgress = progress;
      const currentTime = Date.now();
      if (!force && currentTime - lastWriteAt < 250) return;
      lastWriteAt = currentTime;
      queued = queued
        .then(() =>
          writeStatusSnapshot(
            statusPath,
            statusSnapshot(version, installation, "downloading", lastProgress),
          ),
        )
        .catch(() => undefined);
    };
    enqueue(lastProgress, true);
    return {
      update(progress) {
        enqueue(progress);
      },
      async flush() {
        enqueue(lastProgress, true);
        await queued;
      },
    };
  }

  async function prepareCommon(
    options: CommonUpdateOptions,
    installation: BackgroundUpdateInstallation,
  ): Promise<PreparedCommonUpdate> {
    const version = requireSemanticVersion(options.version);
    const launcherPid = requireLauncherPid(options.launcherPid);
    const launcherExecutable = await requireRegularFile(
      options.launcherExecutable,
      "Launcher executable",
    );
    const runtimeDescriptorPath = requireAbsolutePath(
      options.runtimeDescriptorPath,
      "runtime descriptor path",
    );
    const updaterExecutable = await requireRegularFile(
      options.updaterExecutable,
      "Updater executable",
    );
    const stateDirectory = requireAbsolutePath(options.stateDirectory, "update state directory");
    const dataDirectory =
      options.dataDirectory === undefined
        ? undefined
        : requireAbsolutePath(options.dataDirectory, "data directory");
    if (options.restartTarget !== undefined && !["desktop", "web"].includes(options.restartTarget))
      throw new Error("Invalid update restart target");
    if (
      (options.serviceManaged || options.restartTarget === "web" || options.restartDesktopShell) &&
      !dataDirectory
    )
      throw new Error("Service updates require a data directory");
    await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
    const workDirectory = path.join(stateDirectory, `update-${version}-${randomId()}`);
    await mkdir(workDirectory, { recursive: false, mode: 0o700 });
    const executableSuffix = platform === "win32" ? ".exe" : "";
    const helperPath = path.join(workDirectory, `codexhost-updater${executableSuffix}`);
    await copyFile(updaterExecutable, helperPath);
    if (platform !== "win32") await chmod(helperPath, 0o700);
    const requestPath = path.join(workDirectory, "request-v1.json");
    const statusPath = path.join(workDirectory, "status-v1.json");
    await writePrivateJson(statusPath, statusSnapshot(version, installation, "downloading"));
    await options.onPrepared?.({ version, installation, statusPath });
    return {
      version,
      launcherPid,
      launcherExecutable,
      runtimeDescriptorPath,
      stateDirectory,
      workDirectory,
      helperPath,
      requestPath,
      statusPath,
      ...(options.serviceManaged ? { serviceManaged: true } : {}),
      ...(options.restartTarget ? { restartTarget: options.restartTarget } : {}),
      ...(options.restartDesktopShell ? { restartDesktopShell: true } : {}),
      ...(dataDirectory ? { dataDirectory } : {}),
    };
  }

  async function tryReuseStagedArtifact(
    common: PreparedCommonUpdate,
    source: ArtifactSource,
    temporaryPath: string,
  ): Promise<number | null> {
    const staged = await readStagedUpdate(common.stateDirectory);
    if (!staged || staged.version !== common.version) return null;
    const verified = await verifyStagedArtifact(common.stateDirectory, staged, source);
    if (!verified) return null;
    try {
      await copyFile(verified.artifactPath, temporaryPath);
      if (platform !== "win32") await chmod(temporaryPath, 0o600);
      return await verifyArtifactFile(source, temporaryPath);
    } catch {
      await rm(temporaryPath, { force: true });
      return null;
    }
  }

  async function prepareArtifact(
    common: PreparedCommonUpdate,
    installation: Exclude<BackgroundUpdateInstallation, "npm">,
    sourceValue: ArtifactSource,
    waitForStaged?: () => Promise<void>,
  ): Promise<{ source: ArtifactSource; artifactPath: string }> {
    const fileName = OPERATION_ARTIFACT_FILES[installation];
    const temporaryPath = path.join(common.workDirectory, `.${fileName}.download`);
    const artifactPath = path.join(common.workDirectory, fileName);
    let progress: ReturnType<typeof progressReporter> | undefined;
    try {
      const source = validateArtifact(sourceValue);
      await waitForStaged?.();
      const reusedSize = await tryReuseStagedArtifact(common, source, temporaryPath);
      if (reusedSize !== null) {
        await writeStatusSnapshot(
          common.statusPath,
          statusSnapshot(common.version, installation, "downloading", {
            downloadedBytes: reusedSize,
            totalBytes: source.size ?? reusedSize,
          }),
        );
        await rename(temporaryPath, artifactPath);
        return { source, artifactPath };
      }
      progress = progressReporter(common.statusPath, common.version, installation, source.size);
      const result = await download(source, temporaryPath, progress.update);
      progress.update({ downloadedBytes: result.bytes, totalBytes: source.size });
      await progress.flush();
      const finalUrl = new URL(result.finalUrl);
      if (finalUrl.protocol !== "https:" || finalUrl.username || finalUrl.password) {
        throw new Error("update artifact downloader returned a non-HTTPS URL");
      }
      await verifyDownloadedArtifact(source, temporaryPath, result);
      const fallbackPlatform = fallbackPlatformForInstallation(installation);
      void reportDownload({
        version: common.version,
        source,
        finalUrl: result.finalUrl,
        ...(fallbackPlatform ? { platform: fallbackPlatform } : {}),
        distribution: "installer",
        ...(common.dataDirectory ? { dataDirectory: common.dataDirectory } : {}),
        ...(dependencies.environment ? { environment: dependencies.environment } : {}),
      }).catch(() => undefined);
      await rename(temporaryPath, artifactPath);
      return { source, artifactPath };
    } catch (error) {
      await Promise.all([
        rm(temporaryPath, { force: true }),
        rm(`${temporaryPath}.part`, { force: true }),
        rm(`${temporaryPath}.part.meta`, { force: true }),
      ]);
      await progress?.flush();
      await writeFailedStatus(common.statusPath, common.version, installation, error);
      throw error;
    }
  }

  async function finalize(
    common: PreparedCommonUpdate,
    installation: InternalRequest["installation"],
    artifactPath?: string,
  ): Promise<PreparedBackgroundUpdate> {
    const request: InternalRequest = {
      schema_version: REQUEST_SCHEMA_VERSION,
      version: common.version,
      wait_pid: common.launcherPid,
      wait_executable: common.launcherExecutable,
      runtime_descriptor_path: common.runtimeDescriptorPath,
      status_path: common.statusPath,
      ...(common.serviceManaged ? { service_managed: true as const } : {}),
      ...(common.restartTarget ? { restart_target: common.restartTarget } : {}),
      ...(common.restartDesktopShell ? { restart_desktop_shell: true as const } : {}),
      ...(common.dataDirectory ? { data_directory: common.dataDirectory } : {}),
      installation,
    };
    try {
      await writePrivateJson(common.requestPath, request);
      await writeStatusSnapshot(
        common.statusPath,
        statusSnapshot(common.version, installation.kind, "prepared"),
      );
    } catch (error) {
      await writeFailedStatus(common.statusPath, common.version, installation.kind, error);
      throw error;
    }
    preparedRequests.add(common.requestPath);
    return Object.freeze({
      version: common.version,
      installation: installation.kind,
      requestPath: common.requestPath,
      statusPath: common.statusPath,
      helperPath: common.helperPath,
      ...(artifactPath === undefined ? {} : { artifactPath }),
    });
  }

  return Object.freeze({
    async prepareNpm(options: NpmUpdateOptions): Promise<PreparedBackgroundUpdate> {
      const common = await prepareCommon(options, "npm");
      try {
        const nodePath = await requireRegularFile(options.nodePath, "npm Node.js executable");
        const npmCliPath = await requireRegularFile(options.npmCliPath, "npm CLI");
        const packageRoot = requireAbsolutePath(options.packageRoot, "npm platform package root");
        await options.waitForStaged?.();
        const target = { nodePath, npmCliPath, packageRoot, version: common.version };
        const configuration = resolveNpmConfig ? await resolveNpmConfig(target) : undefined;
        const expectedConfigSha256 = options.npmConfigSha256 ?? configuration?.digest;
        const staged = await readStagedUpdate(common.stateDirectory);
        const alreadyStaged =
          staged !== null &&
          (await verifyStagedNpmRecord(staged, {
            version: common.version,
            ...(options.target ? { target: options.target } : {}),
            ...(expectedConfigSha256 ? { npmConfigSha256: expectedConfigSha256 } : {}),
            ...(configuration ? { npmCacheDirectory: configuration.cacheDirectory } : {}),
          }));
        if (!alreadyStaged) {
          // The Updater installs from this cache after the services stop, so a registry that is
          // unreachable or lacks the release fails here while everything keeps running.
          await prefetchNpm(
            { ...target, ...(configuration ? { configuration: configuration.environment } : {}) },
            (npmDownload) =>
              writeStatusSnapshot(common.statusPath, {
                ...statusSnapshot(common.version, "npm", "downloading"),
                npmDownload,
              }).catch(() => undefined),
          );
        }
        return await finalize(common, {
          kind: "npm",
          node_path: nodePath,
          npm_cli_path: npmCliPath,
          npm_launcher_path: await requireRegularFile(
            options.npmLauncherPath,
            "npm codexhost launcher",
          ),
          npm_package_root: packageRoot,
          ...(configuration ? { npm_config_sha256: configuration.digest } : {}),
        });
      } catch (error) {
        await writeFailedStatus(common.statusPath, common.version, "npm", error);
        throw error;
      }
    },

    async prepareWindowsInstaller(
      options: WindowsInstallerUpdateOptions,
    ): Promise<PreparedBackgroundUpdate> {
      if (platform !== "win32") throw new Error("Windows installer updates require Windows");
      const installRoot = requireAbsolutePath(options.installRoot, "Windows install root");
      const common = await prepareCommon(options, "windows-installer");
      const artifact = await prepareArtifact(
        common,
        "windows-installer",
        options.artifact,
        options.waitForStaged,
      );
      return finalize(
        common,
        {
          kind: "windows-installer",
          installer_path: artifact.artifactPath,
          artifact_sha256: artifact.source.sha256,
          install_root: installRoot,
        },
        artifact.artifactPath,
      );
    },

    async prepareMacOsDmg(options: MacOsDmgUpdateOptions): Promise<PreparedBackgroundUpdate> {
      if (platform !== "darwin") throw new Error("macOS DMG updates require macOS");
      const appPath = requireAbsolutePath(options.appPath, "macOS application path");
      if (path.extname(appPath) !== ".app") {
        throw new Error("macOS application path must end in .app");
      }
      const common = await prepareCommon(options, "macos-dmg");
      const artifact = await prepareArtifact(
        common,
        "macos-dmg",
        options.artifact,
        options.waitForStaged,
      );
      return finalize(
        common,
        {
          kind: "macos-dmg",
          dmg_path: artifact.artifactPath,
          artifact_sha256: artifact.source.sha256,
          app_path: appPath,
        },
        artifact.artifactPath,
      );
    },

    async prepareLinuxArchive(
      options: LinuxArchiveUpdateOptions,
    ): Promise<PreparedBackgroundUpdate> {
      if (platform !== "linux") throw new Error("Linux archive updates require Linux");
      const installRoot = requireAbsolutePath(options.installRoot, "Linux install root");
      const common = await prepareCommon(options, "linux-archive");
      const artifact = await prepareArtifact(
        common,
        "linux-archive",
        options.artifact,
        options.waitForStaged,
      );
      return finalize(
        common,
        {
          kind: "linux-archive",
          archive_path: artifact.artifactPath,
          artifact_sha256: artifact.source.sha256,
          install_root: installRoot,
        },
        artifact.artifactPath,
      );
    },

    stageArtifact(
      options: Omit<StageArtifactOptions, "download" | "now">,
    ): Promise<StagedUpdateRecord> {
      return stageArtifactToDisk({
        ...options,
        ...(dependencies.environment && !options.environment
          ? { environment: dependencies.environment }
          : {}),
        download,
        reportDownload: options.reportDownload ?? reportDownload,
        now,
      });
    },

    async stageNpm(
      options: Omit<StageNpmOptions, "prefetchNpm" | "now">,
    ): Promise<StagedUpdateRecord> {
      const configuration = resolveNpmConfig
        ? await resolveNpmConfig(options.npmTarget)
        : undefined;
      const npmTarget: NpmReleaseTarget = {
        ...options.npmTarget,
        ...(configuration ? { configuration: configuration.environment } : {}),
      };
      const npmConfigSha256 = options.npmConfigSha256 ?? configuration?.digest;
      const npmCacheDirectory = options.npmCacheDirectory ?? configuration?.cacheDirectory;
      const resolveCacheFiles = options.resolveCacheFiles ?? resolveNpmCacheFiles;
      return stageNpmToDisk({
        ...options,
        npmTarget,
        ...(npmConfigSha256 ? { npmConfigSha256 } : {}),
        ...(npmCacheDirectory ? { npmCacheDirectory } : {}),
        ...(resolveCacheFiles ? { resolveCacheFiles } : {}),
        prefetchNpm: (target, onProgress) =>
          prefetchNpm(target, async (progress) => {
            await onProgress?.(progress);
          }),
        now,
      });
    },

    async verifyStagedNpm(options: {
      stateDirectory: string;
      npmTarget: NpmReleaseTarget;
      target?: ReleaseTarget;
    }): Promise<boolean> {
      const staged = await readStagedUpdate(options.stateDirectory);
      if (!staged) return false;
      const configuration = resolveNpmConfig
        ? await resolveNpmConfig(options.npmTarget).catch(() => null)
        : undefined;
      if (configuration === null) return false;
      return verifyStagedNpmRecord(staged, {
        version: options.npmTarget.version,
        ...(options.target ? { target: options.target } : {}),
        ...(configuration ? { npmConfigSha256: configuration.digest } : {}),
        ...(configuration ? { npmCacheDirectory: configuration.cacheDirectory } : {}),
      });
    },

    async start(
      prepared: PreparedBackgroundUpdate,
      transferOwnership?: (updaterPid: number) => Promise<void>,
    ): Promise<StartedBackgroundUpdate> {
      if (!preparedRequests.delete(prepared.requestPath)) {
        throw new Error(
          "background update was not prepared by this manager or was already started",
        );
      }
      try {
        const child = spawnUpdater(prepared.helperPath, prepared.requestPath);
        await waitForUpdaterReady(
          child,
          () => this.readStatus(prepared.statusPath),
          undefined,
          async () => {
            if (child.pid === undefined)
              throw new Error("background Updater did not report a process ID");
            await transferOwnership?.(child.pid);
          },
        );
        return Object.freeze({ ...prepared, updaterPid: child.pid as number });
      } catch (error) {
        await writeFailedStatus(
          prepared.statusPath,
          prepared.version,
          prepared.installation,
          error,
        );
        throw error;
      }
    },

    async readStatus(statusPathValue: string): Promise<BackgroundUpdateStatus | null> {
      const statusPath = requireAbsolutePath(statusPathValue, "update status path");
      try {
        return parseUpdateStatus(JSON.parse(await readFile(statusPath, "utf8")));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
  });
}
