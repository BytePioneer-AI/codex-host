import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { AuthSlotStore } from "@codexhost/harness-adapter";

export const CLAUDE_KEYCHAIN_SERVICE_PREFIX = "Claude Code-credentials";
export const CLAUDE_DEFAULT_KEYCHAIN_ACCOUNT = "claude-code-user";
export const CLAUDE_SLOT_KEYCHAIN_PREFIX = "codexhost.slot.claude-code.";

export const OAUTH_REFRESH_LOCK_STALE_MS = 60_000;
export const CONFIG_DIR_LOCK_STALE_MS = 60_000;
export const PROFILE_LOCK_STALE_MS = 10_000;
const LOCK_RETRY_DELAY_MS = 40;
const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
const KEYCHAIN_COMMAND_TIMEOUT_MS = 30_000;

export interface ClaudeCommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type ClaudeSecurityRunner = (
  args: readonly string[],
  options?: { stdin?: string; timeoutMs?: number },
) => Promise<ClaudeCommandOutput>;

export interface ClaudeStorageFs {
  mkdir: typeof mkdir;
  stat: typeof stat;
  lstat: typeof lstat;
  rm: typeof rm;
  readFile: typeof readFile;
  realpath: typeof realpath;
  open: typeof open;
  rename: typeof rename;
  chmod: typeof chmod;
}

export interface ClaudeAuthStorageDependencies {
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  username?: string;
  security?: ClaudeSecurityRunner;
  fs?: Partial<ClaudeStorageFs>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  lockTimeoutMs?: number;
  onLockAcquired?: (lockPath: string) => void;
  onLockReleased?: (lockPath: string) => void;
}

export interface ClaudeOAuthAccountProfile {
  accountUuid?: string;
  emailAddress?: string;
  email?: string;
  organizationUuid?: string;
  organizationName?: string;
  displayName?: string;
  [key: string]: unknown;
}

export interface ClaudeOAuthCredentials {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  scopes?: string[];
  subscriptionType?: string;
  rateLimitTier?: string;
  [key: string]: unknown;
}

export type ClaudeSlotPayload =
  | {
      kind: "oauth";
      claudeAiOauth: ClaudeOAuthCredentials;
      oauthAccount?: ClaudeOAuthAccountProfile;
    }
  | {
      kind: "secret-form";
      authMode: "api-key" | "auth-token" | "oauth-token";
      env: Partial<
        Record<
          | "ANTHROPIC_API_KEY"
          | "ANTHROPIC_AUTH_TOKEN"
          | "ANTHROPIC_BASE_URL"
          | "CLAUDE_CODE_OAUTH_TOKEN",
          string
        >
      >;
    };

export interface ClaudeLiveOAuthState {
  claudeAiOauth: ClaudeOAuthCredentials | null;
  oauthAccount: ClaudeOAuthAccountProfile | null;
  storageBackend: "keychain" | "file" | "none";
}

export class ClaudeKeychainError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number) {
    super(message);
    this.name = "ClaudeKeychainError";
    this.exitCode = exitCode;
  }
}

export class ClaudeCredentialCorruptedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeCredentialCorruptedError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultFs(overrides?: Partial<ClaudeStorageFs>): ClaudeStorageFs {
  return {
    mkdir,
    stat,
    lstat,
    rm,
    readFile,
    realpath,
    open,
    rename,
    chmod,
    ...overrides,
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export function resolveClaudeHomeDirectory(
  environment: NodeJS.ProcessEnv,
  override?: string,
): string {
  if (override) return override;
  return environment.HOME || environment.USERPROFILE || os.homedir();
}

/**
 * Resolves Claude Code's config directory using NFC normalization so macOS Keychain
 * service hashes match Claude Code's own derivation.
 */
export function resolveClaudeConfigDir(
  environment: NodeJS.ProcessEnv,
  homeDirectory?: string,
): { configDir: string; isCustomConfigDir: boolean } {
  const configured = environment.CLAUDE_CONFIG_DIR?.trim();
  if (configured) {
    return { configDir: configured.normalize("NFC"), isCustomConfigDir: true };
  }
  const home = resolveClaudeHomeDirectory(environment, homeDirectory);
  return { configDir: path.join(home, ".claude").normalize("NFC"), isCustomConfigDir: false };
}

export function resolveClaudeProfilePath(
  environment: NodeJS.ProcessEnv,
  homeDirectory?: string,
): string {
  const { configDir, isCustomConfigDir } = resolveClaudeConfigDir(environment, homeDirectory);
  if (isCustomConfigDir) {
    return path.join(configDir, ".claude.json");
  }
  const home = resolveClaudeHomeDirectory(environment, homeDirectory);
  return path.join(home, ".claude.json");
}

export function resolveClaudeCredentialsFilePath(
  environment: NodeJS.ProcessEnv,
  homeDirectory?: string,
): string {
  const { configDir } = resolveClaudeConfigDir(environment, homeDirectory);
  return path.join(configDir, ".credentials.json");
}

export function resolveClaudeKeychainService(
  environment: NodeJS.ProcessEnv,
  homeDirectory?: string,
): string {
  const { configDir, isCustomConfigDir } = resolveClaudeConfigDir(environment, homeDirectory);
  if (!isCustomConfigDir) {
    return CLAUDE_KEYCHAIN_SERVICE_PREFIX;
  }
  const digest = createHash("sha256").update(configDir, "utf8").digest("hex").slice(0, 8);
  return `${CLAUDE_KEYCHAIN_SERVICE_PREFIX}-${digest}`;
}

function sanitizeKeychainAccount(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  if (/[\0\r\n"'\\]/u.test(trimmed) || /\s/u.test(trimmed)) return undefined;
  return trimmed;
}

export function resolveClaudeKeychainAccount(
  environment: NodeJS.ProcessEnv,
  usernameOverride?: string,
): string {
  if (usernameOverride !== undefined) {
    return sanitizeKeychainAccount(usernameOverride) ?? CLAUDE_DEFAULT_KEYCHAIN_ACCOUNT;
  }
  if (environment.USER !== undefined) {
    return sanitizeKeychainAccount(environment.USER) ?? CLAUDE_DEFAULT_KEYCHAIN_ACCOUNT;
  }
  try {
    const fromOs = sanitizeKeychainAccount(os.userInfo().username);
    if (fromOs) return fromOs;
  } catch {
    // Ignore environments without passwd entries.
  }
  return CLAUDE_DEFAULT_KEYCHAIN_ACCOUNT;
}

export function slotKeychainServiceName(slotId: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(slotId)) {
    throw new Error(`Invalid Claude auth slot ID: '${slotId}'`);
  }
  return `${CLAUDE_SLOT_KEYCHAIN_PREFIX}${slotId}`;
}

/**
 * Encodes a JSON payload as a strict single-line UTF-8 string and its lowercase hex representation
 * for macOS `security -i` `add-generic-password -X`.
 */
export function encodeSingleLineJsonHex(value: unknown): { json: string; hex: string } {
  const json = JSON.stringify(value);
  if (json === undefined || json.includes("\n") || json.includes("\r")) {
    throw new Error("Keychain JSON payload must serialize to a single line");
  }
  return { json, hex: Buffer.from(json, "utf8").toString("hex") };
}

/**
 * Decodes raw Keychain output, supporting both plain UTF-8 JSON and macOS `security`
 * hex-encoded outputs (when output does not start with `{` and is even-length hex).
 */
export function decodeKeychainJsonPayload(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ClaudeCredentialCorruptedError("Claude Keychain credential payload is empty");
  }
  let text = trimmed;
  if (!trimmed.startsWith("{")) {
    const hexCandidate =
      trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed.slice(2) : trimmed;
    if (
      hexCandidate.length > 0 &&
      hexCandidate.length % 2 === 0 &&
      /^[0-9a-fA-F]+$/u.test(hexCandidate)
    ) {
      text = Buffer.from(hexCandidate, "hex").toString("utf8").trim();
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ClaudeCredentialCorruptedError(
      "Claude Keychain credential payload is not valid JSON",
    );
  }
  if (!isRecord(parsed)) {
    throw new ClaudeCredentialCorruptedError(
      "Claude Keychain credential payload must be a JSON object",
    );
  }
  return parsed;
}

function assertSafeSecurityToken(label: string, value: string): string {
  if (!value || /[\0\r\n"\\]/u.test(value)) {
    throw new Error(`Unsafe macOS security ${label} value`);
  }
  return value;
}

export function buildSecurityInteractiveUpsertCommand(
  account: string,
  service: string,
  hexPayload: string,
): string {
  const safeAccount = assertSafeSecurityToken("account", account);
  const safeService = assertSafeSecurityToken("service", service);
  if (!/^[0-9a-fA-F]+$/u.test(hexPayload) || hexPayload.length % 2 !== 0) {
    throw new Error("Keychain hex payload must be even-length hexadecimal");
  }
  return `add-generic-password -U -a "${safeAccount}" -s "${safeService}" -X "${hexPayload}"\n`;
}

export const defaultClaudeSecurityRunner: ClaudeSecurityRunner = (args, options = {}) => {
  const timeoutMs = options.timeoutMs ?? KEYCHAIN_COMMAND_TIMEOUT_MS;
  if (options.stdin !== undefined) {
    return new Promise<ClaudeCommandOutput>((resolve, reject) => {
      const child = spawn("/usr/bin/security", [...args], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGKILL");
        reject(new Error("macOS security command timed out"));
      }, timeoutMs);
      timer.unref?.();
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: code ?? 1, stdout, stderr });
      });
      child.stdin.end(options.stdin, "utf8");
    });
  }
  return new Promise<ClaudeCommandOutput>((resolve, reject) => {
    execFile(
      "/usr/bin/security",
      [...args],
      { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout, stderr });
          return;
        }
        const err = error as NodeJS.ErrnoException & { code?: number | string };
        if (typeof err.code === "number") {
          resolve({ exitCode: err.code, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        reject(error);
      },
    );
  });
};

function hasSecurityInteractiveError(output: ClaudeCommandOutput): boolean {
  if (output.exitCode !== 0) return true;
  const stderr = output.stderr.trim();
  if (!stderr) return false;
  return /security:|SecKeychain|errSec|error|failed|denied|canceled|cancelled/iu.test(stderr);
}

async function atomicWriteFile0600(
  fsImpl: ClaudeStorageFs,
  platform: NodeJS.Platform,
  filePath: string,
  content: string,
): Promise<void> {
  await fsImpl.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await fsImpl.open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fsImpl.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await fsImpl.rename(tempPath, filePath);
    if (platform !== "win32") {
      await fsImpl.chmod(filePath, 0o600);
    }
  } catch (error) {
    await fsImpl.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function resolveRealLockTarget(fsImpl: ClaudeStorageFs, targetPath: string): Promise<string> {
  try {
    return await fsImpl.realpath(targetPath);
  } catch {
    const parent = path.dirname(targetPath);
    try {
      const realParent = await fsImpl.realpath(parent);
      return path.join(realParent, path.basename(targetPath));
    } catch {
      return path.resolve(targetPath);
    }
  }
}

async function acquireMkdirLock(
  fsImpl: ClaudeStorageFs,
  lockPath: string,
  staleMs: number,
  options: {
    now: () => number;
    sleep: (ms: number) => Promise<void>;
    timeoutMs: number;
    onAcquired?: (lockPath: string) => void;
  },
): Promise<void> {
  await fsImpl.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = options.now() + options.timeoutMs;
  for (;;) {
    try {
      await fsImpl.mkdir(lockPath, { mode: 0o700 });
      options.onAcquired?.(lockPath);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      try {
        const stats = await fsImpl.stat(lockPath);
        if (options.now() - stats.mtimeMs >= staleMs) {
          await fsImpl.rm(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
      }
      if (options.now() >= deadline) {
        throw new Error(`Timed out waiting for Claude auth lock: ${path.basename(lockPath)}`);
      }
      await options.sleep(LOCK_RETRY_DELAY_MS);
    }
  }
}

export class ClaudeAuthStorage {
  readonly #environment: NodeJS.ProcessEnv;
  readonly #platform: NodeJS.Platform;
  readonly #homeDirectory: string;
  readonly #usernameOverride: string | undefined;
  readonly #security: ClaudeSecurityRunner;
  readonly #fs: ClaudeStorageFs;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #lockTimeoutMs: number;
  readonly #onLockAcquired: ((lockPath: string) => void) | undefined;
  readonly #onLockReleased: ((lockPath: string) => void) | undefined;

  constructor(environment: NodeJS.ProcessEnv, dependencies: ClaudeAuthStorageDependencies = {}) {
    this.#environment = environment;
    this.#platform = dependencies.platform ?? process.platform;
    this.#homeDirectory = resolveClaudeHomeDirectory(environment, dependencies.homeDirectory);
    this.#usernameOverride = dependencies.username;
    this.#security = dependencies.security ?? defaultClaudeSecurityRunner;
    this.#fs = defaultFs(dependencies.fs);
    this.#now = dependencies.now ?? Date.now;
    this.#sleep = dependencies.sleep ?? defaultSleep;
    this.#lockTimeoutMs = dependencies.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.#onLockAcquired = dependencies.onLockAcquired;
    this.#onLockReleased = dependencies.onLockReleased;
  }

  get platform(): NodeJS.Platform {
    return this.#platform;
  }

  get configDir(): string {
    return resolveClaudeConfigDir(this.#environment, this.#homeDirectory).configDir;
  }

  get profilePath(): string {
    return resolveClaudeProfilePath(this.#environment, this.#homeDirectory);
  }

  get credentialsFilePath(): string {
    return resolveClaudeCredentialsFilePath(this.#environment, this.#homeDirectory);
  }

  get keychainService(): string {
    return resolveClaudeKeychainService(this.#environment, this.#homeDirectory);
  }

  get keychainAccount(): string {
    return resolveClaudeKeychainAccount(this.#environment, this.#usernameOverride);
  }

  forEnvironment(environment: NodeJS.ProcessEnv): ClaudeAuthStorage {
    return new ClaudeAuthStorage(environment, {
      platform: this.#platform,
      homeDirectory: this.#homeDirectory,
      ...(this.#usernameOverride ? { username: this.#usernameOverride } : {}),
      security: this.#security,
      fs: this.#fs,
      now: this.#now,
      sleep: this.#sleep,
      lockTimeoutMs: this.#lockTimeoutMs,
      ...(this.#onLockAcquired ? { onLockAcquired: this.#onLockAcquired } : {}),
      ...(this.#onLockReleased ? { onLockReleased: this.#onLockReleased } : {}),
    });
  }

  /**
   * Acquires Claude Code's lock hierarchy in strict canonical order and releases in reverse:
   * 1. `<configDir>/.oauth_refresh.lock` (stale 60s)
   * 2. `<realpath(configDir)>.lock` (stale 60s)
   * 3. `<realpath(profilePath)>.lock` (stale 10s, only when mutating `.claude.json`)
   */
  async withClaudeLocks<T>(
    options: { includeProfileLock: boolean },
    operation: () => Promise<T>,
  ): Promise<T> {
    const configDir = this.configDir;
    await this.#fs.mkdir(configDir, { recursive: true, mode: 0o700 });
    const oauthRefreshLock = path.join(configDir, ".oauth_refresh.lock");
    const configDirLock = `${await resolveRealLockTarget(this.#fs, configDir)}.lock`;
    const lockSpecs: Array<{ lockPath: string; staleMs: number }> = [
      { lockPath: oauthRefreshLock, staleMs: OAUTH_REFRESH_LOCK_STALE_MS },
      { lockPath: configDirLock, staleMs: CONFIG_DIR_LOCK_STALE_MS },
    ];
    if (options.includeProfileLock) {
      const profileLock = `${await resolveRealLockTarget(this.#fs, this.profilePath)}.lock`;
      lockSpecs.push({ lockPath: profileLock, staleMs: PROFILE_LOCK_STALE_MS });
    }

    const acquired: string[] = [];
    try {
      for (const spec of lockSpecs) {
        await acquireMkdirLock(this.#fs, spec.lockPath, spec.staleMs, {
          now: this.#now,
          sleep: this.#sleep,
          timeoutMs: this.#lockTimeoutMs,
          ...(this.#onLockAcquired ? { onAcquired: this.#onLockAcquired } : {}),
        });
        acquired.push(spec.lockPath);
      }
      return await operation();
    } finally {
      for (let index = acquired.length - 1; index >= 0; index -= 1) {
        const lockPath = acquired[index]!;
        await this.#fs.rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
        this.#onLockReleased?.(lockPath);
      }
    }
  }

  async #readMacKeychainItem(
    service: string,
  ): Promise<{ found: true; data: Record<string, unknown> } | { found: false }> {
    const output = await this.#security([
      "find-generic-password",
      "-a",
      this.keychainAccount,
      "-s",
      service,
      "-w",
    ]);
    if (output.exitCode === 44) {
      return { found: false };
    }
    if (output.exitCode !== 0) {
      const detail = output.stderr.trim() || `exit code ${output.exitCode}`;
      throw new ClaudeKeychainError(
        `macOS Keychain could not be read (code ${output.exitCode}): ${detail}. Unlock your Keychain and retry.`,
        output.exitCode,
      );
    }
    return { found: true, data: decodeKeychainJsonPayload(output.stdout) };
  }

  async #writeMacKeychainItem(service: string, payload: Record<string, unknown>): Promise<void> {
    const { hex } = encodeSingleLineJsonHex(payload);
    const command = buildSecurityInteractiveUpsertCommand(this.keychainAccount, service, hex);
    const output = await this.#security(["-i"], { stdin: command });
    if (hasSecurityInteractiveError(output)) {
      const detail = output.stderr.trim() || `exit code ${output.exitCode}`;
      throw new ClaudeKeychainError(
        `Failed to write macOS Keychain item '${service}': ${detail}`,
        output.exitCode || 1,
      );
    }
  }

  async deleteMacKeychainItem(service: string): Promise<void> {
    if (this.#platform !== "darwin") return;
    const output = await this.#security([
      "delete-generic-password",
      "-a",
      this.keychainAccount,
      "-s",
      service,
    ]);
    if (output.exitCode !== 0 && output.exitCode !== 44) {
      const detail = output.stderr.trim() || `exit code ${output.exitCode}`;
      throw new ClaudeKeychainError(
        `Failed to delete macOS Keychain item '${service}': ${detail}`,
        output.exitCode,
      );
    }
  }

  async #readCredentialsFile(): Promise<Record<string, unknown> | null> {
    try {
      const stats = await this.#fs.lstat(this.credentialsFilePath);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new ClaudeCredentialCorruptedError("Claude credentials file must be a regular file");
      }
      const raw = await this.#fs.readFile(this.credentialsFilePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) {
        throw new ClaudeCredentialCorruptedError("Claude credentials file must be a JSON object");
      }
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      if (error instanceof ClaudeCredentialCorruptedError) throw error;
      throw new ClaudeCredentialCorruptedError(
        `Claude credentials file could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async #readProfileFile(): Promise<Record<string, unknown> | null> {
    try {
      const stats = await this.#fs.lstat(this.profilePath);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new ClaudeCredentialCorruptedError("Claude profile file must be a regular file");
      }
      const raw = await this.#fs.readFile(this.profilePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) {
        throw new ClaudeCredentialCorruptedError("Claude profile file must be a JSON object");
      }
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      if (error instanceof ClaudeCredentialCorruptedError) throw error;
      throw new ClaudeCredentialCorruptedError(
        `Claude profile file could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async readLiveOAuthState(): Promise<ClaudeLiveOAuthState> {
    let credentialsObj: Record<string, unknown> | null = null;
    let storageBackend: ClaudeLiveOAuthState["storageBackend"] = "none";

    if (this.#platform === "darwin") {
      // Strictly fall back to `.credentials.json` ONLY on exitCode === 44 (errSecItemNotFound).
      // Any non-44 error (36/51/128/etc.) throws immediately and aborts.
      const keychainItem = await this.#readMacKeychainItem(this.keychainService);
      if (keychainItem.found) {
        credentialsObj = keychainItem.data;
        storageBackend = "keychain";
      } else {
        credentialsObj = await this.#readCredentialsFile();
        storageBackend = credentialsObj ? "file" : "none";
      }
    } else {
      credentialsObj = await this.#readCredentialsFile();
      storageBackend = credentialsObj ? "file" : "none";
    }

    const profileObj = await this.#readProfileFile();
    const rawOAuth = credentialsObj?.claudeAiOauth;
    if (rawOAuth !== undefined && !isRecord(rawOAuth)) {
      throw new ClaudeCredentialCorruptedError(
        "Claude credential 'claudeAiOauth' field is corrupted",
      );
    }
    const rawAccount = profileObj?.oauthAccount;
    if (rawAccount !== undefined && rawAccount !== null && !isRecord(rawAccount)) {
      throw new ClaudeCredentialCorruptedError("Claude profile 'oauthAccount' field is corrupted");
    }
    return {
      claudeAiOauth: isRecord(rawOAuth) ? (rawOAuth as ClaudeOAuthCredentials) : null,
      oauthAccount: isRecord(rawAccount) ? (rawAccount as ClaudeOAuthAccountProfile) : null,
      storageBackend,
    };
  }

  /**
   * Installs or removes live `claudeAiOauth` and `oauthAccount`, preserving `mcpOAuth`
   * and all other keys in credentials storage and `.claude.json`. Caller must hold Claude locks.
   */
  async writeLiveOAuthState(next: {
    claudeAiOauth: ClaudeOAuthCredentials | null;
    oauthAccount: ClaudeOAuthAccountProfile | null;
    updateProfile: boolean;
  }): Promise<void> {
    if (this.#platform === "darwin") {
      const existing = await this.#readMacKeychainItem(this.keychainService);
      if (existing.found) {
        const merged: Record<string, unknown> = { ...existing.data };
        if (next.claudeAiOauth) {
          merged.claudeAiOauth = next.claudeAiOauth;
          await this.#writeMacKeychainItem(this.keychainService, merged);
        } else {
          delete merged.claudeAiOauth;
          if (Object.keys(merged).length > 0) {
            await this.#writeMacKeychainItem(this.keychainService, merged);
          } else {
            await this.deleteMacKeychainItem(this.keychainService);
          }
        }
      } else {
        // Keychain returned 44: check `.credentials.json` fallback as well.
        const fileExisting = await this.#readCredentialsFile();
        if (next.claudeAiOauth) {
          if (fileExisting) {
            const mergedFile: Record<string, unknown> = {
              ...fileExisting,
              claudeAiOauth: next.claudeAiOauth,
            };
            await atomicWriteFile0600(
              this.#fs,
              this.#platform,
              this.credentialsFilePath,
              `${JSON.stringify(mergedFile, null, 2)}\n`,
            );
          } else {
            await this.#writeMacKeychainItem(this.keychainService, {
              claudeAiOauth: next.claudeAiOauth,
            });
          }
        } else if (fileExisting) {
          const mergedFile: Record<string, unknown> = { ...fileExisting };
          delete mergedFile.claudeAiOauth;
          if (Object.keys(mergedFile).length > 0) {
            await atomicWriteFile0600(
              this.#fs,
              this.#platform,
              this.credentialsFilePath,
              `${JSON.stringify(mergedFile, null, 2)}\n`,
            );
          } else {
            await this.#fs.rm(this.credentialsFilePath, { force: true });
          }
        }
      }
    } else {
      const fileExisting = await this.#readCredentialsFile();
      if (next.claudeAiOauth) {
        const mergedFile: Record<string, unknown> = {
          ...(fileExisting ?? {}),
          claudeAiOauth: next.claudeAiOauth,
        };
        await atomicWriteFile0600(
          this.#fs,
          this.#platform,
          this.credentialsFilePath,
          `${JSON.stringify(mergedFile, null, 2)}\n`,
        );
      } else if (fileExisting) {
        const mergedFile: Record<string, unknown> = { ...fileExisting };
        delete mergedFile.claudeAiOauth;
        if (Object.keys(mergedFile).length > 0) {
          await atomicWriteFile0600(
            this.#fs,
            this.#platform,
            this.credentialsFilePath,
            `${JSON.stringify(mergedFile, null, 2)}\n`,
          );
        } else {
          await this.#fs.rm(this.credentialsFilePath, { force: true });
        }
      }
    }

    if (next.updateProfile) {
      const profileExisting = await this.#readProfileFile();
      if (next.oauthAccount) {
        const mergedProfile: Record<string, unknown> = {
          ...(profileExisting ?? {}),
          oauthAccount: next.oauthAccount,
        };
        await atomicWriteFile0600(
          this.#fs,
          this.#platform,
          this.profilePath,
          `${JSON.stringify(mergedProfile, null, 2)}\n`,
        );
      } else if (profileExisting && "oauthAccount" in profileExisting) {
        const mergedProfile: Record<string, unknown> = { ...profileExisting };
        delete mergedProfile.oauthAccount;
        await atomicWriteFile0600(
          this.#fs,
          this.#platform,
          this.profilePath,
          `${JSON.stringify(mergedProfile, null, 2)}\n`,
        );
      }
    }
  }

  async saveSlotPayload(
    slotStore: AuthSlotStore,
    slotId: string,
    payload: ClaudeSlotPayload,
  ): Promise<void> {
    if (this.#platform === "darwin") {
      await this.#writeMacKeychainItem(
        slotKeychainServiceName(slotId),
        payload as unknown as Record<string, unknown>,
      );
      return;
    }
    await slotStore.writeSlotJson(slotId, payload);
  }

  async loadSlotPayload(slotStore: AuthSlotStore, slotId: string): Promise<ClaudeSlotPayload> {
    if (this.#platform === "darwin") {
      const item = await this.#readMacKeychainItem(slotKeychainServiceName(slotId));
      if (!item.found) {
        throw new Error(`Saved credentials for Claude slot '${slotId}' are missing from Keychain`);
      }
      return parseSlotPayload(item.data, slotId);
    }
    const raw = await slotStore.readSlotJson<unknown>(slotId);
    return parseSlotPayload(raw, slotId);
  }

  async deleteSlotPayload(slotStore: AuthSlotStore, slotId: string): Promise<void> {
    if (this.#platform === "darwin") {
      await this.deleteMacKeychainItem(slotKeychainServiceName(slotId)).catch(() => undefined);
    }
    await slotStore.deleteSlot(slotId);
  }
}

function parseSlotPayload(raw: unknown, slotId: string): ClaudeSlotPayload {
  if (!isRecord(raw)) {
    throw new Error(`Saved credentials for Claude slot '${slotId}' are corrupted`);
  }
  if (raw.kind === "oauth" && isRecord(raw.claudeAiOauth)) {
    return {
      kind: "oauth",
      claudeAiOauth: raw.claudeAiOauth as ClaudeOAuthCredentials,
      ...(isRecord(raw.oauthAccount)
        ? { oauthAccount: raw.oauthAccount as ClaudeOAuthAccountProfile }
        : {}),
    };
  }
  if (
    raw.kind === "secret-form" &&
    (raw.authMode === "api-key" ||
      raw.authMode === "auth-token" ||
      raw.authMode === "oauth-token") &&
    isRecord(raw.env)
  ) {
    const env: Extract<ClaudeSlotPayload, { kind: "secret-form" }>["env"] = {};
    for (const key of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ] as const) {
      if (typeof raw.env[key] === "string" && raw.env[key].length > 0) {
        env[key] = raw.env[key];
      }
    }
    return { kind: "secret-form", authMode: raw.authMode, env };
  }
  throw new Error(`Saved credentials for Claude slot '${slotId}' have an unsupported format`);
}
