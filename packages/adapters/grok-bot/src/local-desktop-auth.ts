// SPDX-License-Identifier: LGPL-3.0-only

import { execFile } from "node:child_process";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  extractAccountHandleFromJwt,
  parseSandTokens,
  type GrokSandTokens,
} from "./auth-tokens.js";

const execFileAsync = promisify(execFile);

export const GROK_BOT_DESKTOP_SECRETS_FILE = "sand-secrets.json";
export const GROK_BOT_DESKTOP_LOCAL_STATE_FILE = "Local State";
export const DEFAULT_KEYCHAIN_TIMEOUT_MS = 60_000;
export const MACOS_KEYCHAIN_SERVICES = [
  "Grok Bot Safe Storage",
  "Grok Bot",
  "Sand Safe Storage",
] as const;

const PBKDF2_SALT = "saltysalt";
const PBKDF2_KEY_LEN = 16;
const AES_CBC_IV = Buffer.alloc(16, 0x20);
const V10_PREFIX = Buffer.from("v10", "ascii");
const V11_PREFIX = Buffer.from("v11", "ascii");
const DPAPI_PREFIX = Buffer.from("DPAPI", "ascii");

export type SafeStoragePasswordReader = (platform: NodeJS.Platform) => Promise<string | undefined>;
export type WindowsDpapiBytesDecryptor = (ciphertext: Buffer) => Promise<Buffer | undefined>;

export interface LocalDesktopDiscoveryOptions {
  readonly desktopAppDataDir?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly keychainTimeoutMs?: number | undefined;
  /** On macOS, Keychain reads are skipped unless this is explicitly true (interactive consent). */
  readonly allowKeychainPrompt?: boolean | undefined;
  readonly readSafeStoragePassword?: SafeStoragePasswordReader | undefined;
  readonly decryptWindowsDpapiBytes?: WindowsDpapiBytesDecryptor | undefined;
}

export interface LocalDesktopCredential {
  readonly tokens: GrokSandTokens;
  readonly desktopMachineId?: string | undefined;
  readonly profileEmail?: string | undefined;
}

export type LocalDesktopDiscoveryFailureReason =
  | "missing"
  | "keychainDeferred"
  | "keychainDenied"
  | "keychainTimeout"
  | "decryptFailed"
  | "invalidFormat";

export type LocalDesktopDiscoveryResult =
  | { readonly ok: true; readonly credential: LocalDesktopCredential }
  | { readonly ok: false; readonly reason: LocalDesktopDiscoveryFailureReason };

export function defaultDesktopAppDataDir(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Grok Bot");
  }
  if (platform === "win32") {
    const appData = env["APPDATA"]?.trim() || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Grok Bot");
  }
  const xdgConfig = env["XDG_CONFIG_HOME"]?.trim() || path.join(os.homedir(), ".config");
  return path.join(xdgConfig, "Grok Bot");
}

function hasElectronVersionPrefix(buf: Buffer): boolean {
  if (buf.length <= 3) return false;
  const prefix = buf.subarray(0, 3);
  return prefix.equals(V10_PREFIX) || prefix.equals(V11_PREFIX);
}

/** Decode a persisted safeStorage blob (base64, hex, or Buffer JSON) into raw bytes. */
export function decodePersistedCiphertext(value: unknown): Buffer | null {
  if (Buffer.isBuffer(value)) return value.length > 0 ? value : null;
  if (value instanceof Uint8Array) return value.byteLength > 0 ? Buffer.from(value) : null;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    if (rec["type"] === "Buffer" && Array.isArray(rec["data"])) {
      const nums = rec["data"].filter((n): n is number => typeof n === "number");
      if (nums.length === rec["data"].length && nums.length > 0) return Buffer.from(nums);
    }
    return null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^[0-9a-f]+$/iu.test(trimmed) && trimmed.length >= 32 && trimmed.length % 2 === 0) {
    const hexBuf = Buffer.from(trimmed, "hex");
    if (hasElectronVersionPrefix(hexBuf)) return hexBuf;
  }
  if (/^[A-Za-z0-9+/=_-]+$/u.test(trimmed)) {
    try {
      const b64 = Buffer.from(trimmed, "base64");
      return b64.length > 0 ? b64 : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Decrypt macOS/Linux Electron `safeStorage` `v10`/`v11` AES-128-CBC ciphertext via PBKDF2-SHA1. */
export function decryptElectronSafeStorageV10(
  ciphertext: Buffer,
  password: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!hasElectronVersionPrefix(ciphertext)) return null;
  const isV10 = ciphertext.subarray(0, 3).equals(V10_PREFIX);
  const encrypted = ciphertext.subarray(3);
  if (encrypted.length === 0 || encrypted.length % 16 !== 0) return null;
  const iterations = platform === "darwin" ? 1003 : 1;
  const effectivePassword = platform === "linux" && isV10 ? "peanuts" : password;
  const key = pbkdf2Sync(effectivePassword, PBKDF2_SALT, iterations, PBKDF2_KEY_LEN, "sha1");
  try {
    const decipher = createDecipheriv("aes-128-cbc", key, AES_CBC_IV);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** Decrypt Windows Electron `safeStorage` `v10`/`v11` AES-256-GCM ciphertext (`v10` + 12B IV + data + 16B tag). */
export function decryptWindowsElectronSafeStorageV10(
  ciphertext: Buffer,
  masterKey: Buffer,
): string | null {
  if (!hasElectronVersionPrefix(ciphertext) || masterKey.length !== 32) return null;
  if (ciphertext.length < 3 + 12 + 16) return null;
  const iv = ciphertext.subarray(3, 15);
  const authTag = ciphertext.subarray(ciphertext.length - 16);
  const encrypted = ciphertext.subarray(15, ciphertext.length - 16);
  try {
    const decipher = createDecipheriv("aes-256-gcm", masterKey, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

type PasswordReadResult =
  | { readonly ok: true; readonly password: string }
  | { readonly ok: false; readonly reason: "keychainDenied" | "keychainTimeout" };

function isExecTimeoutError(error: unknown): boolean {
  const rec = error as { killed?: boolean; signal?: string; code?: unknown } | null;
  return Boolean(rec && ((rec.killed && rec.signal === "SIGTERM") || rec.code === "ETIMEDOUT"));
}

function isKeychainUserDeniedError(error: unknown): boolean {
  const rec = error as { code?: unknown; stderr?: unknown; message?: unknown } | null;
  if (!rec) return false;
  if (rec.code === 128 || rec.code === 36) return true;
  const text = `${String(rec.stderr ?? "")} ${String(rec.message ?? "")}`;
  return /user canceled|denied|not allowed|errSecAuthFailed|errSecUserCanceled/iu.test(text);
}

async function readOsSafeStoragePassword(
  platform: NodeJS.Platform,
  timeoutMs: number,
): Promise<PasswordReadResult> {
  if (platform !== "darwin" && platform !== "linux") {
    return { ok: false, reason: "keychainDenied" };
  }
  const cmd = platform === "darwin" ? "/usr/bin/security" : "/usr/bin/secret-tool";
  let timedOut = false;
  for (const service of MACOS_KEYCHAIN_SERVICES) {
    const args =
      platform === "darwin"
        ? ["find-generic-password", "-w", "-s", service]
        : ["lookup", "application", service];
    try {
      const { stdout } = await execFileAsync(cmd, args, {
        timeout: timeoutMs,
        maxBuffer: 4096,
        windowsHide: true,
      });
      const trimmed = stdout.replace(/\r?\n$/u, "");
      if (trimmed) return { ok: true, password: trimmed };
    } catch (error) {
      if (isExecTimeoutError(error)) {
        timedOut = true;
        break;
      }
      if (platform === "darwin" && isKeychainUserDeniedError(error)) {
        break;
      }
    }
  }
  if (platform === "linux" && !timedOut) return { ok: true, password: "peanuts" };
  return { ok: false, reason: timedOut ? "keychainTimeout" : "keychainDenied" };
}

async function defaultDecryptWindowsDpapiBytes(
  ciphertext: Buffer,
  timeoutMs: number,
  env: Readonly<Record<string, string | undefined>>,
): Promise<Buffer | undefined> {
  const systemRoot = env["SystemRoot"]?.trim();
  if (!systemRoot || !path.isAbsolute(systemRoot)) return undefined;
  const powershell = path.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    `$bytes = [Convert]::FromBase64String('${ciphertext.toString("base64")}')`,
    "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Write([Convert]::ToBase64String($plain))",
  ].join("\n");
  try {
    const { stdout } = await execFileAsync(
      powershell,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      { timeout: timeoutMs, maxBuffer: 128 * 1024, windowsHide: true },
    );
    const trimmed = stdout.trim();
    return trimmed ? Buffer.from(trimmed, "base64") : undefined;
  } catch {
    return undefined;
  }
}

async function readWindowsMasterKey(
  dir: string,
  decryptDpapi: WindowsDpapiBytesDecryptor,
): Promise<Buffer | null> {
  const localStatePath = path.join(dir, GROK_BOT_DESKTOP_LOCAL_STATE_FILE);
  try {
    const stats = await lstat(localStatePath);
    if (stats.isSymbolicLink() || !stats.isFile() || stats.size > 4 * 1024 * 1024) return null;
    const root = parseJsonObject(await readFile(localStatePath, "utf8"));
    const osCrypt = asObj(root?.["os_crypt"]);
    const encodedKey =
      typeof osCrypt?.["encrypted_key"] === "string" ? osCrypt["encrypted_key"] : "";
    if (!encodedKey) return null;
    const keyBytes = Buffer.from(encodedKey, "base64");
    if (keyBytes.length <= DPAPI_PREFIX.length || !keyBytes.subarray(0, 5).equals(DPAPI_PREFIX)) {
      return null;
    }
    const masterKey = await decryptDpapi(keyBytes.subarray(5));
    return masterKey && masterKey.length === 32 ? masterKey : null;
  } catch {
    return null;
  }
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    return asObj(JSON.parse(text));
  } catch {
    return null;
  }
}

function looksLikePlainSecret(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("eyJ") && trimmed.split(".").length === 3) return true;
  return trimmed.startsWith("{") && trimmed.endsWith("}") && parseJsonObject(trimmed) !== null;
}

/**
 * Structured best-effort discovery of local Grok Bot Desktop `sand-secrets.json`.
 * Never prompts macOS Keychain unless `allowKeychainPrompt: true`.
 */
export async function discoverLocalDesktopCredential(
  options: LocalDesktopDiscoveryOptions = {},
): Promise<LocalDesktopDiscoveryResult> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const timeoutMs = options.keychainTimeoutMs ?? DEFAULT_KEYCHAIN_TIMEOUT_MS;
  const dir = options.desktopAppDataDir ?? defaultDesktopAppDataDir(platform, env);
  const secretsPath = path.join(dir, GROK_BOT_DESKTOP_SECRETS_FILE);

  let parsedRoot: Record<string, unknown> | null;
  try {
    const stats = await lstat(secretsPath);
    if (stats.isSymbolicLink() || !stats.isFile() || stats.size > 1024 * 1024) {
      return { ok: false, reason: "missing" };
    }
    parsedRoot = parseJsonObject(await readFile(secretsPath, "utf8"));
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (!parsedRoot) return { ok: false, reason: "invalidFormat" };

  let failureReason: LocalDesktopDiscoveryFailureReason | undefined;
  let passwordPromise: Promise<PasswordReadResult> | undefined;
  let windowsMasterKeyPromise: Promise<Buffer | null> | undefined;

  const decryptDpapi: WindowsDpapiBytesDecryptor =
    options.decryptWindowsDpapiBytes ??
    ((buf: Buffer) => defaultDecryptWindowsDpapiBytes(buf, timeoutMs, env));

  const loadPassword = (): Promise<PasswordReadResult> => {
    if (!passwordPromise) {
      if (options.readSafeStoragePassword) {
        passwordPromise = options
          .readSafeStoragePassword(platform)
          .then((password): PasswordReadResult =>
            password ? { ok: true, password } : { ok: false, reason: "keychainDenied" },
          )
          .catch((error): PasswordReadResult => ({
            ok: false,
            reason: isExecTimeoutError(error) ? "keychainTimeout" : "keychainDenied",
          }));
      } else {
        passwordPromise = readOsSafeStoragePassword(platform, timeoutMs);
      }
    }
    return passwordPromise;
  };

  const loadWindowsMasterKey = (): Promise<Buffer | null> => {
    windowsMasterKeyPromise ??= readWindowsMasterKey(dir, decryptDpapi);
    return windowsMasterKeyPromise;
  };

  const decryptField = async (raw: unknown): Promise<string | undefined> => {
    if (typeof raw === "string" && looksLikePlainSecret(raw)) return raw.trim();
    const bytes = decodePersistedCiphertext(raw);
    if (!bytes) return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;

    if (platform === "win32") {
      if (hasElectronVersionPrefix(bytes)) {
        const masterKey = await loadWindowsMasterKey();
        if (!masterKey) {
          failureReason ??= "decryptFailed";
          return undefined;
        }
        const plain = decryptWindowsElectronSafeStorageV10(bytes, masterKey);
        if (plain === null) failureReason ??= "decryptFailed";
        return plain ?? undefined;
      }
      const plainBytes = await decryptDpapi(bytes).catch(() => undefined);
      if (!plainBytes) {
        failureReason ??= "decryptFailed";
        return undefined;
      }
      return plainBytes.toString("utf8");
    }

    if (hasElectronVersionPrefix(bytes)) {
      if (platform === "darwin" && options.allowKeychainPrompt !== true) {
        failureReason ??= "keychainDeferred";
        return undefined;
      }
      const isLinuxV10 = platform === "linux" && bytes.subarray(0, 3).equals(V10_PREFIX);
      let password = "";
      if (!isLinuxV10) {
        const pwRes = await loadPassword();
        if (!pwRes.ok) {
          failureReason ??= pwRes.reason;
          return undefined;
        }
        password = pwRes.password;
      }
      const plain = decryptElectronSafeStorageV10(bytes, password, platform);
      if (plain === null) failureReason ??= "decryptFailed";
      return plain ?? undefined;
    }

    return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
  };

  const rawAccounts = parsedRoot["cursor-accounts"];
  let accountsObj = asObj(rawAccounts);
  if (!accountsObj && typeof rawAccounts === "string") {
    accountsObj = parseJsonObject((await decryptField(rawAccounts)) ?? rawAccounts);
  }

  let record: Record<string, unknown> = parsedRoot;
  const accountsMap = asObj(accountsObj?.["accounts"]);
  if (accountsMap) {
    const activeKey = typeof accountsObj?.["active"] === "string" ? accountsObj["active"] : "";
    const activeEntry =
      (activeKey ? asObj(accountsMap[activeKey]) : null) ??
      Object.values(accountsMap)
        .map(asObj)
        .find((item): item is Record<string, unknown> => Boolean(item));
    if (activeEntry) record = activeEntry;
  }

  const rawAccess =
    record["cursor-access-token"] ??
    record["accessToken"] ??
    record["access_token"] ??
    record["xai-access-token"] ??
    record["xaiAccessToken"] ??
    record["tokens"];
  const decryptedAccess = rawAccess !== undefined ? await decryptField(rawAccess) : undefined;
  let tokens: GrokSandTokens | null = decryptedAccess?.startsWith("{")
    ? parseSandTokens(parseJsonObject(decryptedAccess))
    : null;

  const rawRefresh =
    record["cursor-refresh-token"] ??
    record["refreshToken"] ??
    record["refresh_token"] ??
    record["xai-refresh-token"] ??
    record["xaiRefreshToken"];
  const decryptedRefresh = rawRefresh !== undefined ? await decryptField(rawRefresh) : undefined;

  const rawProfile = record["cursor-account-profile"] ?? record["profile"];
  const profileStr = rawProfile !== undefined ? await decryptField(rawProfile) : undefined;
  const profileObj = profileStr ? parseJsonObject(profileStr) : null;

  if (!tokens && decryptedAccess) {
    const xaiIssuer =
      (typeof record["xaiIssuer"] === "string" ? record["xaiIssuer"] : undefined) ??
      (typeof profileObj?.["xaiIssuer"] === "string" ? profileObj["xaiIssuer"] : undefined);
    const isXai = Boolean(record["xai-access-token"] || record["xaiAccessToken"] || xaiIssuer);
    const selectedTeamId =
      (typeof record["selectedTeamId"] === "string" ? record["selectedTeamId"] : undefined) ??
      (typeof profileObj?.["selectedTeamId"] === "string"
        ? profileObj["selectedTeamId"]
        : typeof profileObj?.["teamId"] === "string"
          ? profileObj["teamId"]
          : undefined);
    tokens = parseSandTokens({
      ...(isXai ? { xaiAccessToken: decryptedAccess } : { accessToken: decryptedAccess }),
      ...(decryptedRefresh ? { refreshToken: decryptedRefresh } : {}),
      ...(selectedTeamId ? { selectedTeamId } : {}),
      ...(xaiIssuer ? { xaiIssuer } : {}),
      authId:
        (typeof profileObj?.["email"] === "string" ? profileObj["email"] : undefined) ??
        extractAccountHandleFromJwt(decryptedAccess),
    });
  } else if (!tokens) {
    tokens = parseSandTokens(record);
  }
  if (!tokens?.accessToken) {
    return { ok: false, reason: failureReason ?? "invalidFormat" };
  }

  const rawMid =
    parsedRoot["cursor-machine-id"] !== undefined
      ? await decryptField(parsedRoot["cursor-machine-id"])
      : undefined;
  const desktopMachineId =
    rawMid && /^[0-9a-zA-Z_-]{8,128}$/u.test(rawMid.trim()) ? rawMid.trim() : undefined;
  const profileEmail =
    typeof profileObj?.["email"] === "string" && profileObj["email"].includes("@")
      ? profileObj["email"].trim()
      : undefined;

  return {
    ok: true,
    credential: {
      tokens,
      ...(desktopMachineId ? { desktopMachineId } : {}),
      ...(profileEmail ? { profileEmail } : {}),
    },
  };
}

/** Convenience wrapper returning the discovered credential or `null`. */
export async function tryDiscoverLocalDesktopCredential(
  options: LocalDesktopDiscoveryOptions = {},
): Promise<LocalDesktopCredential | null> {
  const result = await discoverLocalDesktopCredential(options);
  return result.ok ? result.credential : null;
}
