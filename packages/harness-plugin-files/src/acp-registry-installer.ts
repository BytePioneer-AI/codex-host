import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { commandInvocation } from "@codexhost/harness-discovery";
import {
  ACP_REGISTRY_BINARY_MAX_BYTES,
  acpRegistryAgentIdSchema,
  acpRegistryAgentSchema,
  acpRegistryHttpsUrlSchema,
  acpRegistryInstallConfirmationSchema,
  acpRegistryInstalledRecordSchema,
  acpRegistryNpxPackageSpecSchema,
  acpRegistryUvxPackageSpecSchema,
  customAcpAgentConfigSchema,
  registryHarnessIdFor,
  type AcpRegistryAgent,
  type AcpRegistryInstallConfirmation,
  type AcpRegistryInstalledRecord,
  type CustomAcpAgentConfig,
  type CustomAcpHarnessId,
} from "@codexhost/shared-contracts";
import lockfile from "proper-lockfile";

import {
  assertSha256,
  extractSafeArchive,
  isPathInside,
  resolveExtractedCommand,
  type AcpRegistryArchiveLimits,
} from "./acp-registry-archive.js";
import {
  resolveAcpRegistryDataDir,
  resolvePlatformTarget,
  type AcpRegistryLibc,
  type AcpRegistryResolvedPlan,
} from "./acp-registry-catalog.js";
import { downloadAcpRegistryBytes } from "./acp-registry-http.js";
import { CustomAcpAgentsStore } from "./custom-acp-agents.js";
import { renameWithWindowsRetry } from "./rename-with-windows-retry.js";

const DEFAULT_BINARY_DOWNLOAD_TIMEOUT_MS = 120_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 180_000;
const COMMAND_KILL_GRACE_MS = 1_500;
const COMMAND_SETTLE_GRACE_MS = 2_000;
const MAX_CAPTURED_OUTPUT_BYTES = 64 * 1024;

export class AcpRegistryInstallError extends Error {}

export class AcpRegistryConfirmationMismatchError extends AcpRegistryInstallError {}

export interface AcpRegistryCommandInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface AcpRegistryCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type AcpRegistryCommandRunner = (
  invocation: AcpRegistryCommandInvocation,
) => Promise<AcpRegistryCommandResult>;

export interface AcpRegistryInstallerOptions {
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly dataDir?: string | undefined;
  readonly agentsStore?: CustomAcpAgentsStore | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly commandRunner?: AcpRegistryCommandRunner | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly libc?: AcpRegistryLibc | undefined;
  readonly now?: (() => Date) | undefined;
  readonly downloadTimeoutMs?: number | undefined;
  readonly commandTimeoutMs?: number | undefined;
  readonly archiveLimits?: AcpRegistryArchiveLimits | undefined;
  readonly npmCommand?: string | undefined;
  readonly uvCommand?: string | undefined;
}

export interface AcpRegistryInstallOptions {
  readonly sourceUrl?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly downloadTimeoutMs?: number | undefined;
  readonly commandTimeoutMs?: number | undefined;
  readonly archiveLimits?: AcpRegistryArchiveLimits | undefined;
}

export interface AcpRegistryInstallResult {
  readonly record: AcpRegistryInstalledRecord;
  readonly agentConfig: CustomAcpAgentConfig;
}

export interface AcpRegistryUninstallResult {
  readonly harnessId: CustomAcpHarnessId;
  readonly removedConfig: boolean;
  readonly removedFiles: boolean;
}

export function buildSanitizedToolEnv(
  environment: NodeJS.ProcessEnv = process.env,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      upper.startsWith("CODEXHOST_") ||
      upper === "ELECTRON_RUN_AS_NODE" ||
      upper === "NODE_OPTIONS"
    ) {
      continue;
    }
    sanitized[key] = value;
  }
  return { ...sanitized, ...extra };
}

function killCommandTree(
  child: ReturnType<typeof spawn>,
  signal: NodeJS.Signals,
  detached: boolean,
  platform: NodeJS.Platform,
): void {
  const pid = child.pid;
  if (!pid) return;
  if (platform === "win32") {
    if (signal === "SIGKILL") {
      const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
      const taskkill =
        root && path.win32.isAbsolute(root)
          ? path.win32.join(root, "System32", "taskkill.exe")
          : "taskkill";
      try {
        execFile(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* Process already exited. */
          }
        });
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* Process already exited. */
        }
      }
      return;
    }
    try {
      child.kill(signal);
    } catch {
      /* Process already exited. */
    }
    return;
  }
  try {
    process.kill(detached ? -pid : pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      try {
        child.kill(signal);
      } catch {
        /* Process already exited. */
      }
    }
  }
}

function defaultCommandRunner(
  {
    command,
    args,
    cwd,
    env,
    signal,
    timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  }: AcpRegistryCommandInvocation,
  platform: NodeJS.Platform = process.platform,
): Promise<AcpRegistryCommandResult> {
  return new Promise<AcpRegistryCommandResult>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AcpRegistryInstallError("Installation command aborted", { cause: signal.reason }));
      return;
    }
    const wrapped = commandInvocation(command, args, env, platform);
    const detached = platform !== "win32";
    const child = spawn(wrapped.command, wrapped.arguments, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached,
      windowsHide: true,
      windowsVerbatimArguments: wrapped.windowsVerbatimArguments,
      shell: false,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    const escalateTermination = (error: AcpRegistryInstallError) => {
      if (platform === "win32") {
        // On Windows, sending SIGTERM first exits outer cmd.exe immediately and triggers `close`
        // before the escalation timer fires, stranding child npm/uv processes. Terminate the
        // entire process tree immediately while the root PID is still alive.
        killCommandTree(child, "SIGKILL", detached, platform);
        child.stdout?.destroy();
        child.stderr?.destroy();
        settleTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        }, COMMAND_SETTLE_GRACE_MS);
        return;
      }
      killCommandTree(child, "SIGTERM", detached, platform);
      killTimer = setTimeout(() => {
        killCommandTree(child, "SIGKILL", detached, platform);
        child.stdout?.destroy();
        child.stderr?.destroy();
        settleTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        }, COMMAND_SETTLE_GRACE_MS);
      }, COMMAND_KILL_GRACE_MS);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killCommandTree(child, "SIGKILL", detached, platform);
      child.stdout?.destroy();
      child.stderr?.destroy();
      reject(
        new AcpRegistryInstallError("Installation command aborted", {
          cause: signal?.reason,
        }),
      );
    };

    const timer = setTimeout(() => {
      timedOut = true;
      escalateTermination(
        new AcpRegistryInstallError(`Installation command "${command}" timed out`),
      );
    }, timeoutMs);

    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_CAPTURED_OUTPUT_BYTES) return;
      const remaining = MAX_CAPTURED_OUTPUT_BYTES - stdoutBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_CAPTURED_OUTPUT_BYTES) return;
      const remaining = MAX_CAPTURED_OUTPUT_BYTES - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new AcpRegistryInstallError(`Failed to run "${command}": ${error.message}`, {
          cause: error,
        }),
      );
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (timedOut) {
        reject(new AcpRegistryInstallError(`Installation command "${command}" timed out`));
        return;
      }
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8"),
        stderr: Buffer.concat(stderrChunks, stderrBytes).toString("utf8"),
      });
    });
  });
}

function sameStringArray(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameStringRecord(
  a: Readonly<Record<string, string>> | undefined,
  b: Readonly<Record<string, string>> | undefined,
): boolean {
  const leftEntries = Object.entries(a ?? {});
  const rightEntries = Object.entries(b ?? {});
  if (leftEntries.length !== rightEntries.length) return false;
  return leftEntries.every(([key, value]) => Object.hasOwn(b ?? {}, key) && b?.[key] === value);
}

function assertConfirmationMatches(
  expected: AcpRegistryInstallConfirmation,
  provided: AcpRegistryInstallConfirmation,
): void {
  const expectedSha = expected.sha256?.toLowerCase();
  const providedSha = provided.sha256?.toLowerCase();
  if (
    expected.sourceUrl !== provided.sourceUrl ||
    expected.agentId !== provided.agentId ||
    expected.version !== provided.version ||
    expected.distributionKind !== provided.distributionKind ||
    expected.platform !== provided.platform ||
    expected.targetSpec !== provided.targetSpec ||
    expected.command !== provided.command ||
    !sameStringArray(expected.args, provided.args) ||
    !sameStringRecord(expected.env, provided.env) ||
    expectedSha !== providedSha
  ) {
    throw new AcpRegistryConfirmationMismatchError(
      `Install confirmation snapshot does not match resolved target for "${expected.agentId}"@${expected.version}`,
    );
  }
}

function extractNpmPackageName(packageSpec: string): string {
  if (packageSpec.startsWith("@")) {
    const slashIndex = packageSpec.indexOf("/");
    if (slashIndex !== -1) {
      const versionAt = packageSpec.indexOf("@", slashIndex + 1);
      return versionAt === -1 ? packageSpec : packageSpec.slice(0, versionAt);
    }
    return packageSpec;
  }
  const versionAt = packageSpec.indexOf("@");
  return versionAt > 0 ? packageSpec.slice(0, versionAt) : packageSpec;
}

async function readNpmDeclaredBinNames(npmDir: string, packageSpec: string): Promise<string[]> {
  const packageName = extractNpmPackageName(packageSpec);
  const manifestPath = path.join(npmDir, "node_modules", ...packageName.split("/"), "package.json");
  try {
    const raw = JSON.parse(await readFile(manifestPath, "utf8")) as {
      name?: unknown;
      bin?: unknown;
    };
    if (typeof raw.bin === "string") {
      const fallback = packageName.includes("/")
        ? packageName.slice(packageName.indexOf("/") + 1)
        : packageName;
      return fallback ? [fallback] : [];
    }
    if (raw.bin && typeof raw.bin === "object" && !Array.isArray(raw.bin)) {
      return Object.keys(raw.bin as Record<string, unknown>).filter((key) => key.length > 0);
    }
  } catch {
    // Fall back to scanning node_modules/.bin directly.
  }
  return [];
}

function pickBinEntryName(
  entries: readonly string[],
  preferredNames: readonly string[],
  platform: NodeJS.Platform,
): string | undefined {
  const filtered = entries.filter((name) => !name.startsWith("."));
  const suffixes = platform === "win32" ? [".cmd", ".exe", ""] : [""];

  for (const preferred of preferredNames) {
    for (const suffix of suffixes) {
      const exact = filtered.find((entry) => entry === `${preferred}${suffix}`);
      if (exact) return exact;
    }
    if (platform === "win32") {
      const lower = preferred.toLowerCase();
      for (const suffix of suffixes) {
        const ciMatch = filtered.find((entry) => entry.toLowerCase() === `${lower}${suffix}`);
        if (ciMatch) return ciMatch;
      }
    }
  }

  // Group Windows wrapper siblings (foo, foo.cmd, foo.ps1) by stem when selecting a single binary.
  const stems = new Map<string, string[]>();
  for (const entry of filtered) {
    if (entry.toLowerCase().endsWith(".ps1")) continue;
    const stem = entry.replace(/\.(?:cmd|exe|bat)$/iu, "");
    const list = stems.get(stem) ?? [];
    list.push(entry);
    stems.set(stem, list);
  }
  if (stems.size === 1) {
    const [onlyGroup] = stems.values();
    if (onlyGroup && onlyGroup.length > 0) {
      if (platform === "win32") {
        return (
          onlyGroup.find((item) => item.toLowerCase().endsWith(".exe")) ??
          onlyGroup.find((item) => item.toLowerCase().endsWith(".cmd")) ??
          onlyGroup[0]
        );
      }
      return onlyGroup.find((item) => !/\.(?:cmd|exe|bat)$/iu.test(item)) ?? onlyGroup[0];
    }
  }
  return undefined;
}

async function verifyEntryInsideRoot(rootDir: string, entryPath: string): Promise<string> {
  const rootReal = await realpath(rootDir);
  const resolved = await realpath(entryPath).catch((error) => {
    throw new AcpRegistryInstallError(`Installed executable not found: "${entryPath}"`, {
      cause: error,
    });
  });
  if (!isPathInside(resolved, rootReal) || resolved === rootReal) {
    throw new AcpRegistryInstallError(`Installed executable escapes version root: "${entryPath}"`);
  }
  const info = await lstat(resolved);
  if (!info.isFile()) {
    throw new AcpRegistryInstallError(`Installed executable is not a regular file: "${entryPath}"`);
  }
  if (process.platform !== "win32") {
    await chmod(resolved, 0o755);
  }
  const entryParentReal = await realpath(path.dirname(entryPath));
  if (!isPathInside(entryParentReal, rootReal)) {
    throw new AcpRegistryInstallError(`Installed entrypoint directory escapes version root`);
  }
  return path.join(entryParentReal, path.basename(entryPath));
}

async function atomicSwapDirectory(stagingDir: string, finalDir: string): Promise<void> {
  const parentDir = path.dirname(finalDir);
  const backupDir = path.join(parentDir, `.old.${randomUUID()}`);
  let hadExisting = false;
  try {
    await lstat(finalDir);
    hadExisting = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (hadExisting) {
    await renameWithWindowsRetry(finalDir, backupDir);
  }
  try {
    await renameWithWindowsRetry(stagingDir, finalDir);
  } catch (error) {
    if (hadExisting) {
      await renameWithWindowsRetry(backupDir, finalDir).catch(() => undefined);
    }
    throw error;
  }
  if (hadExisting) {
    await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    await renameWithWindowsRetry(temporary, filePath);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function normalizeUvxToolInstallSpec(packageSpec: string): string {
  const validated = acpRegistryUvxPackageSpecSchema.parse(packageSpec);
  const atIndex = validated.indexOf("@");
  if (atIndex === -1) return validated;
  const namePart = validated.slice(0, atIndex);
  const versionPart = validated.slice(atIndex + 1);
  if (versionPart.toLowerCase() === "latest") return namePart;
  return `${namePart}==${versionPart}`;
}

export class AcpRegistryInstaller {
  readonly dataDir: string;
  readonly agentsRootDir: string;
  readonly agentsStore: CustomAcpAgentsStore;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly commandRunner: AcpRegistryCommandRunner;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly libc: AcpRegistryLibc | undefined;
  private readonly now: () => Date;
  private readonly downloadTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly archiveLimits: AcpRegistryArchiveLimits | undefined;
  private readonly npmCommand: string;
  private readonly uvCommand: string;

  constructor(options: AcpRegistryInstallerOptions = {}) {
    this.environment = options.environment ?? process.env;
    this.dataDir = resolveAcpRegistryDataDir(this.environment, options.dataDir);
    this.agentsRootDir = path.join(this.dataDir, "acp-agents");
    this.agentsStore =
      options.agentsStore ??
      new CustomAcpAgentsStore({ ...this.environment, CODEXHOST_DATA_DIR: this.dataDir });
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.platform = options.platform ?? process.platform;
    this.commandRunner =
      options.commandRunner ?? ((invocation) => defaultCommandRunner(invocation, this.platform));
    this.arch = options.arch ?? process.arch;
    this.libc = options.libc;
    this.now = options.now ?? (() => new Date());
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_BINARY_DOWNLOAD_TIMEOUT_MS;
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.archiveLimits = options.archiveLimits;
    this.npmCommand = options.npmCommand ?? (this.platform === "win32" ? "npm.cmd" : "npm");
    this.uvCommand = options.uvCommand ?? (this.platform === "win32" ? "uv.exe" : "uv");
  }

  private async withRegistryLock<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const release = await lockfile.lock(this.dataDir, {
      lockfilePath: path.join(this.dataDir, ".acp-registry.lock"),
      realpath: false,
      retries: { retries: 24, minTimeout: 25, maxTimeout: 250 },
    });
    try {
      return await operation();
    } finally {
      await release();
    }
  }

  private agentDirectory(agentId: string): string {
    const validId = acpRegistryAgentIdSchema.parse(agentId);
    const dir = path.resolve(this.agentsRootDir, validId);
    if (!isPathInside(dir, this.agentsRootDir) || dir === this.agentsRootDir) {
      throw new AcpRegistryInstallError(`Unsafe agent install directory for "${agentId}"`);
    }
    return dir;
  }

  async readInstalled(agentId: string): Promise<AcpRegistryInstalledRecord | undefined> {
    const recordFile = path.join(this.agentDirectory(agentId), "installed.json");
    let text: string;
    try {
      text = await readFile(recordFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new AcpRegistryInstallError(`Could not read installation record for "${agentId}"`, {
        cause: error,
      });
    }
    try {
      return acpRegistryInstalledRecordSchema.parse(JSON.parse(text));
    } catch (error) {
      throw new AcpRegistryInstallError(`Invalid installation record for "${agentId}"`, {
        cause: error,
      });
    }
  }

  async listInstalled(): Promise<AcpRegistryInstalledRecord[]> {
    let entries: string[];
    try {
      entries = await readdir(this.agentsRootDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const records: AcpRegistryInstalledRecord[] = [];
    for (const entry of entries) {
      if (!acpRegistryAgentIdSchema.safeParse(entry).success) continue;
      try {
        const record = await this.readInstalled(entry);
        if (record) records.push(record);
      } catch {
        // Isolate malformed per-agent installed.json records so healthy installations stay visible.
      }
    }
    return records;
  }

  async install(
    agentInput: AcpRegistryAgent,
    confirmationInput: AcpRegistryInstallConfirmation,
    options: AcpRegistryInstallOptions = {},
  ): Promise<AcpRegistryInstallResult> {
    const agent = acpRegistryAgentSchema.parse(agentInput);
    const confirmation = acpRegistryInstallConfirmationSchema.parse(confirmationInput);
    if (options.sourceUrl !== undefined) {
      const expectedSource = acpRegistryHttpsUrlSchema.parse(options.sourceUrl);
      if (expectedSource !== confirmation.sourceUrl) {
        throw new AcpRegistryConfirmationMismatchError(
          "Install confirmation sourceUrl does not match requested registry source",
        );
      }
    }

    const resolution = resolvePlatformTarget(agent, {
      platform: this.platform,
      arch: this.arch,
      libc: this.libc,
      sourceUrl: confirmation.sourceUrl,
    });
    if (!resolution.supported) {
      throw new AcpRegistryInstallError(
        `Agent "${agent.id}" has no supported distribution for ${this.platform}/${this.arch}`,
      );
    }
    assertConfirmationMatches(resolution.confirmation, confirmation);
    if (!resolution.canAutoInstall) {
      if (resolution.blockedReason === "unsupportedArchive") {
        throw new AcpRegistryInstallError(
          `Refusing to install binary agent "${agent.id}" with an unsupported archive format`,
        );
      }
      if (resolution.blockedReason === "missingSha256") {
        throw new AcpRegistryInstallError(
          `Refusing to install binary agent "${agent.id}" without a SHA-256 digest`,
        );
      }
      throw new AcpRegistryInstallError(
        `Refusing to install agent "${agent.id}" due to forbidden environment variables: ${
          resolution.forbiddenEnvKeys?.join(", ") ?? "unknown"
        }`,
      );
    }

    return this.withRegistryLock(() =>
      this.installLocked(agent, resolution, confirmation, options),
    );
  }

  private async installLocked(
    agent: AcpRegistryAgent,
    plan: AcpRegistryResolvedPlan,
    confirmation: AcpRegistryInstallConfirmation,
    options: AcpRegistryInstallOptions,
  ): Promise<AcpRegistryInstallResult> {
    const harnessId = registryHarnessIdFor(agent.id);
    const agentDir = this.agentDirectory(agent.id);
    const existingStoreBefore = await this.agentsStore.read();
    const existingAgentEntry = existingStoreBefore.agents.find((entry) => entry.id === harnessId);
    const existingRecord = await this.readInstalled(agent.id).catch(() => undefined);
    if (
      existingAgentEntry &&
      (!existingRecord ||
        existingRecord.harnessId !== harnessId ||
        (existingAgentEntry.command !== existingRecord.command &&
          !isPathInside(path.resolve(existingAgentEntry.command), agentDir)))
    ) {
      throw new AcpRegistryInstallError(
        `Harness ID "${harnessId}" is already configured as a custom ACP agent; remove or rename it before installing "${agent.id}" from the Registry`,
      );
    }

    const versionsDir = path.join(agentDir, "versions");
    const finalVersionDir = path.resolve(versionsDir, agent.version);
    if (!isPathInside(finalVersionDir, versionsDir) || finalVersionDir === versionsDir) {
      throw new AcpRegistryInstallError(`Unsafe version directory for "${agent.version}"`);
    }

    await mkdir(versionsDir, { recursive: true, mode: 0o700 });

    let finalCommand: string;
    let backupDirForUvx: string | undefined;
    if (plan.kind === "uvx") {
      // Install uv tools directly into the final version directory so venv shebangs, shell wrappers,
      // symlinks, and Windows .exe trampolines never embed a temporary staging path.
      let hadExisting = false;
      try {
        await lstat(finalVersionDir);
        hadExisting = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (hadExisting) {
        backupDirForUvx = path.join(versionsDir, `.old.${randomUUID()}`);
        await renameWithWindowsRetry(finalVersionDir, backupDirForUvx);
      }
      await mkdir(finalVersionDir, { recursive: true, mode: 0o700 });
      try {
        const relativeCommand = await this.stageUvx(plan, finalVersionDir, options);
        finalCommand = await verifyEntryInsideRoot(
          finalVersionDir,
          path.join(finalVersionDir, relativeCommand),
        );
      } catch (error) {
        await rm(finalVersionDir, { recursive: true, force: true }).catch(() => undefined);
        if (backupDirForUvx) {
          await renameWithWindowsRetry(backupDirForUvx, finalVersionDir).catch(() => undefined);
        }
        throw error;
      }
    } else {
      const stagingDir = path.join(versionsDir, `.tmp.${randomUUID()}`);
      await mkdir(stagingDir, { recursive: true, mode: 0o700 });

      let stagingCommitted = false;
      try {
        const stagedRelativeCommand =
          plan.kind === "binary"
            ? await this.stageBinary(plan, stagingDir, options)
            : await this.stageNpx(plan, stagingDir, options);

        await atomicSwapDirectory(stagingDir, finalVersionDir);
        stagingCommitted = true;

        if (plan.kind === "binary") {
          finalCommand = await resolveExtractedCommand(finalVersionDir, plan.command);
        } else {
          finalCommand = await verifyEntryInsideRoot(
            finalVersionDir,
            path.join(finalVersionDir, stagedRelativeCommand),
          );
        }
      } finally {
        if (!stagingCommitted) {
          await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    }

    try {
      const agentConfig = customAcpAgentConfigSchema.parse({
        id: harnessId,
        name: agent.name,
        command: finalCommand,
        args: [...plan.args],
        ...(plan.env && Object.keys(plan.env).length > 0 ? { env: { ...plan.env } } : {}),
        enabled: true,
      });

      const record = acpRegistryInstalledRecordSchema.parse({
        schemaVersion: 1,
        sourceUrl: confirmation.sourceUrl,
        agentId: agent.id,
        harnessId,
        name: agent.name,
        version: agent.version,
        distributionKind: plan.kind,
        ...(plan.platform ? { platform: plan.platform } : {}),
        targetSpec: plan.targetSpec,
        installPath: finalVersionDir,
        command: finalCommand,
        ...(plan.sha256 ? { sha256: plan.sha256 } : {}),
        installedAt: this.now().toISOString(),
      });

      const currentStore = await this.agentsStore.read();
      const updatedAgents = [
        ...currentStore.agents.filter((entry) => entry.id !== harnessId),
        agentConfig,
      ];
      await this.agentsStore.write({ version: 1, agents: updatedAgents });
      await writeJsonAtomic(path.join(agentDir, "installed.json"), record);
      if (backupDirForUvx) {
        await rm(backupDirForUvx, { recursive: true, force: true }).catch(() => undefined);
      }

      return { record, agentConfig };
    } catch (error) {
      if (backupDirForUvx) {
        await rm(finalVersionDir, { recursive: true, force: true }).catch(() => undefined);
        await renameWithWindowsRetry(backupDirForUvx, finalVersionDir).catch(() => undefined);
      }
      throw error;
    }
  }

  private async stageBinary(
    plan: AcpRegistryResolvedPlan,
    stagingDir: string,
    options: AcpRegistryInstallOptions,
  ): Promise<string> {
    if (!plan.sha256) {
      throw new AcpRegistryInstallError("Binary distribution requires a SHA-256 digest");
    }
    const limits = options.archiveLimits ?? this.archiveLimits;
    const download = await downloadAcpRegistryBytes(plan.targetSpec, {
      maxBytes: limits?.maxArchiveBytes ?? ACP_REGISTRY_BINARY_MAX_BYTES,
      fetchImpl: this.fetchImpl,
      signal: options.signal,
      timeoutMs: options.downloadTimeoutMs ?? this.downloadTimeoutMs,
      headers: { "user-agent": "codexhost-acp-registry" },
    });
    if (download.notModified) {
      throw new AcpRegistryInstallError("Unexpected HTTP 304 when downloading binary archive");
    }
    assertSha256(download.bytes, plan.sha256);
    await extractSafeArchive(download.bytes, plan.targetSpec, stagingDir, limits);
    const resolved = await resolveExtractedCommand(stagingDir, plan.command);
    return path.relative(await realpath(stagingDir), resolved);
  }

  private async stageNpx(
    plan: AcpRegistryResolvedPlan,
    stagingDir: string,
    options: AcpRegistryInstallOptions,
  ): Promise<string> {
    const packageSpec = acpRegistryNpxPackageSpecSchema.parse(plan.targetSpec);
    const npmDir = path.join(stagingDir, "npm");
    await mkdir(npmDir, { recursive: true, mode: 0o700 });

    const result = await this.commandRunner({
      command: this.npmCommand,
      args: [
        "install",
        "--prefix",
        npmDir,
        "--no-audit",
        "--no-fund",
        "--ignore-scripts",
        "--",
        packageSpec,
      ],
      cwd: npmDir,
      env: buildSanitizedToolEnv(this.environment),
      signal: options.signal,
      timeoutMs: options.commandTimeoutMs ?? this.commandTimeoutMs,
    });
    if (result.exitCode !== 0) {
      throw new AcpRegistryInstallError(
        `npm install failed for "${packageSpec}" (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
      );
    }

    const binDir = path.join(npmDir, "node_modules", ".bin");
    let entries: string[];
    try {
      entries = await readdir(binDir);
    } catch (error) {
      throw new AcpRegistryInstallError(
        `No executables found in node_modules/.bin after installing "${packageSpec}"`,
        { cause: error },
      );
    }

    const declaredBins = await readNpmDeclaredBinNames(npmDir, packageSpec);
    const preferredNames = [...declaredBins, plan.command];
    const selected = pickBinEntryName(entries, preferredNames, this.platform);
    if (!selected) {
      throw new AcpRegistryInstallError(
        `Could not locate executable "${plan.command}" in node_modules/.bin for "${packageSpec}"`,
      );
    }
    const verifiedPath = await verifyEntryInsideRoot(stagingDir, path.join(binDir, selected));
    return path.relative(await realpath(stagingDir), verifiedPath);
  }

  private async stageUvx(
    plan: AcpRegistryResolvedPlan,
    installDir: string,
    options: AcpRegistryInstallOptions,
  ): Promise<string> {
    const packageSpec = normalizeUvxToolInstallSpec(plan.targetSpec);
    const uvToolDir = path.join(installDir, "uv-tools");
    const uvBinDir = path.join(installDir, "uv-bin");
    await mkdir(uvToolDir, { recursive: true, mode: 0o700 });
    await mkdir(uvBinDir, { recursive: true, mode: 0o700 });

    const result = await this.commandRunner({
      command: this.uvCommand,
      args: ["tool", "install", "--", packageSpec],
      cwd: installDir,
      env: buildSanitizedToolEnv(this.environment, {
        UV_TOOL_DIR: uvToolDir,
        UV_TOOL_BIN_DIR: uvBinDir,
      }),
      signal: options.signal,
      timeoutMs: options.commandTimeoutMs ?? this.commandTimeoutMs,
    });
    if (result.exitCode !== 0) {
      throw new AcpRegistryInstallError(
        `uv tool install failed for "${packageSpec}" (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
      );
    }

    let entries: string[];
    try {
      entries = await readdir(uvBinDir);
    } catch (error) {
      throw new AcpRegistryInstallError(
        `No executables found in UV_TOOL_BIN_DIR after installing "${packageSpec}"`,
        { cause: error },
      );
    }

    const selected = pickBinEntryName(entries, [plan.command], this.platform);
    if (!selected) {
      throw new AcpRegistryInstallError(
        `Could not locate executable "${plan.command}" in UV_TOOL_BIN_DIR for "${packageSpec}"`,
      );
    }
    const verifiedPath = await verifyEntryInsideRoot(installDir, path.join(uvBinDir, selected));
    return path.relative(await realpath(installDir), verifiedPath);
  }

  async uninstall(agentId: string): Promise<AcpRegistryUninstallResult> {
    const validId = acpRegistryAgentIdSchema.parse(agentId);
    const harnessId = registryHarnessIdFor(validId);

    return this.withRegistryLock(async () => {
      const agentDir = this.agentDirectory(validId);
      const installedRecord = await this.readInstalled(validId).catch(() => undefined);
      const current = await this.agentsStore.read();
      const existingEntry = current.agents.find((entry) => entry.id === harnessId);
      const agentDirReal = await realpath(agentDir).catch(() => agentDir);
      const ownsConfigEntry =
        existingEntry !== undefined &&
        installedRecord !== undefined &&
        installedRecord.harnessId === harnessId &&
        (existingEntry.command === installedRecord.command ||
          isPathInside(path.resolve(existingEntry.command), agentDir) ||
          isPathInside(path.resolve(existingEntry.command), agentDirReal));

      let removedConfig = false;
      if (ownsConfigEntry) {
        const remaining = current.agents.filter((entry) => entry.id !== harnessId);
        await this.agentsStore.write({ version: 1, agents: remaining });
        removedConfig = true;
      }

      let removedFiles = false;
      try {
        await lstat(agentDir);
        await rm(agentDir, { recursive: true, force: true });
        removedFiles = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }

      return { harnessId, removedConfig, removedFiles };
    });
  }
}
