import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm, utimes } from "node:fs/promises";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  createAuthSlotStore,
  sanitizeDiagnosticTail,
  type AuthSlotFileBundle,
  type AuthSlotIndex,
  type AuthSlotStore,
  type HarnessAuthCapability,
  type HarnessAuthPreflightResult,
} from "@codexhost/harness-adapter";
import { commandInvocation } from "@codexhost/harness-discovery";
import {
  HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
  harnessAuthStatusSchema,
  harnessIdSchema,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import { resolveKiroExecutable } from "./command.js";

const execFileAsync = promisify(execFile);

const KIRO_HARNESS_ID = harnessIdSchema.parse("kiro-cli");
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[a-zA-Z]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu;
const HTTPS_URL_PATTERN = /https:\/\/[^\s"'<>]+/iu;
const DEVICE_CODE_PATTERN = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/u;
const REGION_PATTERN = /^[a-z]{2}(?:-[a-z0-9]+){1,3}-\d+$/u;
const MAX_REGION_LENGTH = 64;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/u;
const INITIAL_OUTPUT_WAIT_MS = 1_500;
const COMMAND_TIMEOUT_MS = 10_000;
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const KILL_GRACE_MS = 2_000;
const EXTERNAL_WAL_ACTIVE_WINDOW_MS = 60_000;
const SQLITE_MAIN_FILE = "data.sqlite3";
const SQLITE_SIDECAR_FILES = ["data.sqlite3-wal", "data.sqlite3-shm"] as const;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "utf8");

export class KiroExternalClientConflictError extends Error {
  readonly code = HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE;

  constructor(
    message = "Another Kiro CLI process appears to be actively writing to data.sqlite3 (active non-empty WAL); wait until it is idle or force switch.",
  ) {
    super(message);
    this.name = "KiroExternalClientConflictError";
  }
}

export type KiroAccountType = "free" | "google" | "github" | "pro";

export const KIRO_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: "kiro-device",
    label: "Kiro Device Login",
    description: "Authenticate Kiro CLI using the non-interactive device authorization flow.",
    primitive: "device-code",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "accountType",
        label: "Account Type",
        type: "select",
        required: true,
        defaultValue: "free",
        options: [
          { value: "free", label: "AWS Builder ID (Free)" },
          { value: "google", label: "Google" },
          { value: "github", label: "GitHub" },
          { value: "pro", label: "IAM Identity Center (Pro)" },
        ],
      },
      {
        id: "startUrl",
        label: "Start URL (Pro only)",
        type: "text",
        placeholder: "https://d-xxxxxxxxxx.awsapps.com/start",
        required: false,
      },
      {
        id: "region",
        label: "AWS Region (Pro only)",
        type: "text",
        placeholder: "us-east-1",
        required: false,
      },
    ],
  },
  {
    id: "kiro-api-key",
    label: "Kiro API Key",
    description:
      "Authenticate using KIRO_API_KEY (ksk_...). Any existing local SQLite login is safely backed up to its slot and cleared so KIRO_API_KEY takes effect.",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "apiKey",
        label: "Kiro API Key",
        type: "secret",
        placeholder: "ksk_...",
        required: true,
      },
      {
        id: "label",
        label: "Account Label (optional)",
        type: "text",
        placeholder: "Kiro API Key",
        required: false,
      },
    ],
  },
];

export interface KiroDeviceLoginInfo {
  verificationUri?: string;
  userCode?: string;
}

export interface KiroAuthProcess {
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
}

export interface KiroAuthCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface KiroAuthDependencies {
  platform?: NodeJS.Platform;
  sqlitePath?: (environment: NodeJS.ProcessEnv) => string;
  resolveKiroCommand?: (environment: NodeJS.ProcessEnv) => string;
  spawnLogin?: (
    command: string,
    args: string[],
    environment: NodeJS.ProcessEnv,
    windowsVerbatimArguments: boolean,
  ) => KiroAuthProcess;
  runCommand?: (
    command: string,
    args: string[],
    environment: NodeJS.ProcessEnv,
    timeoutMs?: number,
  ) => Promise<KiroAuthCommandResult>;
  now?: () => Date;
  initialWaitMs?: number;
  loginTimeoutMs?: number;
  killGraceMs?: number;
}

export interface KiroAuthOptions {
  baseEnvironment: NodeJS.ProcessEnv;
  command?: string | undefined;
  authSlotsDir?: string | undefined;
  hasActiveTurn?: (() => boolean) | undefined;
  hasOpenSessions?: (() => boolean) | undefined;
  closeIdleSessions?: (() => Promise<void>) | undefined;
  onAuthChanged: () => void;
  dependencies?: KiroAuthDependencies | undefined;
}

interface KiroApiKeyPayload {
  apiKey: string;
}

type KiroSlotPayload =
  { kind: "sqlite"; files: Record<string, Buffer> } | { kind: "api-key"; apiKey: string };

interface ActiveKiroLogin {
  loginId: string;
  methodId: string;
  accountType: KiroAccountType;
  addAsNewSlot: boolean;
  startUrl?: string;
  region?: string;
  state: HarnessAuthActiveLogin["state"];
  verificationUri?: string;
  userCode?: string;
  error?: string;
  process?: KiroAuthProcess | undefined;
  timeout?: ReturnType<typeof setTimeout> | undefined;
  terminal: boolean;
  exited: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  outputBuffer: string;
  readyResolvers: Array<() => void>;
  stashedSqlite?: Record<string, Buffer> | null;
  previousActiveSlotId?: string | undefined;
  restorePromise?: Promise<void> | undefined;
}

export function kiroSqlitePath(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const home = environment.HOME ?? environment.USERPROFILE ?? os.homedir();
  if (platform === "win32") {
    const base = environment.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    return path.join(base, "kiro-cli", SQLITE_MAIN_FILE);
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "kiro-cli", SQLITE_MAIN_FILE);
  }
  const xdgData = environment.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share");
  return path.join(xdgData, "kiro-cli", SQLITE_MAIN_FILE);
}

function isForbiddenIpv4Octets(a: number, b: number, _c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 (includes 0.0.0.0)
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  return false;
}

function parseIpv6Groups(address: string): number[] | null {
  const zoneIndex = address.indexOf("%");
  const withoutZone = zoneIndex >= 0 ? address.slice(0, zoneIndex) : address;
  const parts = withoutZone.split("::");
  if (parts.length > 2) return null;

  const parseSegment = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const octets = token.split(".").map((n) => Number(n));
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null;
        }
        groups.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/iu.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  const left = parseSegment(parts[0] ?? "");
  const right = parts.length === 2 ? parseSegment(parts[1] ?? "") : [];
  if (!left || !right) return null;

  if (parts.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isForbiddenStartUrlHost(rawHostname: string): boolean {
  const bare = rawHostname.replace(/^\[/u, "").replace(/\]$/u, "").toLowerCase();
  const normalized = bare.endsWith(".") ? bare.slice(0, -1) : bare;
  if (!normalized) return true;
  if (normalized === "localhost" || normalized.endsWith(".localhost")) {
    return true;
  }

  const ipVersion = isIP(normalized);
  if (ipVersion === 4) {
    const octets = normalized.split(".").map((part) => Number(part));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    return isForbiddenIpv4Octets(octets[0]!, octets[1]!, octets[2]!, octets[3]!);
  }
  if (ipVersion === 6) {
    const groups = parseIpv6Groups(normalized);
    if (!groups) return true;
    const isUnspecified = groups.every((g) => g === 0);
    if (isUnspecified) return true;
    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    if (isLoopback) return true;
    // fc00::/7 (unique local)
    if ((groups[0]! & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local)
    if ((groups[0]! & 0xffc0) === 0xfe80) return true;
    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
      return isForbiddenIpv4Octets(
        groups[6]! >> 8,
        groups[6]! & 0xff,
        groups[7]! >> 8,
        groups[7]! & 0xff,
      );
    }
  }
  return false;
}

function validateKiroProStartUrl(rawInput: string | undefined): string {
  const raw = rawInput ?? "";
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    throw new Error("Kiro Pro Start URL must not contain control characters");
  }
  const startUrl = raw.trim();
  if (!startUrl) {
    throw new Error("Kiro Pro login requires a Start URL");
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(startUrl);
  } catch {
    throw new Error("Kiro Pro Start URL must be a valid https URL");
  }
  if (parsedUrl.protocol !== "https:") {
    throw new Error("Kiro Pro Start URL must use https");
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error("Kiro Pro Start URL must not contain embedded credentials");
  }
  if (isForbiddenStartUrlHost(parsedUrl.hostname)) {
    throw new Error("Kiro Pro Start URL must not target localhost or private network addresses");
  }
  return `${parsedUrl.origin}${parsedUrl.pathname}`;
}

export function buildKiroDeviceLoginArgs(options?: Record<string, string>): {
  accountType: KiroAccountType;
  startUrl?: string;
  region?: string;
  args: string[];
} {
  const rawType = (options?.accountType ?? "free").trim().toLowerCase();
  if (rawType !== "free" && rawType !== "google" && rawType !== "github" && rawType !== "pro") {
    throw new Error(`Unsupported Kiro account type '${rawType}'`);
  }
  const accountType: KiroAccountType = rawType;

  if (accountType === "free") {
    return {
      accountType,
      args: ["login", "--use-device-flow", "--license", "free"],
    };
  }
  if (accountType === "google") {
    return {
      accountType,
      args: ["login", "--use-device-flow", "--social", "google"],
    };
  }
  if (accountType === "github") {
    return {
      accountType,
      args: ["login", "--use-device-flow", "--social", "github"],
    };
  }

  const sanitizedStartUrl = validateKiroProStartUrl(options?.startUrl);
  const rawRegion = options?.region ?? "";
  if (CONTROL_CHAR_PATTERN.test(rawRegion)) {
    throw new Error("Kiro Pro AWS region must not contain control characters");
  }
  const region = rawRegion.trim();
  if (!region || region.length > MAX_REGION_LENGTH || !REGION_PATTERN.test(region)) {
    throw new Error("Kiro Pro login requires a valid AWS region (for example, us-east-1)");
  }

  return {
    accountType,
    startUrl: sanitizedStartUrl,
    region,
    args: [
      "login",
      "--use-device-flow",
      "--license",
      "pro",
      "--identity-provider",
      sanitizedStartUrl,
      "--region",
      region,
    ],
  };
}

export function parseKiroDeviceOutput(text: string): KiroDeviceLoginInfo {
  const cleaned = text.replace(ANSI_ESCAPE, "");
  const uriMatch = HTTPS_URL_PATTERN.exec(cleaned);
  const codeMatch = DEVICE_CODE_PATTERN.exec(cleaned);
  const verificationUri = uriMatch?.[0]?.replace(/[.,;)\]]+$/u, "");
  const userCode = codeMatch?.[1];
  return {
    ...(verificationUri ? { verificationUri } : {}),
    ...(userCode ? { userCode } : {}),
  };
}

function mergeEnv(base: NodeJS.ProcessEnv, override: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

async function readOptionalFile(filePath: string): Promise<Buffer | null> {
  try {
    const stats = await lstat(filePath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(`Refusing non-regular Kiro credential file: ${path.basename(filePath)}`);
    }
    return await readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function assertSafeWriteTarget(filePath: string): Promise<void> {
  if (process.platform === "win32") return;
  const dir = path.dirname(filePath);
  try {
    const dirStats = await lstat(dir);
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      throw new Error(`Refusing unsafe Kiro credential directory: ${path.basename(dir)}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  try {
    const fileStats = await lstat(filePath);
    if (fileStats.isSymbolicLink() || !fileStats.isFile()) {
      throw new Error(`Refusing unsafe Kiro credential file: ${path.basename(filePath)}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function atomicWritePrivateFile(filePath: string, content: Buffer): Promise<void> {
  await assertSafeWriteTarget(filePath);
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const dirStats = await lstat(dir);
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      throw new Error(`Refusing unsafe Kiro credential directory: ${path.basename(dir)}`);
    }
  }
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await rename(tempPath, filePath);
    if (process.platform !== "win32") {
      await chmod(filePath, 0o600);
    }
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function sqliteBundlesEqual(a: Record<string, Buffer>, b: Record<string, Buffer>): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]!;
    if (key !== keysB[i]) return false;
    if (!a[key]!.equals(b[key]!)) return false;
  }
  return true;
}

async function readSqliteBundle(sqliteFile: string): Promise<Record<string, Buffer> | null> {
  const main = await readOptionalFile(sqliteFile);
  if (!main) return null;
  const bundle: Record<string, Buffer> = { [SQLITE_MAIN_FILE]: main };
  const dir = path.dirname(sqliteFile);
  for (const sidecar of SQLITE_SIDECAR_FILES) {
    const content = await readOptionalFile(path.join(dir, sidecar));
    if (content) bundle[sidecar] = content;
  }
  return bundle;
}

function isSqliteBuffer(buffer: Buffer): boolean {
  return (
    buffer.length >= SQLITE_HEADER.length &&
    buffer.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)
  );
}

export type KiroSqliteCredentialState =
  "missing" | "authenticated" | "unauthenticated" | "non-sqlite" | "unknown";

export type KiroSqliteClearResult = "cleared" | "non-sqlite" | "failed";

function hasLiveKiroSqliteCredentials(state: KiroSqliteCredentialState): boolean {
  return state === "authenticated" || state === "non-sqlite";
}

/**
 * Checks whether `data.sqlite3` contains live authentication rows in `auth_kv`.
 * An unauthenticated `kiro-cli` invocation still creates a populated schema
 * (`state`, `migrations`, etc.) with 0 rows in `auth_kv`, so file existence
 * alone is not proof of authentication. Returns `"unknown"` if the file cannot
 * be inspected (for example, locked or unreadable database).
 */
export async function inspectKiroSqliteCredentials(
  sqliteFile: string,
): Promise<KiroSqliteCredentialState> {
  let content: Buffer | null;
  try {
    content = await readOptionalFile(sqliteFile);
  } catch {
    return "unknown";
  }
  if (!content) return "missing";
  if (!isSqliteBuffer(content)) return "non-sqlite";
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(sqliteFile, { readOnly: true });
    try {
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'auth_kv'")
        .get();
      if (!table) return "unauthenticated";
      const row = db.prepare("SELECT 1 AS present FROM auth_kv LIMIT 1").get();
      return row ? "authenticated" : "unauthenticated";
    } finally {
      db.close();
    }
  } catch {
    return "unknown";
  }
}

/**
 * Clears only `auth_kv` rows in a real SQLite database so local history tables
 * (`conversations_v2`, `history`, `state`) survive logout or API-key activation.
 * Returns `"cleared"` when `data.sqlite3` is absent or `auth_kv` rows were deleted,
 * `"non-sqlite"` when the target is not a SQLite file, and `"failed"` when a real
 * SQLite file cannot be cleared (missing `auth_kv` table, locked, or unwritable).
 */
export async function clearKiroSqliteAuthCredentials(
  sqliteFile: string,
): Promise<KiroSqliteClearResult> {
  let content: Buffer | null;
  try {
    content = await readOptionalFile(sqliteFile);
  } catch {
    return "failed";
  }
  if (!content) return "cleared";
  if (!isSqliteBuffer(content)) return "non-sqlite";
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(sqliteFile);
    try {
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'auth_kv'")
        .get();
      if (!table) return "failed";
      db.prepare("DELETE FROM auth_kv").run();
      return "cleared";
    } finally {
      db.close();
    }
  } catch {
    return "failed";
  }
}

async function clearOrRemoveLiveSqlite(sqliteFile: string): Promise<void> {
  const result = await clearKiroSqliteAuthCredentials(sqliteFile);
  if (result === "non-sqlite") {
    await removeLiveSqlite(sqliteFile);
    return;
  }
  if (result === "failed") {
    throw new Error(
      "Failed to clear Kiro SQLite credentials (missing auth_kv table or database is locked/unwritable); preserving data.sqlite3.",
    );
  }
}

async function removeLiveSqlite(sqliteFile: string): Promise<void> {
  const dir = path.dirname(sqliteFile);
  await rm(sqliteFile, { force: true });
  for (const sidecar of SQLITE_SIDECAR_FILES) {
    await rm(path.join(dir, sidecar), { force: true });
  }
}

async function installSqliteBundle(
  sqliteFile: string,
  bundle: Record<string, Buffer>,
  nowMs: number = Date.now(),
): Promise<void> {
  const main = bundle[SQLITE_MAIN_FILE];
  if (!main) {
    throw new Error(`Kiro SQLite slot is missing ${SQLITE_MAIN_FILE}`);
  }
  const dir = path.dirname(sqliteFile);
  await atomicWritePrivateFile(sqliteFile, main);
  for (const sidecar of SQLITE_SIDECAR_FILES) {
    const target = path.join(dir, sidecar);
    const content = bundle[sidecar];
    if (content) {
      await atomicWritePrivateFile(target, content);
      if (sidecar === "data.sqlite3-wal") {
        // Mark restored snapshot WAL as idle so our own restore does not trip the active-WAL guard;
        // any subsequent write by an external kiro-cli process will advance mtime back to now.
        const idleTime = new Date(nowMs - EXTERNAL_WAL_ACTIVE_WINDOW_MS - 1_000);
        await utimes(target, idleTime, idleTime).catch(() => undefined);
      }
    } else {
      await rm(target, { force: true }).catch(() => undefined);
    }
  }
}

function defaultRunCommand(
  command: string,
  args: string[],
  environment: NodeJS.ProcessEnv,
  timeoutMs = COMMAND_TIMEOUT_MS,
  platform: NodeJS.Platform = process.platform,
): Promise<KiroAuthCommandResult> {
  const invocation = commandInvocation(command, args, environment, platform);
  return new Promise((resolve, reject) => {
    execFileAsync(invocation.command, invocation.arguments, {
      env: environment,
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    }).then(
      ({ stdout, stderr }) =>
        resolve({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) }),
      (error: unknown) => {
        const err = error as NodeJS.ErrnoException & {
          code?: string | number;
          stdout?: string;
          stderr?: string;
        };
        if (err.code === "ENOENT") {
          reject(err);
          return;
        }
        resolve({
          exitCode: typeof err.code === "number" ? err.code : 1,
          stdout: String(err.stdout ?? ""),
          stderr: String(err.stderr ?? err.message ?? ""),
        });
      },
    );
  });
}

function sanitizeKiroError(raw: string, fallback: string): string {
  const cleaned = sanitizeDiagnosticTail(raw.replace(ANSI_ESCAPE, "")).replace(
    /ksk_[A-Za-z0-9_-]+/gu,
    "[redacted]",
  );
  const line = cleaned
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .at(-1);
  return (line ?? fallback).slice(0, 512);
}

export interface KiroWhoamiIdentity {
  authenticated: boolean;
  label?: string;
  email?: string;
  accountType?: string;
  provider?: string;
}

export function parseKiroWhoamiOutput(output: string): KiroWhoamiIdentity {
  const cleaned = output.replace(ANSI_ESCAPE, "").trim();
  if (!cleaned) return { authenticated: false };
  if (cleaned.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(cleaned);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (record.account === null) return { authenticated: false };
        const email =
          typeof record.email === "string" && record.email.trim() ? record.email.trim() : undefined;
        const accountType =
          typeof record.accountType === "string" && record.accountType.trim()
            ? record.accountType.trim()
            : undefined;
        const provider =
          typeof record.provider === "string" && record.provider.trim()
            ? record.provider.trim()
            : undefined;
        const label = email ?? provider ?? accountType;
        if (email || accountType || provider) {
          return {
            authenticated: true,
            ...(label ? { label: label.slice(0, 120) } : {}),
            ...(email ? { email } : {}),
            ...(accountType ? { accountType } : {}),
            ...(provider ? { provider } : {}),
          };
        }
        return { authenticated: false };
      }
    } catch {
      // Fall through to plain-text parser for older CLIs.
    }
  }
  const plain = parseWhoamiLabel(cleaned);
  return {
    authenticated: Boolean(plain.email || plain.label),
    ...plain,
  };
}

function parseWhoamiLabel(output: string): { label?: string; email?: string } {
  const cleaned = output.replace(ANSI_ESCAPE, "").trim();
  if (!cleaned) return {};
  const emailMatch = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/u.exec(cleaned);
  if (emailMatch?.[1]) {
    return { label: emailMatch[1], email: emailMatch[1] };
  }
  const firstLine = cleaned
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !/not logged in|unauthenticated/iu.test(line));
  return firstLine ? { label: firstLine.slice(0, 120) } : {};
}

export class KiroAuthController implements HarnessAuthCapability {
  readonly #baseEnvironment: NodeJS.ProcessEnv;
  readonly #command: string | undefined;
  readonly #store: AuthSlotStore | undefined;
  readonly #hasActiveTurn: () => boolean;
  readonly #hasOpenSessions: () => boolean;
  readonly #closeIdleSessions: () => Promise<void>;
  readonly #onAuthChanged: () => void;
  readonly #platform: NodeJS.Platform;
  readonly #sqlitePath: (environment: NodeJS.ProcessEnv) => string;
  readonly #resolveKiroCommand: NonNullable<KiroAuthDependencies["resolveKiroCommand"]>;
  readonly #spawnLogin: NonNullable<KiroAuthDependencies["spawnLogin"]>;
  readonly #runCommand: NonNullable<KiroAuthDependencies["runCommand"]>;
  readonly #now: () => Date;
  readonly #initialWaitMs: number;
  readonly #loginTimeoutMs: number;
  readonly #killGraceMs: number;
  #activeEnvOverride: NodeJS.ProcessEnv = {};
  #envLoadPromise: Promise<void> | undefined;
  #activeLogin: ActiveKiroLogin | undefined;
  #lastOwnSessionClosedAtMs: number | undefined;
  #disposed = false;

  noteSessionClosed(): void {
    this.#lastOwnSessionClosedAtMs = this.#now().getTime();
  }

  constructor(options: KiroAuthOptions) {
    this.#baseEnvironment = { ...options.baseEnvironment };
    this.#command = options.command;
    this.#hasActiveTurn = options.hasActiveTurn ?? (() => false);
    this.#hasOpenSessions = options.hasOpenSessions ?? (() => this.#hasActiveTurn());
    this.#closeIdleSessions = options.closeIdleSessions ?? (async () => undefined);
    this.#onAuthChanged = options.onAuthChanged;
    this.#platform = options.dependencies?.platform ?? process.platform;
    this.#now = options.dependencies?.now ?? (() => new Date());
    this.#initialWaitMs = options.dependencies?.initialWaitMs ?? INITIAL_OUTPUT_WAIT_MS;
    this.#loginTimeoutMs = options.dependencies?.loginTimeoutMs ?? LOGIN_TIMEOUT_MS;
    this.#killGraceMs = options.dependencies?.killGraceMs ?? KILL_GRACE_MS;
    this.#sqlitePath =
      options.dependencies?.sqlitePath ?? ((env) => kiroSqlitePath(env, this.#platform));
    this.#resolveKiroCommand =
      options.dependencies?.resolveKiroCommand ??
      ((env) =>
        resolveKiroExecutable({
          ...(this.#command ? { command: this.#command } : {}),
          environment: env,
          platform: this.#platform,
        }));
    this.#spawnLogin =
      options.dependencies?.spawnLogin ??
      ((command, args, environment, windowsVerbatimArguments) =>
        spawn(command, args, {
          cwd: environment.HOME ?? environment.USERPROFILE ?? os.homedir(),
          env: environment,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          windowsVerbatimArguments,
        }));
    this.#runCommand =
      options.dependencies?.runCommand ??
      ((command, args, environment, timeoutMs) =>
        defaultRunCommand(command, args, environment, timeoutMs, this.#platform));
    if (options.authSlotsDir) {
      this.#store = createAuthSlotStore({
        harnessId: KIRO_HARNESS_ID,
        authSlotsDir: options.authSlotsDir,
        now: this.#now,
      });
    }
  }

  hasActiveEnvOverride(): boolean {
    return Object.keys(this.#activeEnvOverride).length > 0;
  }

  effectiveEnvironment(): NodeJS.ProcessEnv {
    const merged = mergeEnv(this.#baseEnvironment, this.#activeEnvOverride);
    // Preserve explicit undefined deletion markers (e.g. KIRO_API_KEY: undefined) so downstream
    // transport env merges delete ambient process.env entries instead of resurrecting them.
    for (const [key, value] of Object.entries(this.#activeEnvOverride)) {
      if (value === undefined) {
        merged[key] = undefined;
      }
    }
    return merged;
  }

  async ensureEnvironmentLoaded(): Promise<NodeJS.ProcessEnv> {
    if (!this.#envLoadPromise) {
      this.#envLoadPromise = this.#syncActiveSlotEnv();
    }
    await this.#envLoadPromise;
    return this.effectiveEnvironment();
  }

  async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
    if (this.#disposed) {
      throw new Error("Kiro auth capability is disposed");
    }
    await this.ensureEnvironmentLoaded();
    switch (params.action) {
      case "status":
        return this.#buildStatus();
      case "loginStart":
        return this.#handleLoginStart(params);
      case "loginStatus":
        return this.#handleLoginStatus(params.loginId);
      case "loginSubmit":
        throw new Error("Kiro device login does not accept manual callback submission");
      case "loginCancel":
        return this.#handleLoginCancel(params.loginId);
      case "switchAccount":
        return this.#handleSwitchAccount(params.accountId, params.force === true);
      case "logout":
        return this.#handleLogout(params.accountId, params.force === true);
    }
  }

  async preflightMutation(params: HarnessAuthParams): Promise<HarnessAuthPreflightResult | void> {
    if (this.#disposed) {
      throw new Error("Kiro auth capability is disposed");
    }
    await this.ensureEnvironmentLoaded();
    const sqliteFile = this.#sqlitePath(this.effectiveEnvironment());
    // All kiro-cli processes share a single data.sqlite3-wal file. While CodexHost holds open
    // Kiro sessions, a recent non-empty WAL may belong to our own session. After our own sessions
    // close, only WAL frames written at or before close are exempted; newer writes belong to an
    // external Kiro CLI client and must still raise -32089 unless forced.
    const walSessionContext = {
      hasOpenSessions: this.#hasOpenSessions(),
      ...(this.#lastOwnSessionClosedAtMs !== undefined
        ? { ownSessionClosedAtMs: this.#lastOwnSessionClosedAtMs }
        : {}),
    };

    if (params.action === "switchAccount") {
      if (!this.#store) {
        throw new Error("Auth slot storage is unavailable on this Host");
      }
      const index = await this.#store.readIndex();
      if (!index.slots.some((entry) => entry.id === params.accountId)) {
        throw new Error(`Kiro account slot '${params.accountId}' does not exist`);
      }
      if (index.activeSlotId === params.accountId) {
        return;
      }
      await this.#assertWalSafe(sqliteFile, { ...walSessionContext, force: params.force === true });
      return;
    }

    if (params.action === "logout") {
      if (this.#store) {
        const index = await this.#store.readIndex();
        if (params.accountId && params.accountId !== index.activeSlotId) {
          return;
        }
        const activeSlot = index.activeSlotId
          ? index.slots.find((entry) => entry.id === index.activeSlotId)
          : undefined;
        if (activeSlot?.authKind === "api-key") {
          return;
        }
      } else if (params.accountId) {
        return;
      }
      await this.#assertWalSafe(sqliteFile, { ...walSessionContext, force: params.force === true });
      return;
    }

    if (params.action === "loginStart") {
      await this.#assertWalSafe(sqliteFile, { ...walSessionContext, force: params.force === true });
      return { mutatesLiveCredential: true };
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    const active = this.#activeLogin;
    if (active) {
      const shouldRestore = active.state !== "succeeded";
      active.terminal = true;
      this.#activeLogin = undefined;
      await this.#stopLoginProcessAndWait(active);
      if (shouldRestore) {
        await this.#restoreStashedSqlite(active);
      }
    }
  }

  async #assertWalSafe(
    sqliteFile: string,
    options?: {
      readonly force?: boolean;
      readonly hasOpenSessions?: boolean;
      readonly ownSessionClosedAtMs?: number;
    },
  ): Promise<void> {
    const walPath = `${sqliteFile}-wal`;
    try {
      const info = await lstat(walPath);
      if (info.isSymbolicLink()) {
        throw new Error(`Refusing symlinked Kiro SQLite WAL file: ${path.basename(walPath)}`);
      }
      if (!options?.force && !options?.hasOpenSessions && info.isFile() && info.size > 0) {
        const nowMs = this.#now().getTime();
        const ageMs = nowMs - info.mtimeMs;
        const fromOwnClosedSession =
          options?.ownSessionClosedAtMs !== undefined &&
          nowMs - options.ownSessionClosedAtMs <= EXTERNAL_WAL_ACTIVE_WINDOW_MS &&
          info.mtimeMs <= options.ownSessionClosedAtMs;
        if (ageMs <= EXTERNAL_WAL_ACTIVE_WINDOW_MS && !fromOwnClosedSession) {
          throw new KiroExternalClientConflictError();
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }

  async #assertSafeToMutateSqlite(
    sqliteFile: string,
    options?: { readonly force?: boolean },
  ): Promise<void> {
    const hadOwnSessions = this.#hasOpenSessions();
    await this.#closeIdleSessions();
    const ownSessionClosedAtMs = hadOwnSessions
      ? Math.max(this.#lastOwnSessionClosedAtMs ?? 0, this.#now().getTime())
      : this.#lastOwnSessionClosedAtMs;
    await this.#assertWalSafe(sqliteFile, {
      ...options,
      ...(ownSessionClosedAtMs !== undefined ? { ownSessionClosedAtMs } : {}),
    });
  }

  async #syncActiveSlotEnv(): Promise<void> {
    if (!this.#store) return;
    try {
      const index = await this.#store.readIndex();
      if (!index.activeSlotId) {
        this.#activeEnvOverride = {};
        return;
      }
      const slot = index.slots.find((entry) => entry.id === index.activeSlotId);
      if (!slot) {
        this.#activeEnvOverride = {};
        return;
      }
      if (slot.authKind === "api-key") {
        const payload = await this.#store.readSlotJson<KiroApiKeyPayload>(slot.id);
        this.#activeEnvOverride =
          typeof payload.apiKey === "string" && payload.apiKey.trim()
            ? { KIRO_API_KEY: payload.apiKey.trim() }
            : {};
      } else {
        this.#activeEnvOverride = { KIRO_API_KEY: undefined };
      }
    } catch {
      this.#activeEnvOverride = {};
    }
  }

  #formatActiveLogin(): HarnessAuthActiveLogin | undefined {
    const login = this.#activeLogin;
    if (!login) return undefined;
    return {
      loginId: login.loginId,
      methodId: login.methodId,
      primitive: "device-code",
      state: login.state,
      ...(login.verificationUri ? { verificationUri: login.verificationUri } : {}),
      ...(login.userCode ? { userCode: login.userCode } : {}),
      ...(login.error ? { error: login.error } : {}),
      instructions: login.userCode
        ? `Open the verification URL and enter code ${login.userCode} to sign in to Kiro.`
        : "Waiting for Kiro device authorization code...",
    };
  }

  async #buildStatus(): Promise<HarnessAuthStatus> {
    // Login completion is published after the slot index is written. Capture
    // it before reading the index so an in-flight poll can't mix the two.
    const activeLogin = this.#formatActiveLogin();
    const emptyIndex: AuthSlotIndex = { schemaVersion: 1, slots: [] };
    const index: AuthSlotIndex = this.#store
      ? await this.#store.readIndex().catch(() => emptyIndex)
      : emptyIndex;

    const env = this.effectiveEnvironment();
    const sqliteFile = this.#sqlitePath(env);
    const sqliteState = await inspectKiroSqliteCredentials(sqliteFile);
    const hasLiveSqlite = hasLiveKiroSqliteCredentials(sqliteState);
    const hasApiKey = Boolean(env.KIRO_API_KEY?.trim());

    const accounts: HarnessAuthAccount[] = index.slots.map((slot) => ({
      id: slot.id,
      label: slot.label,
      ...(slot.email ? { email: slot.email } : {}),
      ...(slot.plan ? { plan: slot.plan } : {}),
      ...(slot.provider ? { provider: slot.provider } : {}),
      authKind: slot.authKind,
      active: index.activeSlotId === slot.id,
      switchable: true,
      removable: true,
      ...(slot.cachedQuotaSummary ? { cachedQuotaSummary: slot.cachedQuotaSummary } : {}),
      updatedAt: slot.updatedAt,
    }));

    const activeSlot = accounts.find((entry) => entry.active);
    if (!activeSlot) {
      if (hasLiveSqlite) {
        accounts.push({
          id: "kiro:native-sqlite",
          label: "Kiro CLI",
          authKind: "device-code",
          active: true,
          switchable: false,
          removable: false,
        });
      } else if (hasApiKey) {
        accounts.push({
          id: "kiro:env-api-key",
          label: "KIRO_API_KEY",
          authKind: "api-key",
          active: true,
          switchable: false,
          removable: false,
        });
      }
    }

    const finalActive = accounts.find((entry) => entry.active);

    return harnessAuthStatusSchema.parse({
      harnessId: KIRO_HARNESS_ID,
      mode: "single-slot",
      authenticated: Boolean(finalActive),
      ...(finalActive ? { activeAccountId: finalActive.id } : {}),
      accounts,
      methods: [...KIRO_AUTH_METHODS],
      ...(activeLogin ? { activeLogin } : {}),
    });
  }

  async #preserveLiveSqliteUnlocked(
    liveBundle: Record<string, Buffer>,
  ): Promise<{ previousActiveSlotId: string | undefined }> {
    const store = this.#store!;
    const index = await store.readIndex();
    const activeSlot = index.activeSlotId
      ? index.slots.find((entry) => entry.id === index.activeSlotId)
      : undefined;

    if (activeSlot && activeSlot.authKind === "device-code") {
      await store.writeSlotFiles(activeSlot.id, liveBundle as AuthSlotFileBundle);
      const pos = index.slots.findIndex((entry) => entry.id === activeSlot.id);
      if (pos >= 0) {
        index.slots[pos] = {
          ...index.slots[pos]!,
          updatedAt: this.#now().toISOString(),
        };
        await store.writeIndex(index);
      }
      return { previousActiveSlotId: activeSlot.id };
    }

    for (const slot of index.slots) {
      if (slot.authKind !== "device-code") continue;
      const existingFiles = await store.readSlotFiles(slot.id).catch(() => null);
      if (existingFiles && sqliteBundlesEqual(existingFiles, liveBundle)) {
        return { previousActiveSlotId: index.activeSlotId };
      }
    }

    const capturedId = `kiro-${randomUUID().slice(0, 8)}`;
    await store.writeSlotFiles(capturedId, liveBundle as AuthSlotFileBundle);
    index.slots.push({
      id: capturedId,
      label: "Kiro Account",
      authKind: "device-code",
      updatedAt: this.#now().toISOString(),
    });
    if (!activeSlot) {
      index.activeSlotId = capturedId;
    }
    await store.writeIndex(index);
    return { previousActiveSlotId: index.activeSlotId };
  }

  /**
   * Saves any live SQLite credentials back to their slot (creating a preserved slot if none exists
   * or when the active slot is an API key), then removes live SQLite files when requested.
   */
  async readActiveSlotProfile(): Promise<{ email?: string; plan?: string }> {
    if (!this.#store) return {};
    try {
      const index = await this.#store.readIndex();
      const active = index.activeSlotId
        ? index.slots.find((entry) => entry.id === index.activeSlotId)
        : undefined;
      return {
        ...(active?.email ? { email: active.email } : {}),
        ...(active?.plan ? { plan: active.plan } : {}),
      };
    } catch {
      return {};
    }
  }

  /**
   * Queries `kiro-cli whoami --format json` (falling back to plain `whoami` on
   * older CLIs) without mutating credentials.
   */
  async queryWhoami(
    environment: NodeJS.ProcessEnv = this.effectiveEnvironment(),
    executable?: string,
  ): Promise<KiroWhoamiIdentity | null> {
    try {
      const cmd = executable ?? this.#resolveKiroCommand(environment);
      const jsonResult = await this.#runCommand(
        cmd,
        ["whoami", "--format", "json"],
        environment,
        5_000,
      );
      if (jsonResult.exitCode === 0) {
        return parseKiroWhoamiOutput(jsonResult.stdout);
      }
      if (jsonResult.stdout.trim().startsWith("{")) {
        return parseKiroWhoamiOutput(jsonResult.stdout);
      }
      // Retry plain `whoami` only when `--format` is rejected by an older CLI.
      if (/unexpected argument|unknown option|unrecognized/iu.test(jsonResult.stderr)) {
        const plain = await this.#runCommand(cmd, ["whoami"], environment, 5_000);
        return plain.exitCode === 0
          ? parseKiroWhoamiOutput(plain.stdout)
          : { authenticated: false };
      }
      return { authenticated: false };
    } catch {
      return null;
    }
  }

  /**
   * Lightweight authentication check for `inspect({ purpose: "availability" })`.
   * Checks `KIRO_API_KEY`, then read-only `data.sqlite3` `auth_kv` rows, and
   * falls back to `kiro-cli whoami --format json` when SQLite has no credentials.
   */
  async isAuthenticatedLightweight(
    environment: NodeJS.ProcessEnv = this.effectiveEnvironment(),
    executable?: string,
  ): Promise<boolean> {
    if (environment.KIRO_API_KEY?.trim()) return true;
    const sqliteFile = this.#sqlitePath(environment);
    const sqliteState = await inspectKiroSqliteCredentials(sqliteFile);
    if (sqliteState === "authenticated") return true;
    const whoami = await this.queryWhoami(environment, executable);
    if (whoami !== null) return whoami.authenticated;
    return sqliteState === "non-sqlite";
  }

  async #backupLiveSqlite(options: { removeLive: boolean; clearAuthOnly?: boolean }): Promise<{
    stashedSqlite: Record<string, Buffer> | null;
    previousActiveSlotId: string | undefined;
  }> {
    const sqliteFile = this.#sqlitePath(this.effectiveEnvironment());
    const liveBundle = await readSqliteBundle(sqliteFile);
    const sqliteState = liveBundle ? await inspectKiroSqliteCredentials(sqliteFile) : "missing";
    if (sqliteState === "unknown" && options.removeLive) {
      throw new Error(
        "Unable to inspect Kiro SQLite credentials (database may be locked or unreadable); refusing to overwrite or clear live credentials.",
      );
    }
    const hasCredentials = hasLiveKiroSqliteCredentials(sqliteState);
    const clearLive = async () => {
      if (options.clearAuthOnly) {
        await clearOrRemoveLiveSqlite(sqliteFile);
      } else {
        await removeLiveSqlite(sqliteFile);
      }
    };
    if (!this.#store) {
      if (options.removeLive && liveBundle && hasCredentials) {
        await clearLive();
      } else if (options.removeLive && liveBundle && !options.clearAuthOnly) {
        await removeLiveSqlite(sqliteFile);
      }
      return { stashedSqlite: liveBundle, previousActiveSlotId: undefined };
    }

    let previousActiveSlotId: string | undefined;
    if (liveBundle && hasCredentials) {
      const preserved = await this.#store.withLock(() =>
        this.#preserveLiveSqliteUnlocked(liveBundle),
      );
      previousActiveSlotId = preserved.previousActiveSlotId;
      if (options.removeLive) {
        await clearLive();
      }
    } else {
      const index = await this.#store.readIndex();
      previousActiveSlotId = index.activeSlotId;
      if (options.removeLive && liveBundle && !options.clearAuthOnly) {
        await removeLiveSqlite(sqliteFile);
      }
    }

    return { stashedSqlite: liveBundle, previousActiveSlotId };
  }

  async #cancelExistingLoginAndRestore(): Promise<void> {
    const previous = this.#activeLogin;
    if (!previous) return;
    const shouldRestore = previous.state !== "succeeded";
    previous.terminal = true;
    this.#activeLogin = undefined;
    await this.#stopLoginProcessAndWait(previous);
    if (shouldRestore) {
      await this.#restoreStashedSqlite(previous);
    }
  }

  async #handleLoginStart(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    if (params.methodId === "kiro-api-key") {
      return this.#saveApiKeySlot(params);
    }
    if (params.methodId === "kiro-device") {
      return this.#startDeviceLogin(params);
    }
    throw new Error(`Unsupported Kiro login method: ${params.methodId}`);
  }

  async #saveApiKeySlot(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    if (!this.#store) {
      throw new Error("Auth slot storage is unavailable on this Host");
    }
    const apiKey = (params.secrets?.apiKey ?? "").trim();
    if (!apiKey) {
      throw new Error("A Kiro API Key (KIRO_API_KEY) is required");
    }

    await this.#cancelExistingLoginAndRestore();

    const sqliteFile = this.#sqlitePath(this.effectiveEnvironment());
    await this.#assertSafeToMutateSqlite(sqliteFile, { force: params.force === true });

    // Kiro CLI gives local SQLite credentials higher precedence than KIRO_API_KEY.
    // Back up live SQLite credentials to their slot and clear only auth_kv when possible
    // (preserving local history/state tables), falling back to removing non-SQLite fixtures.
    await this.#backupLiveSqlite({ removeLive: true, clearAuthOnly: true });

    const label = (params.options?.label ?? "").trim() || "Kiro API Key";
    const slotId = `apikey-${randomUUID().slice(0, 8)}`;

    await this.#store.withLock(async () => {
      await this.#store!.writeSlotJson(slotId, { apiKey } satisfies KiroApiKeyPayload);
    });
    await this.#store.upsertSlot(
      {
        id: slotId,
        label,
        authKind: "api-key",
        updatedAt: this.#now().toISOString(),
      },
      { setActive: true },
    );

    this.#activeEnvOverride = { KIRO_API_KEY: apiKey };
    this.#onAuthChanged();
    return this.#buildStatus();
  }

  async #startDeviceLogin(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    const parsed = buildKiroDeviceLoginArgs(params.options);
    const loginEnv = mergeEnv(this.#baseEnvironment, {
      KIRO_API_KEY: undefined,
      NO_OPEN_BROWSER: "1",
    });
    const executable = this.#resolveKiroCommand(loginEnv);
    const invocation = commandInvocation(executable, parsed.args, loginEnv, this.#platform);

    await this.#cancelExistingLoginAndRestore();

    const sqliteFile = this.#sqlitePath(loginEnv);
    await this.#assertSafeToMutateSqlite(sqliteFile, { force: params.force === true });

    const addAsNewSlot = params.addAsNewSlot === true;
    const backup = await this.#backupLiveSqlite({ removeLive: addAsNewSlot });
    const stashedSqlite = backup.stashedSqlite;
    const previousActiveSlotId = backup.previousActiveSlotId;

    const child = this.#spawnLogin(
      invocation.command,
      invocation.arguments,
      loginEnv,
      invocation.windowsVerbatimArguments,
    );

    const loginId = randomUUID();
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const login: ActiveKiroLogin = {
      loginId,
      methodId: "kiro-device",
      accountType: parsed.accountType,
      addAsNewSlot,
      ...(parsed.startUrl ? { startUrl: parsed.startUrl } : {}),
      ...(parsed.region ? { region: parsed.region } : {}),
      state: "starting",
      process: child,
      terminal: false,
      exited: false,
      exitPromise,
      resolveExit,
      outputBuffer: "",
      readyResolvers: [],
      stashedSqlite,
      previousActiveSlotId,
    };
    this.#activeLogin = login;

    const notifyReady = () => {
      const resolvers = login.readyResolvers.splice(0);
      for (const resolve of resolvers) resolve();
    };

    const onChunk = (chunk: Buffer | string) => {
      if (this.#disposed || this.#activeLogin !== login || login.terminal) return;
      login.outputBuffer = `${login.outputBuffer}${chunk.toString()}`.slice(-16_384);
      const info = parseKiroDeviceOutput(login.outputBuffer);
      if (info.verificationUri) login.verificationUri = info.verificationUri;
      if (info.userCode) login.userCode = info.userCode;
      if (login.state === "starting" && (login.verificationUri || login.userCode)) {
        login.state = "waiting";
      }
      if (login.verificationUri && login.userCode) {
        notifyReady();
      }
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    child.on("error", (error) => {
      login.exited = true;
      login.resolveExit();
      if (login.timeout) clearTimeout(login.timeout);
      login.process = undefined;
      if (this.#disposed || this.#activeLogin !== login || login.terminal) return;
      login.terminal = true;
      void this.#restoreStashedSqlite(login).finally(() => {
        if (this.#disposed || this.#activeLogin !== login) {
          notifyReady();
          return;
        }
        login.state = "failed";
        login.error = sanitizeKiroError(error.message, "Failed to launch Kiro CLI login");
        notifyReady();
      });
    });

    child.on("exit", (code) => {
      login.exited = true;
      login.resolveExit();
      if (login.timeout) clearTimeout(login.timeout);
      login.process = undefined;
      if (this.#disposed || this.#activeLogin !== login || login.terminal) return;
      login.terminal = true;
      if (code === 0) {
        void this.#finalizeDeviceLogin(login, executable, loginEnv).finally(() => notifyReady());
      } else {
        void this.#restoreStashedSqlite(login).finally(() => {
          if (this.#disposed || this.#activeLogin !== login) {
            notifyReady();
            return;
          }
          login.state = "failed";
          login.error = sanitizeKiroError(
            login.outputBuffer,
            `Kiro login exited with status ${code ?? "unknown"}`,
          );
          notifyReady();
        });
      }
    });

    login.timeout = setTimeout(() => {
      if (this.#disposed || this.#activeLogin !== login || login.terminal) {
        return;
      }
      login.terminal = true;
      login.state = "failed";
      login.error = "Kiro device login timed out";
      void this.#stopLoginProcessAndWait(login)
        .then(() => this.#restoreStashedSqlite(login))
        .finally(() => {
          notifyReady();
        });
    }, this.#loginTimeoutMs);
    login.timeout.unref?.();

    if (this.#initialWaitMs > 0) {
      await new Promise<void>((resolve) => {
        if (
          (login.verificationUri && login.userCode) ||
          login.state === "succeeded" ||
          login.state === "failed"
        ) {
          resolve();
          return;
        }
        const timer = setTimeout(() => resolve(), this.#initialWaitMs);
        timer.unref?.();
        login.readyResolvers.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    return this.#buildStatus();
  }

  async #finalizeDeviceLogin(
    login: ActiveKiroLogin,
    executable: string,
    loginEnv: NodeJS.ProcessEnv,
  ): Promise<void> {
    if (this.#disposed || this.#activeLogin !== login) return;
    try {
      const sqliteFile = this.#sqlitePath(loginEnv);
      const bundle = await readSqliteBundle(sqliteFile);
      if (this.#disposed || this.#activeLogin !== login) return;

      let identity: KiroWhoamiIdentity = { authenticated: false };
      try {
        const whoami = await this.queryWhoami(loginEnv, executable);
        if (this.#disposed || this.#activeLogin !== login) return;
        if (whoami) {
          identity = whoami;
        }
      } catch {
        if (this.#disposed || this.#activeLogin !== login) return;
        // Best-effort metadata lookup.
      }

      if (this.#store && bundle) {
        const defaultLabel =
          login.accountType === "pro"
            ? "Kiro Pro"
            : login.accountType === "google"
              ? "Kiro (Google)"
              : login.accountType === "github"
                ? "Kiro (GitHub)"
                : "Kiro (Builder ID)";
        const extra: Record<string, string> = {
          accountType: login.accountType,
          ...(login.region ? { region: login.region } : {}),
          ...(login.startUrl ? { startUrl: login.startUrl } : {}),
        };
        await this.#store.withLock(async () => {
          if (this.#disposed || this.#activeLogin !== login) return;
          const index = await this.#store!.readIndex();
          if (this.#disposed || this.#activeLogin !== login) return;

          let matched = identity.email
            ? index.slots.find(
                (slot) =>
                  slot.authKind === "device-code" &&
                  slot.email?.toLowerCase() === identity.email!.toLowerCase(),
              )
            : undefined;
          if (!matched && !login.addAsNewSlot) {
            const candidateActiveId = login.previousActiveSlotId ?? index.activeSlotId;
            const activeSlot = candidateActiveId
              ? index.slots.find(
                  (slot) => slot.id === candidateActiveId && slot.authKind === "device-code",
                )
              : undefined;
            if (activeSlot && (!identity.email || !activeSlot.email)) {
              matched = activeSlot;
            }
          }

          const slotId = matched?.id ?? `kiro-${randomUUID().slice(0, 8)}`;
          await this.#store!.writeSlotFiles(slotId, bundle as AuthSlotFileBundle);
          if (this.#disposed || this.#activeLogin !== login) return;

          const resolvedEmail = identity.email ?? matched?.email;
          const slotRecord = {
            ...(matched ?? {}),
            id: slotId,
            label: identity.label ?? matched?.label ?? defaultLabel,
            ...(resolvedEmail ? { email: resolvedEmail } : {}),
            provider: login.accountType,
            authKind: "device-code" as const,
            updatedAt: this.#now().toISOString(),
            extra,
          };
          const pos = index.slots.findIndex((entry) => entry.id === slotId);
          if (pos >= 0) {
            index.slots[pos] = slotRecord;
          } else {
            index.slots.push(slotRecord);
          }
          index.activeSlotId = slotId;
          await this.#store!.writeIndex(index);
        });
        if (this.#disposed || this.#activeLogin !== login) return;
      }

      if (this.#disposed || this.#activeLogin !== login) return;
      this.#activeEnvOverride = { KIRO_API_KEY: undefined };
      login.state = "succeeded";
      this.#onAuthChanged();
    } catch (error) {
      if (this.#disposed || this.#activeLogin !== login) return;
      await this.#restoreStashedSqlite(login);
      if (this.#disposed || this.#activeLogin !== login) return;
      login.state = "failed";
      login.error = sanitizeKiroError(
        error instanceof Error ? error.message : String(error),
        "Failed to save Kiro login snapshot",
      );
    }
  }

  async #restoreStashedSqlite(login: ActiveKiroLogin): Promise<void> {
    if (!login.restorePromise) {
      login.restorePromise = (async () => {
        if (login.stashedSqlite) {
          const sqliteFile = this.#sqlitePath(this.effectiveEnvironment());
          await installSqliteBundle(sqliteFile, login.stashedSqlite, this.#now().getTime()).catch(
            () => undefined,
          );
        }
        if (login.previousActiveSlotId && this.#store) {
          await this.#store.setActiveSlot(login.previousActiveSlotId).catch(() => undefined);
        }
      })();
    }
    await login.restorePromise;
  }

  async #handleLoginStatus(loginId: string): Promise<HarnessAuthStatus> {
    const login = this.#activeLogin;
    if (login && login.loginId !== loginId) {
      throw new Error("No matching active Kiro login session");
    }
    const status = await this.#buildStatus();
    const reported = status.activeLogin;
    if (
      login &&
      this.#activeLogin === login &&
      reported?.loginId === login.loginId &&
      (reported.state === "succeeded" || reported.state === "failed")
    ) {
      const finished = login;
      setImmediate(() => {
        if (this.#activeLogin === finished) {
          this.#activeLogin = undefined;
        }
      });
    }
    return status;
  }

  async #handleLoginCancel(loginId: string): Promise<HarnessAuthStatus> {
    if (this.#activeLogin && this.#activeLogin.loginId === loginId) {
      const cancelled = this.#activeLogin;
      cancelled.terminal = true;
      this.#activeLogin = undefined;
      await this.#stopLoginProcessAndWait(cancelled);
      await this.#restoreStashedSqlite(cancelled);
    }
    return this.#buildStatus();
  }

  async #handleSwitchAccount(accountId: string, force = false): Promise<HarnessAuthStatus> {
    if (!this.#store) {
      throw new Error("Auth slot storage is unavailable on this Host");
    }
    await this.#cancelExistingLoginAndRestore();

    const initialIndex = await this.#store.readIndex();
    const targetExists = initialIndex.slots.some((entry) => entry.id === accountId);
    if (!targetExists) {
      throw new Error(`Kiro account slot '${accountId}' does not exist`);
    }
    if (initialIndex.activeSlotId === accountId) {
      return this.#buildStatus();
    }

    const sqliteFile = this.#sqlitePath(this.effectiveEnvironment());
    await this.#assertSafeToMutateSqlite(sqliteFile, { force });

    await this.#store.withLock(async () => {
      const latestIndex = await this.#store!.readIndex();
      if (!latestIndex.slots.some((entry) => entry.id === accountId)) {
        throw new Error(`Kiro account slot '${accountId}' does not exist`);
      }
      if (latestIndex.activeSlotId === accountId) return;
      const activeSlot = latestIndex.activeSlotId
        ? latestIndex.slots.find((entry) => entry.id === latestIndex.activeSlotId)
        : undefined;
      if (!activeSlot || activeSlot.authKind !== "device-code") {
        const liveBundle = await readSqliteBundle(sqliteFile);
        if (
          liveBundle &&
          hasLiveKiroSqliteCredentials(await inspectKiroSqliteCredentials(sqliteFile))
        ) {
          await this.#preserveLiveSqliteUnlocked(liveBundle);
        }
      }
    });

    await this.#store.saveBeforeSwitch<KiroSlotPayload>({
      targetSlotId: accountId,
      captureCurrent: async () => {
        const latestIndex = await this.#store!.readIndex();
        const previousSlot = latestIndex.activeSlotId
          ? latestIndex.slots.find((entry) => entry.id === latestIndex.activeSlotId)
          : undefined;
        if (!previousSlot || previousSlot.authKind !== "device-code") return null;
        const bundle = await readSqliteBundle(sqliteFile);
        if (!bundle) return null;
        if (!hasLiveKiroSqliteCredentials(await inspectKiroSqliteCredentials(sqliteFile))) {
          return null;
        }
        return { kind: "sqlite", files: bundle };
      },
      saveSlotPayload: async (slotId, payload) => {
        if (payload.kind === "sqlite") {
          await this.#store!.writeSlotFiles(slotId, payload.files as AuthSlotFileBundle);
        }
      },
      loadSlotPayload: async (slotId) => {
        const latestIndex = await this.#store!.readIndex();
        const target = latestIndex.slots.find((entry) => entry.id === slotId);
        if (!target) {
          throw new Error(`Kiro account slot '${slotId}' does not exist`);
        }
        if (target.authKind === "api-key") {
          const parsed = await this.#store!.readSlotJson<KiroApiKeyPayload>(slotId);
          if (typeof parsed.apiKey !== "string" || !parsed.apiKey.trim()) {
            throw new Error(`Kiro API key slot '${slotId}' is missing its key`);
          }
          return { kind: "api-key", apiKey: parsed.apiKey.trim() };
        }
        const files = await this.#store!.readSlotFiles(slotId);
        if (!files[SQLITE_MAIN_FILE]) {
          throw new Error(`Kiro SQLite slot '${slotId}' is missing ${SQLITE_MAIN_FILE}`);
        }
        return { kind: "sqlite", files };
      },
      installTarget: async (payload) => {
        if (payload.kind === "api-key") {
          // Local SQLite credentials take precedence over KIRO_API_KEY; clear auth_kv after save-before-switch.
          await clearOrRemoveLiveSqlite(sqliteFile);
          this.#activeEnvOverride = { KIRO_API_KEY: payload.apiKey };
        } else {
          await installSqliteBundle(sqliteFile, payload.files, this.#now().getTime());
          this.#activeEnvOverride = { KIRO_API_KEY: undefined };
        }
      },
    });

    this.#onAuthChanged();
    return this.#buildStatus();
  }

  async #handleLogout(accountId?: string, force = false): Promise<HarnessAuthStatus> {
    if (accountId !== undefined) {
      const index = this.#store ? await this.#store.readIndex() : undefined;
      if (accountId !== index?.activeSlotId) {
        if (this.#store && index?.slots.some((slot) => slot.id === accountId)) {
          await this.#store.deleteSlot(accountId);
          this.#onAuthChanged();
        }
        return this.#buildStatus();
      }
    }

    if (this.#activeLogin) {
      const cancelled = this.#activeLogin;
      cancelled.terminal = true;
      this.#activeLogin = undefined;
      await this.#stopLoginProcessAndWait(cancelled);
    }
    const env = this.effectiveEnvironment();
    const sqliteFile = this.#sqlitePath(env);

    if (this.#store) {
      const index = await this.#store.readIndex();
      const activeSlot = index.activeSlotId
        ? index.slots.find((slot) => slot.id === index.activeSlotId)
        : undefined;
      if (activeSlot) {
        if (activeSlot.authKind === "api-key") {
          await this.#store.deleteSlot(activeSlot.id);
          this.#activeEnvOverride = { KIRO_API_KEY: undefined };
          this.#onAuthChanged();
          return this.#buildStatus();
        }
        await this.#assertSafeToMutateSqlite(sqliteFile, { force });
        await this.#runNativeLogout(env);
        await clearOrRemoveLiveSqlite(sqliteFile);
        await this.#store.deleteSlot(activeSlot.id);
        this.#activeEnvOverride = { KIRO_API_KEY: undefined };
        this.#onAuthChanged();
        return this.#buildStatus();
      }
    }

    await this.#assertSafeToMutateSqlite(sqliteFile, { force });
    await this.#runNativeLogout(env);
    await clearOrRemoveLiveSqlite(sqliteFile);
    this.#activeEnvOverride = { KIRO_API_KEY: undefined };
    this.#onAuthChanged();
    return this.#buildStatus();
  }

  async #runNativeLogout(environment: NodeJS.ProcessEnv): Promise<void> {
    try {
      const executable = this.#resolveKiroCommand(environment);
      await this.#runCommand(executable, ["logout"], environment, COMMAND_TIMEOUT_MS);
    } catch {
      // Best-effort native logout when kiro-cli is absent or already logged out.
    }
  }

  async #stopLoginProcessAndWait(login: ActiveKiroLogin): Promise<void> {
    if (login.timeout) clearTimeout(login.timeout);
    const proc = login.process;
    login.process = undefined;
    if (!proc || login.exited) return;

    try {
      proc.kill("SIGTERM");
    } catch {
      // Already exited.
    }

    const waitForExit = (ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        if (login.exited) {
          resolve();
          return;
        }
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, ms);
        timer.unref?.();
        void login.exitPromise.then(done);
      });

    await waitForExit(this.#killGraceMs);
    if (!login.exited) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      await waitForExit(Math.min(this.#killGraceMs, 500));
    }
  }
}
