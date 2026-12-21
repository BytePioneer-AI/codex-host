import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { AuthSlotStore } from "@codexhost/harness-adapter";

import { antigravityHome } from "./usage-statistics.js";
import { windowsKeyringScript } from "./windows-keyring.js";

export const ANTIGRAVITY_KEYRING_SERVICE = "gemini";
export const ANTIGRAVITY_KEYRING_ACCOUNT = "antigravity";
export const ANTIGRAVITY_UNIFIED_KEYRING_ACCOUNT = "antigravity-unified";
export const ANTIGRAVITY_SLOT_KEYCHAIN_PREFIX = "codexhost.slot.antigravity.";
export const GO_KEYRING_BASE64_PREFIX = "go-keyring-base64:";
export const GO_KEYRING_ENCODED_PREFIX = "go-keyring-encoded:";

export const ANTIGRAVITY_ENV_OVERRIDE_VARS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AGY_ADC_AUTH",
  "GOOGLE_GENAI_USE_VERTEXAI",
] as const;

export const EXTERNAL_WAL_ACTIVE_WINDOW_MS = 60_000;
const KEYRING_COMMAND_TIMEOUT_MS = 30_000;

export interface AntigravityCommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type AntigravityProcessRunner = (
  command: string,
  args: readonly string[],
  options?: { stdin?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<AntigravityCommandOutput>;

export interface AntigravityAuthStorageDependencies {
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  runCommand?: AntigravityProcessRunner;
  isWsl?: () => Promise<boolean>;
  now?: () => number;
}

export interface AntigravityOAuthTokenPayload {
  id_token_email?: string;
  id_token?: string;
  unified?: boolean;
  auth_method?: string;
  token?: {
    access_token?: string;
    refresh_token?: string;
    token_type?: string;
    expiry?: string;
    [key: string]: unknown;
  };
  refresh_token?: string;
  [key: string]: unknown;
}

export interface ActiveExternalWalWriter {
  readonly filePath: string;
  readonly size: number;
  readonly ageMs: number;
}

export class AntigravityKeyringError extends Error {
  readonly exitCode: number | undefined;

  constructor(message: string, exitCode?: number) {
    super(message);
    this.name = "AntigravityKeyringError";
    this.exitCode = exitCode;
  }
}

export class AntigravityCredentialCorruptedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AntigravityCredentialCorruptedError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Detects environment variables that override Antigravity's Keyring OAuth credentials.
 * Returns the list of active overriding variable names.
 */
export function detectAntigravityEnvOverrides(environment: NodeJS.ProcessEnv): string[] {
  const overrides: string[] = [];
  for (const name of ANTIGRAVITY_ENV_OVERRIDE_VARS) {
    const value = trimmedString(environment[name]);
    if (!value) continue;
    if (
      name === "GOOGLE_GENAI_USE_VERTEXAI" &&
      (value.toLowerCase() === "false" || value === "0")
    ) {
      continue;
    }
    overrides.push(name);
  }
  return overrides;
}

/** Decodes the `email` claim from a JWT `id_token` without throwing on malformed tokens. */
export function decodeJwtEmail(idToken: unknown): string | undefined {
  if (typeof idToken !== "string") return undefined;
  const parts = idToken.split(".");
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const base64 = parts[1].replace(/-/gu, "+").replace(/_/gu, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const jsonText = Buffer.from(padded, "base64").toString("utf8");
    const parsed: unknown = JSON.parse(jsonText);
    if (!isRecord(parsed)) return undefined;
    return trimmedString(parsed.email);
  } catch {
    return undefined;
  }
}

/** Extracts account email strictly via `payload.id_token_email || decodeJwtEmail(payload.id_token)`. */
export function extractAntigravityEmail(
  payload: AntigravityOAuthTokenPayload | null | undefined,
): string | undefined {
  if (!payload) return undefined;
  return trimmedString(payload.id_token_email) ?? decodeJwtEmail(payload.id_token);
}

export function extractAntigravityRefreshToken(
  payload: AntigravityOAuthTokenPayload | null | undefined,
): string | undefined {
  if (!payload) return undefined;
  if (isRecord(payload.token)) {
    const nested = trimmedString(payload.token.refresh_token);
    if (nested) return nested;
  }
  return trimmedString(payload.refresh_token);
}

export function encodeGoKeyringBase64(payload: AntigravityOAuthTokenPayload): string {
  const json = JSON.stringify(payload);
  if (json === undefined) {
    throw new Error("Antigravity credential payload cannot be serialized");
  }
  return `${GO_KEYRING_BASE64_PREFIX}${Buffer.from(json, "utf8").toString("base64")}`;
}

function tryParseJsonObject(text: string): AntigravityOAuthTokenPayload | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? (parsed as AntigravityOAuthTokenPayload) : null;
  } catch {
    return null;
  }
}

/**
 * Decodes Antigravity Keyring payloads across `go-keyring-base64:`, `go-keyring-encoded:`,
 * macOS `security` hex output, and raw JSON representations.
 */
export function decodeAntigravityKeyringPayload(raw: string): AntigravityOAuthTokenPayload {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new AntigravityCredentialCorruptedError("Antigravity Keyring payload is empty");
  }

  let candidate = trimmed;
  if (
    !candidate.startsWith("{") &&
    !candidate.startsWith(GO_KEYRING_BASE64_PREFIX) &&
    !candidate.startsWith(GO_KEYRING_ENCODED_PREFIX)
  ) {
    const hexCandidate =
      candidate.startsWith("0x") || candidate.startsWith("0X") ? candidate.slice(2) : candidate;
    if (
      hexCandidate.length > 0 &&
      hexCandidate.length % 2 === 0 &&
      /^[0-9a-fA-F]+$/u.test(hexCandidate)
    ) {
      candidate = Buffer.from(hexCandidate, "hex").toString("utf8").trim();
    }
  }

  if (candidate.startsWith(GO_KEYRING_BASE64_PREFIX)) {
    const encoded = candidate.slice(GO_KEYRING_BASE64_PREFIX.length).trim();
    const decoded = Buffer.from(encoded, "base64").toString("utf8").trim();
    const parsed = tryParseJsonObject(decoded);
    if (!parsed) {
      throw new AntigravityCredentialCorruptedError(
        "Antigravity Keyring go-keyring-base64 payload is not valid JSON",
      );
    }
    return parsed;
  }

  if (candidate.startsWith(GO_KEYRING_ENCODED_PREFIX)) {
    const encoded = candidate.slice(GO_KEYRING_ENCODED_PREFIX.length).trim();
    const fromBase64 = tryParseJsonObject(Buffer.from(encoded, "base64").toString("utf8").trim());
    if (fromBase64) return fromBase64;
    if (encoded.length % 2 === 0 && /^[0-9a-fA-F]+$/u.test(encoded)) {
      const fromHex = tryParseJsonObject(Buffer.from(encoded, "hex").toString("utf8").trim());
      if (fromHex) return fromHex;
    }
    throw new AntigravityCredentialCorruptedError(
      "Antigravity Keyring go-keyring-encoded payload is not valid JSON",
    );
  }

  const direct = tryParseJsonObject(candidate);
  if (!direct) {
    throw new AntigravityCredentialCorruptedError("Antigravity Keyring payload is not valid JSON");
  }
  return direct;
}

export function antigravitySlotKeychainService(slotId: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(slotId)) {
    throw new Error(`Invalid Antigravity auth slot ID: '${slotId}'`);
  }
  return `${ANTIGRAVITY_SLOT_KEYCHAIN_PREFIX}${slotId}`;
}

function assertSafeSingleQuotedToken(label: string, value: string): string {
  if (!value || /[\0\r\n'\\]/u.test(value)) {
    throw new Error(`Unsafe macOS security ${label} value`);
  }
  return value;
}

export function buildAntigravitySecurityUpsertCommand(
  service: string,
  account: string,
  encodedValue: string,
): string {
  const safeService = assertSafeSingleQuotedToken("service", service);
  const safeAccount = assertSafeSingleQuotedToken("account", account);
  const safeValue = assertSafeSingleQuotedToken("value", encodedValue);
  return `add-generic-password -U -s '${safeService}' -a '${safeAccount}' -w '${safeValue}'\n`;
}

export const defaultAntigravityProcessRunner: AntigravityProcessRunner = (
  command,
  args,
  options = {},
) => {
  const timeoutMs = options.timeoutMs ?? KEYRING_COMMAND_TIMEOUT_MS;
  if (options.stdin !== undefined) {
    return new Promise<AntigravityCommandOutput>((resolve, reject) => {
      const child = spawn(command, [...args], {
        env: options.env,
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
        reject(new Error(`Keyring command '${command}' timed out`));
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
  return new Promise<AntigravityCommandOutput>((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        env: options.env,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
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

function hasSecurityInteractiveError(output: AntigravityCommandOutput): boolean {
  if (output.exitCode !== 0) return true;
  const stderr = output.stderr.trim();
  if (!stderr) return false;
  return /security:|SecKeychain|errSec|error|failed|denied|canceled|cancelled/iu.test(stderr);
}

async function detectWsl(environment: NodeJS.ProcessEnv): Promise<boolean> {
  if (environment.WSL_DISTRO_NAME || environment.WSL_INTEROP) return true;
  try {
    const version = await readFile("/proc/version", "utf8");
    return /microsoft|wsl/iu.test(version);
  } catch {
    return false;
  }
}

async function atomicWriteFile0600(
  platform: NodeJS.Platform,
  filePath: string,
  content: string,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await rename(tempPath, filePath);
    if (platform !== "win32") {
      await chmod(filePath, 0o600);
    }
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Scans external Antigravity IDE conversation WAL files
 * (`~/.gemini/{antigravity,antigravity-insiders}/conversations/*.db-wal`) for active writers.
 * `~/.gemini/antigravity-cli/conversations` is intentionally excluded because CodexHost's own
 * `agy acp` processes, subagents, and recently-closed sessions share that directory and leave
 * non-empty WAL files on disk after exit. Zero-byte WAL files are ignored; only files with
 * `size > 0` modified within the last 60 seconds are reported.
 */
export async function detectActiveExternalAntigravityWriters(
  homeDirectory: string,
  nowMs: number = Date.now(),
  excludeSessionIds?: ReadonlySet<string>,
): Promise<ActiveExternalWalWriter[]> {
  const dirs = [
    path.join(homeDirectory, ".gemini", "antigravity", "conversations"),
    path.join(homeDirectory, ".gemini", "antigravity-insiders", "conversations"),
  ];
  const active: ActiveExternalWalWriter[] = [];
  for (const directory of dirs) {
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith(".db-wal")) continue;
      const sessionId = name.slice(0, -".db-wal".length);
      if (excludeSessionIds?.has(sessionId)) continue;
      const fullPath = path.join(directory, name);
      try {
        const info = await stat(fullPath);
        if (!info.isFile() || info.size === 0) continue;
        const ageMs = nowMs - info.mtimeMs;
        if (ageMs <= EXTERNAL_WAL_ACTIVE_WINDOW_MS) {
          active.push({ filePath: fullPath, size: info.size, ageMs: Math.max(0, ageMs) });
        }
      } catch {
        // Ignore vanished files.
      }
    }
  }
  return active;
}

export function resolveAntigravityHomeDirectory(
  environment: NodeJS.ProcessEnv,
  override?: string,
): string {
  if (override) return override;
  return antigravityHome(environment) || os.homedir();
}

export function antigravityFallbackTokenFilePath(homeDirectory: string): string {
  return path.join(homeDirectory, ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

export function antigravityUnifiedFallbackTokenFilePath(homeDirectory: string): string {
  return path.join(homeDirectory, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
}

export function antigravityUnifiedSessionMarkerPath(homeDirectory: string): string {
  return path.join(homeDirectory, ".gemini", "antigravity-unified-session");
}

export class AntigravityAuthStorage {
  readonly #environment: NodeJS.ProcessEnv;
  readonly #platform: NodeJS.Platform;
  readonly #homeDirectory: string;
  readonly #runCommand: AntigravityProcessRunner;
  readonly #isWsl: () => Promise<boolean>;
  readonly #now: () => number;

  constructor(
    environment: NodeJS.ProcessEnv,
    dependencies: AntigravityAuthStorageDependencies = {},
  ) {
    this.#environment = environment;
    this.#platform = dependencies.platform ?? process.platform;
    this.#homeDirectory = resolveAntigravityHomeDirectory(environment, dependencies.homeDirectory);
    this.#runCommand = dependencies.runCommand ?? defaultAntigravityProcessRunner;
    this.#isWsl = dependencies.isWsl ?? (() => detectWsl(environment));
    this.#now = dependencies.now ?? Date.now;
  }

  get platform(): NodeJS.Platform {
    return this.#platform;
  }

  get homeDirectory(): string {
    return this.#homeDirectory;
  }

  get fallbackTokenFilePath(): string {
    return antigravityFallbackTokenFilePath(this.#homeDirectory);
  }

  get unifiedFallbackTokenFilePath(): string {
    return antigravityUnifiedFallbackTokenFilePath(this.#homeDirectory);
  }

  get unifiedSessionMarkerPath(): string {
    return antigravityUnifiedSessionMarkerPath(this.#homeDirectory);
  }

  async hasUnifiedSessionMarker(): Promise<boolean> {
    try {
      const info = await stat(this.unifiedSessionMarkerPath);
      return info.isFile();
    } catch {
      return false;
    }
  }

  async #liveKeyringAccountsToRead(): Promise<readonly [string, string]> {
    return (await this.hasUnifiedSessionMarker())
      ? [ANTIGRAVITY_UNIFIED_KEYRING_ACCOUNT, ANTIGRAVITY_KEYRING_ACCOUNT]
      : [ANTIGRAVITY_KEYRING_ACCOUNT, ANTIGRAVITY_UNIFIED_KEYRING_ACCOUNT];
  }

  // agy selects one credential using this marker, while our readback tries both.
  // Publish the new selection after writing its credential and before retiring the old one.
  async #syncUnifiedSessionMarker(unified: boolean): Promise<void> {
    if (unified === (await this.hasUnifiedSessionMarker())) return;
    if (unified) {
      await atomicWriteFile0600(this.#platform, this.unifiedSessionMarkerPath, "");
    } else {
      await rm(this.unifiedSessionMarkerPath, { force: true });
    }
  }

  async detectActiveExternalWriters(
    excludeSessionIds?: ReadonlySet<string>,
  ): Promise<ActiveExternalWalWriter[]> {
    return detectActiveExternalAntigravityWriters(
      this.#homeDirectory,
      this.#now(),
      excludeSessionIds,
    );
  }

  async #linuxUsesSecretTool(): Promise<boolean> {
    if (this.#platform !== "linux") return false;
    if (!trimmedString(this.#environment.DBUS_SESSION_BUS_ADDRESS)) return false;
    return !(await this.#isWsl());
  }

  async #windowsKeyring(
    action: "read" | "write" | "delete",
    service: string,
    account: string,
    payload?: AntigravityOAuthTokenPayload,
  ): Promise<AntigravityOAuthTokenPayload | null> {
    const root = process.env.SystemRoot;
    if (!root || !path.win32.isAbsolute(root)) {
      throw new AntigravityKeyringError("Windows SystemRoot is unavailable");
    }
    const data = payload ? Buffer.from(JSON.stringify(payload), "utf8") : undefined;
    if (data && data.length > 2560) {
      throw new AntigravityKeyringError(
        "Antigravity credential exceeds the Windows 2560-byte limit",
      );
    }
    const output = await this.#runCommand(
      path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", windowsKeyringScript],
      { stdin: `${action}\n${service}\n${account}\n${data?.toString("base64") ?? ""}\n` },
    );
    if (output.exitCode === 1168 && action !== "write") return null; // ERROR_NOT_FOUND
    if (output.exitCode !== 0) {
      throw new AntigravityKeyringError(
        `Windows Credential Manager ${action} failed (code ${output.exitCode})`,
        output.exitCode,
      );
    }
    if (action !== "read") return null;
    return decodeAntigravityKeyringPayload(Buffer.from(output.stdout, "base64").toString("utf8"));
  }

  async #readKeychain(
    service: string,
    account: string,
  ): Promise<AntigravityOAuthTokenPayload | null> {
    if (this.#platform === "win32") return this.#windowsKeyring("read", service, account);
    const output = await this.#runCommand("/usr/bin/security", [
      "find-generic-password",
      "-s",
      service,
      "-a",
      account,
      "-w",
    ]);
    if (output.exitCode === 44) {
      return null;
    }
    if (output.exitCode !== 0) {
      const detail = output.stderr.trim() || `exit code ${output.exitCode}`;
      throw new AntigravityKeyringError(
        `macOS Keychain could not be read (code ${output.exitCode}): ${detail}. Unlock your Keychain and retry.`,
        output.exitCode,
      );
    }
    return decodeAntigravityKeyringPayload(output.stdout);
  }

  async #writeKeychain(
    service: string,
    account: string,
    payload: AntigravityOAuthTokenPayload,
  ): Promise<void> {
    if (this.#platform === "win32") {
      await this.#windowsKeyring("write", service, account, payload);
      return;
    }
    const encoded = encodeGoKeyringBase64(payload);
    const stdin = buildAntigravitySecurityUpsertCommand(service, account, encoded);
    const output = await this.#runCommand("/usr/bin/security", ["-i"], { stdin });
    if (hasSecurityInteractiveError(output)) {
      const detail = output.stderr.trim() || `exit code ${output.exitCode}`;
      throw new AntigravityKeyringError(
        `Failed to write macOS Keychain item '${service}': ${detail}`,
        output.exitCode || 1,
      );
    }
  }

  async #deleteKeychain(service: string, account: string): Promise<void> {
    if (this.#platform === "win32") {
      await this.#windowsKeyring("delete", service, account);
      return;
    }
    const output = await this.#runCommand("/usr/bin/security", [
      "delete-generic-password",
      "-s",
      service,
      "-a",
      account,
    ]);
    if (output.exitCode !== 0 && output.exitCode !== 44) {
      const detail = output.stderr.trim() || `exit code ${output.exitCode}`;
      throw new AntigravityKeyringError(
        `Failed to delete macOS Keychain item '${service}': ${detail}`,
        output.exitCode,
      );
    }
  }

  async readIsolatedHomeCredential(
    homeDirectory: string,
  ): Promise<AntigravityOAuthTokenPayload | null> {
    let hasUnifiedMarker = false;
    try {
      const markerInfo = await stat(antigravityUnifiedSessionMarkerPath(homeDirectory));
      hasUnifiedMarker = markerInfo.isFile();
    } catch {
      hasUnifiedMarker = false;
    }
    const unifiedPath = antigravityUnifiedFallbackTokenFilePath(homeDirectory);
    const standardPath = antigravityFallbackTokenFilePath(homeDirectory);
    const tokenPaths = hasUnifiedMarker ? [unifiedPath, standardPath] : [standardPath, unifiedPath];
    for (const tokenPath of tokenPaths) {
      try {
        const info = await lstat(tokenPath);
        if (info.isSymbolicLink() || !info.isFile()) {
          throw new AntigravityCredentialCorruptedError(
            "Antigravity OAuth token file must be a regular file",
          );
        }
        const raw = await readFile(tokenPath, "utf8");
        return decodeAntigravityKeyringPayload(raw);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
    }
    return null;
  }

  async readLiveCredential(): Promise<AntigravityOAuthTokenPayload | null> {
    if (this.#platform === "darwin" || this.#platform === "win32") {
      for (const account of await this.#liveKeyringAccountsToRead()) {
        const found = await this.#readKeychain(ANTIGRAVITY_KEYRING_SERVICE, account);
        if (found) return found;
      }
      return null;
    }
    if (this.#platform === "linux") {
      if (await this.#linuxUsesSecretTool()) {
        for (const account of await this.#liveKeyringAccountsToRead()) {
          const output = await this.#runCommand(
            "secret-tool",
            ["lookup", "service", ANTIGRAVITY_KEYRING_SERVICE, "username", account],
            { env: this.#environment },
          );
          if (output.exitCode === 1 && !output.stdout.trim() && !output.stderr.trim()) {
            continue;
          }
          if (output.exitCode !== 0) {
            const detail = output.stderr.trim() || `exit code ${output.exitCode}`;
            throw new AntigravityKeyringError(
              `Linux secret-tool lookup failed: ${detail}`,
              output.exitCode,
            );
          }
          return decodeAntigravityKeyringPayload(output.stdout);
        }
        return null;
      }
      return this.readIsolatedHomeCredential(this.#homeDirectory);
    }
    throw new AntigravityKeyringError(
      `Antigravity credential storage is unsupported on ${this.#platform}`,
    );
  }

  async writeLiveCredential(payload: AntigravityOAuthTokenPayload): Promise<void> {
    const unified = payload.unified === true;
    const account = unified ? ANTIGRAVITY_UNIFIED_KEYRING_ACCOUNT : ANTIGRAVITY_KEYRING_ACCOUNT;
    const staleAccount = unified
      ? ANTIGRAVITY_KEYRING_ACCOUNT
      : ANTIGRAVITY_UNIFIED_KEYRING_ACCOUNT;
    if (this.#platform === "darwin" || this.#platform === "win32") {
      await this.#writeKeychain(ANTIGRAVITY_KEYRING_SERVICE, account, payload);
      await this.#syncUnifiedSessionMarker(unified);
      await this.#deleteKeychain(ANTIGRAVITY_KEYRING_SERVICE, staleAccount);
      return;
    }
    if (this.#platform === "linux") {
      const serialized = JSON.stringify(payload);
      if (await this.#linuxUsesSecretTool()) {
        const output = await this.#runCommand(
          "secret-tool",
          [
            "store",
            "--label=Antigravity",
            "service",
            ANTIGRAVITY_KEYRING_SERVICE,
            "username",
            account,
          ],
          { env: this.#environment, stdin: serialized },
        );
        if (output.exitCode !== 0) {
          const detail = output.stderr.trim() || `exit code ${output.exitCode}`;
          throw new AntigravityKeyringError(
            `Linux secret-tool store failed: ${detail}`,
            output.exitCode,
          );
        }
        await this.#syncUnifiedSessionMarker(unified);
        const clearOutput = await this.#runCommand(
          "secret-tool",
          ["clear", "service", ANTIGRAVITY_KEYRING_SERVICE, "username", staleAccount],
          { env: this.#environment },
        );
        if (clearOutput.exitCode !== 0 && clearOutput.exitCode !== 1) {
          const detail = clearOutput.stderr.trim() || `exit code ${clearOutput.exitCode}`;
          throw new AntigravityKeyringError(
            `Linux secret-tool clear failed: ${detail}`,
            clearOutput.exitCode,
          );
        }
        return;
      }
      const targetPath = unified ? this.unifiedFallbackTokenFilePath : this.fallbackTokenFilePath;
      const stalePath = unified ? this.fallbackTokenFilePath : this.unifiedFallbackTokenFilePath;
      await atomicWriteFile0600(this.#platform, targetPath, `${serialized}\n`);
      await this.#syncUnifiedSessionMarker(unified);
      await rm(stalePath, { force: true });
      return;
    }
    throw new AntigravityKeyringError(
      `Antigravity credential storage is unsupported on ${this.#platform}`,
    );
  }

  async deleteLiveCredential(): Promise<void> {
    const accounts = [ANTIGRAVITY_UNIFIED_KEYRING_ACCOUNT, ANTIGRAVITY_KEYRING_ACCOUNT] as const;
    if (this.#platform === "darwin" || this.#platform === "win32") {
      for (const account of accounts) {
        await this.#deleteKeychain(ANTIGRAVITY_KEYRING_SERVICE, account);
      }
      return;
    }
    if (this.#platform === "linux") {
      if (await this.#linuxUsesSecretTool()) {
        for (const account of accounts) {
          const output = await this.#runCommand(
            "secret-tool",
            ["clear", "service", ANTIGRAVITY_KEYRING_SERVICE, "username", account],
            { env: this.#environment },
          );
          if (output.exitCode !== 0 && output.exitCode !== 1) {
            const detail = output.stderr.trim() || `exit code ${output.exitCode}`;
            throw new AntigravityKeyringError(
              `Linux secret-tool clear failed: ${detail}`,
              output.exitCode,
            );
          }
        }
        return;
      }
      await rm(this.unifiedFallbackTokenFilePath, { force: true });
      await rm(this.fallbackTokenFilePath, { force: true });
      return;
    }
    throw new AntigravityKeyringError(
      `Antigravity credential storage is unsupported on ${this.#platform}`,
    );
  }

  async saveSlotPayload(
    slotStore: AuthSlotStore,
    slotId: string,
    payload: AntigravityOAuthTokenPayload,
  ): Promise<void> {
    if (this.#platform === "darwin" || this.#platform === "win32") {
      await this.#writeKeychain(
        antigravitySlotKeychainService(slotId),
        ANTIGRAVITY_KEYRING_ACCOUNT,
        payload,
      );
      return;
    }
    await slotStore.writeSlotJson(slotId, payload);
  }

  async loadSlotPayload(
    slotStore: AuthSlotStore,
    slotId: string,
  ): Promise<AntigravityOAuthTokenPayload> {
    if (this.#platform === "darwin" || this.#platform === "win32") {
      const payload = await this.#readKeychain(
        antigravitySlotKeychainService(slotId),
        ANTIGRAVITY_KEYRING_ACCOUNT,
      );
      if (!payload) {
        throw new Error(
          `Saved credentials for Antigravity slot '${slotId}' are missing from Keychain`,
        );
      }
      return payload;
    }
    const raw = await slotStore.readSlotJson<unknown>(slotId);
    if (!isRecord(raw)) {
      throw new Error(`Saved credentials for Antigravity slot '${slotId}' are corrupted`);
    }
    return raw as AntigravityOAuthTokenPayload;
  }

  async #deleteSlotCredential(slotId: string): Promise<void> {
    const service = antigravitySlotKeychainService(slotId);
    if (this.#platform === "win32") {
      await this.#deleteKeychain(service, ANTIGRAVITY_KEYRING_ACCOUNT);
    } else if (this.#platform === "darwin") {
      await this.#deleteKeychain(service, ANTIGRAVITY_KEYRING_ACCOUNT).catch(() => undefined);
    }
  }

  async deleteSlotPayload(slotStore: AuthSlotStore, slotId: string): Promise<void> {
    await this.#deleteSlotCredential(slotId);
    await slotStore.deleteSlot(slotId);
  }

  /**
   * Removes a slot's stored secret payload (system credential and on-disk slot directory)
   * without acquiring `slotStore.withLock()`, for callers that already hold the slot lock.
   */
  async deleteSlotPayloadUnlocked(slotStore: AuthSlotStore, slotId: string): Promise<void> {
    await this.#deleteSlotCredential(slotId);
    const slotsDir = path.resolve(slotStore.rootDir, "slots");
    const slotDir = path.resolve(slotsDir, slotId);
    if (slotDir.startsWith(`${slotsDir}${path.sep}`)) {
      await rm(slotDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
