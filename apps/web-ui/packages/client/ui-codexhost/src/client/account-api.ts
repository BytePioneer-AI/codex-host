/**
 * Browser RPC client for `codexhost/account/*` and `codexhost/sync/*` methods.
 *
 * Uses the same `POST api/<method>` `client-request` envelope as other
 * `ui-codexhost` RPC modules and degrades gracefully when connected to an older
 * server that has not registered these endpoints yet.
 */
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";

export const ACCOUNT_STATUS_METHOD = "codexhost/account/status";
export const ACCOUNT_LOGIN_START_METHOD = "codexhost/account/loginStart";
export const ACCOUNT_LOGIN_CANCEL_METHOD = "codexhost/account/loginCancel";
export const ACCOUNT_LOGOUT_METHOD = "codexhost/account/logout";
export const ACCOUNT_DELETE_METHOD = "codexhost/account/delete";
export const SYNC_STATUS_METHOD = "codexhost/sync/status";
export const SYNC_SET_CONFIG_METHOD = "codexhost/sync/setConfig";
export const SYNC_RUN_NOW_METHOD = "codexhost/sync/runNow";

export type AccountAuthState = "signed-out" | "signing-in" | "signed-in";

export type AccountOAuthProvider = "github" | "apple" | "google" | (string & {});

export interface AccountUserProfile {
  readonly id: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly email: string | null;
  readonly tier: string;
  readonly providers: readonly AccountOAuthProvider[];
}

export interface PendingDeviceCode {
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete: string;
  readonly expiresAt: number;
  readonly intervalSec?: number | undefined;
}

export interface AccountStatus {
  readonly supported: boolean;
  readonly configured: boolean;
  readonly serviceUrl: string;
  readonly state: AccountAuthState;
  readonly user: AccountUserProfile | null;
  readonly pendingDeviceCode: PendingDeviceCode | null;
  readonly lastError: string | null;
}

export interface AccountLoginStartResult {
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete: string;
  readonly expiresAt: number;
  readonly intervalSec?: number | undefined;
}

export interface SyncDomainsConfig {
  readonly roles: boolean;
  readonly preferences: boolean;
  readonly skills: boolean;
}

export interface SyncStorageUsage {
  readonly usedBytes: number;
  readonly quotaBytes: number;
}

export type SyncBackendKind = "official" | "r2" | (string & {});

export interface SyncStatus {
  readonly supported: boolean;
  readonly enabled: boolean;
  readonly backend: SyncBackendKind;
  readonly domains: SyncDomainsConfig;
  readonly syncing: boolean;
  readonly lastSyncedAt: number | null;
  readonly lastError: string | null;
  readonly usage: SyncStorageUsage | null;
}

export interface SyncSetConfigParams {
  readonly enabled?: boolean | undefined;
  readonly domains?: Partial<SyncDomainsConfig> | undefined;
}

export interface AccountRpcCallOptions {
  readonly signal?: AbortSignal | undefined;
}

export type AccountRpcTransport = <T>(
  method: string,
  args: Record<string, unknown>,
  options?: AccountRpcCallOptions,
) => Promise<T>;

export class AccountApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly httpStatus?: number | undefined,
    readonly jsonRpcCode?: number | undefined,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "AccountApiError";
  }
}

const UNSUPPORTED_MESSAGE_RE =
  /method not found|unknown method|unsupported method|method is not available|no handler for|-32601|not implemented/iu;

const UNSUPPORTED_CODES = new Set([
  "gateway/not-found",
  "host/method-unavailable",
  "method_not_found",
  "method_unavailable",
  "not_found",
  "-32601",
]);

/** Detect errors returned by older servers that have not registered account/sync RPCs. */
export function isAccountRpcUnsupportedError(error: unknown): boolean {
  if (error instanceof AccountApiError) {
    if (error.jsonRpcCode === -32601) return true;
    if (error.httpStatus === 404 || error.httpStatus === 501) return true;
    if (UNSUPPORTED_CODES.has(error.code)) return true;
    if (UNSUPPORTED_MESSAGE_RE.test(error.message)) return true;
  }
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    if (record.name === "RendererMethodUnavailableError") return true;
    const code = record.code ?? record.jsonRpcCode;
    if (code === -32601 || (typeof code === "string" && UNSUPPORTED_CODES.has(code))) {
      return true;
    }
    if (typeof record.message === "string" && UNSUPPORTED_MESSAGE_RE.test(record.message)) {
      return true;
    }
  }
  return false;
}

export const DEFAULT_SYNC_DOMAINS: SyncDomainsConfig = {
  roles: true,
  preferences: true,
  skills: false,
};

export function createUnsupportedAccountStatus(): AccountStatus {
  return {
    supported: false,
    configured: false,
    serviceUrl: "",
    state: "signed-out",
    user: null,
    pendingDeviceCode: null,
    lastError: null,
  };
}

export function createUnsupportedSyncStatus(): SyncStatus {
  return {
    supported: false,
    enabled: false,
    backend: "official",
    domains: { ...DEFAULT_SYNC_DOMAINS },
    syncing: false,
    lastSyncedAt: null,
    lastError: null,
    usage: null,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1_000_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function readNonNegativeNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  return null;
}

export function normalizeAccountUser(raw: unknown): AccountUserProfile | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  const id = readString(rec.id);
  const displayName =
    readString(rec.displayName) ?? readString(rec.name) ?? readString(rec.email) ?? id;
  if (id === null && displayName === null) return null;
  const email = readString(rec.email);
  const avatarUrl = readString(rec.avatarUrl);
  const tier = readString(rec.tier) ?? "free";
  const seenProviders = new Set<string>();
  const providers: AccountOAuthProvider[] = [];
  if (Array.isArray(rec.providers)) {
    for (const item of rec.providers) {
      const normalized = readString(item)?.toLowerCase();
      if (normalized && !seenProviders.has(normalized)) {
        seenProviders.add(normalized);
        providers.push(normalized);
      }
    }
  }
  return {
    id: id ?? displayName ?? "",
    displayName: displayName ?? id ?? "",
    avatarUrl,
    email,
    tier,
    providers,
  };
}

export function normalizePendingDeviceCode(
  raw: unknown,
  nowMs = Date.now(),
): PendingDeviceCode | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  const userCode = readString(rec.userCode);
  const verificationUri = readString(rec.verificationUri);
  const verificationUriComplete = readString(rec.verificationUriComplete) ?? verificationUri;
  if (userCode === null || verificationUriComplete === null) return null;
  const directExpiresAt = readTimestampMs(rec.expiresAt);
  const expiresInSec = readNonNegativeNumber(rec.expiresIn);
  const expiresAt =
    directExpiresAt ??
    (expiresInSec !== null && expiresInSec > 0 ? nowMs + Math.round(expiresInSec * 1000) : 0);
  const rawInterval = readNonNegativeNumber(rec.intervalSec ?? rec.interval);
  return {
    userCode,
    verificationUri: verificationUri ?? verificationUriComplete,
    verificationUriComplete,
    expiresAt,
    ...(rawInterval !== null && rawInterval > 0 ? { intervalSec: rawInterval } : {}),
  };
}

export function normalizeAccountStatus(raw: unknown, nowMs = Date.now()): AccountStatus {
  const rec = asRecord(raw);
  if (rec === null) {
    return {
      supported: true,
      configured: false,
      serviceUrl: "",
      state: "signed-out",
      user: null,
      pendingDeviceCode: null,
      lastError: null,
    };
  }
  const user = normalizeAccountUser(rec.user);
  const pendingDeviceCode = normalizePendingDeviceCode(rec.pendingDeviceCode, nowMs);
  let state: AccountAuthState;
  if (rec.state === "signed-in" || rec.state === "signing-in" || rec.state === "signed-out") {
    state = rec.state;
  } else if (user !== null) {
    state = "signed-in";
  } else if (pendingDeviceCode !== null) {
    state = "signing-in";
  } else {
    state = "signed-out";
  }
  return {
    supported: true,
    configured: rec.configured !== false,
    serviceUrl: readString(rec.serviceUrl) ?? "",
    state,
    user: state === "signed-in" ? user : null,
    pendingDeviceCode: state === "signing-in" ? pendingDeviceCode : null,
    lastError: readString(rec.lastError),
  };
}

export function normalizeLoginStartResult(
  raw: unknown,
  nowMs = Date.now(),
): AccountLoginStartResult {
  const direct = normalizePendingDeviceCode(raw, nowMs);
  if (direct !== null) return direct;
  const rec = asRecord(raw);
  const nested = rec ? normalizePendingDeviceCode(rec.pendingDeviceCode, nowMs) : null;
  if (nested !== null) return nested;
  throw new AccountApiError(
    "Invalid login response: missing authorization link or code.",
    "account/invalid-response",
  );
}

export function normalizeSyncUsage(raw: unknown): SyncStorageUsage | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  const usedBytes = readNonNegativeNumber(rec.usedBytes);
  const quotaBytes = readNonNegativeNumber(rec.quotaBytes);
  if (usedBytes === null || quotaBytes === null || quotaBytes <= 0) return null;
  return { usedBytes, quotaBytes };
}

export function normalizeSyncStatus(raw: unknown): SyncStatus {
  const rec = asRecord(raw);
  if (rec === null) {
    return {
      supported: true,
      enabled: false,
      backend: "official",
      domains: { ...DEFAULT_SYNC_DOMAINS },
      syncing: false,
      lastSyncedAt: null,
      lastError: null,
      usage: null,
    };
  }
  const domainsRec = asRecord(rec.domains);
  return {
    supported: true,
    enabled: rec.enabled === true,
    backend: readString(rec.backend) ?? "official",
    domains: {
      roles: typeof domainsRec?.roles === "boolean" ? domainsRec.roles : DEFAULT_SYNC_DOMAINS.roles,
      preferences:
        typeof domainsRec?.preferences === "boolean"
          ? domainsRec.preferences
          : DEFAULT_SYNC_DOMAINS.preferences,
      skills:
        typeof domainsRec?.skills === "boolean" ? domainsRec.skills : DEFAULT_SYNC_DOMAINS.skills,
    },
    syncing: rec.syncing === true,
    lastSyncedAt: readTimestampMs(rec.lastSyncedAt),
    lastError: readString(rec.lastError),
    usage: normalizeSyncUsage(rec.usage),
  };
}

/** Format byte size for cloud configuration storage display (e.g. `0.4 MB`, `20 MB`). */
export function formatSyncBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const KB = 1024;
  const MB = KB * 1024;
  const GB = MB * 1024;
  if (bytes < KB) return `${String(Math.round(bytes))} B`;
  if (bytes < 100 * KB) {
    const kb = bytes / KB;
    return `${kb >= 10 ? String(Math.round(kb)) : kb.toFixed(1).replace(/\.0$/u, "")} KB`;
  }
  if (bytes < GB) {
    const mb = bytes / MB;
    if (mb < 0.1) return `${String(Math.round(bytes / KB))} KB`;
    return `${mb >= 100 ? String(Math.round(mb)) : mb.toFixed(1).replace(/\.0$/u, "")} MB`;
  }
  const gb = bytes / GB;
  return `${gb >= 100 ? String(Math.round(gb)) : gb.toFixed(1).replace(/\.0$/u, "")} GB`;
}

/** Format cloud configuration storage usage pair (e.g. `0.4 MB / 20 MB`). */
export function formatSyncUsage(usage: SyncStorageUsage): string {
  return `${formatSyncBytes(usage.usedBytes)} / ${formatSyncBytes(usage.quotaBytes)}`;
}

/** Return clamped percentage (0..100) for the R2 configuration storage meter. */
export function syncUsagePercent(usage: SyncStorageUsage): number {
  if (
    !Number.isFinite(usage.usedBytes) ||
    !Number.isFinite(usage.quotaBytes) ||
    usage.quotaBytes <= 0
  ) {
    return 0;
  }
  const pct = (usage.usedBytes / usage.quotaBytes) * 100;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

/** Compute 1-2 character avatar fallback initials for a user profile. */
export function accountInitials(displayName: string, email?: string | null): string {
  const source = displayName.trim() || (email?.split("@")[0]?.trim() ?? "");
  if (!source) return "U";
  const first = Array.from(source)[0] ?? "U";
  if (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/u.test(first)) {
    return first;
  }
  const parts = source
    .split(/[\s._-]+/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length >= 2) {
    const a = Array.from(parts[0] ?? "")[0] ?? "";
    const b = Array.from(parts[1] ?? "")[0] ?? "";
    return `${a}${b}`.toUpperCase();
  }
  return Array.from(source).slice(0, 2).join("").toUpperCase();
}

const PROVIDER_LABELS: Record<string, string> = {
  github: "GitHub",
  apple: "Apple",
  google: "Google",
};

/** Resolve display label for an OAuth provider identifier. */
export function providerDisplayName(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  if (!normalized) return "";
  return PROVIDER_LABELS[normalized] ?? normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

async function defaultAccountRpcTransport<T>(
  method: string,
  args: Record<string, unknown>,
  options?: AccountRpcCallOptions,
): Promise<T> {
  options?.signal?.throwIfAborted();
  const response = await fetch(`api/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: randomUUID(),
      method,
      payload: { args },
    }),
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    const fallbackBody = (await response.json().catch(() => null)) as {
      result?: {
        ok?: false;
        error?: { message?: string; code?: string | number; details?: unknown };
      };
      error?: { message?: string; code?: string | number; details?: unknown };
    } | null;
    const errObj = fallbackBody?.result?.error ?? fallbackBody?.error;
    const rawCode = errObj?.code;
    throw new AccountApiError(
      errObj?.message ?? `HTTP ${String(response.status)}`,
      rawCode !== undefined ? String(rawCode) : "http",
      response.status,
      typeof rawCode === "number" ? rawCode : undefined,
      errObj?.details,
    );
  }
  const envelope = (await response.json()) as {
    result?:
      | { ok: true; value: T }
      | {
          ok: false;
          error: {
            message?: string;
            code?: string | number;
            jsonRpcCode?: number;
            details?: unknown;
          };
        };
  };
  if (!envelope.result || !envelope.result.ok) {
    const err = envelope.result && !envelope.result.ok ? envelope.result.error : undefined;
    const rawCode = err?.code;
    const numericCode =
      typeof err?.jsonRpcCode === "number"
        ? err.jsonRpcCode
        : typeof rawCode === "number"
          ? rawCode
          : undefined;
    throw new AccountApiError(
      err?.message ?? "Account request failed",
      rawCode !== undefined ? String(rawCode) : "rpc/failed",
      undefined,
      numericCode,
      err?.details,
    );
  }
  return envelope.result.value;
}

let activeTransport: AccountRpcTransport = defaultAccountRpcTransport;

/** Override RPC transport in unit tests; pass `undefined` to restore default fetch transport. */
export function setAccountRpcTransport(transport: AccountRpcTransport | undefined): void {
  activeTransport = transport ?? defaultAccountRpcTransport;
}

const SYNCED_BROWSER_PREF_NAMESPACES = [
  "ui-theme",
  "locale",
  "ui-chat",
  "ui-conversation",
  "ui-settings",
] as const;

const BROWSER_PREF_STORAGE_PREFIX = "codexhost.web.preferences.v1:";

/** Collect whitelisted per-browser UI preferences from localStorage for cloud sync upload. */
export function collectLocalBrowserPreferences(): Record<string, Record<string, unknown>> {
  if (typeof localStorage === "undefined") return {};
  const result: Record<string, Record<string, unknown>> = {};
  for (const ns of SYNCED_BROWSER_PREF_NAMESPACES) {
    try {
      const raw = localStorage.getItem(`${BROWSER_PREF_STORAGE_PREFIX}${ns}`);
      if (!raw) continue;
      const parsed: unknown = JSON.parse(raw);
      const rec = asRecord(parsed);
      const user = rec ? asRecord(rec.user) : null;
      if (user && Object.keys(user).length > 0) {
        result[ns] = { ...user };
      }
    } catch {
      // Ignore corrupt or unavailable localStorage entries.
    }
  }
  return result;
}

/** Merge cloud-synced browser preferences back into localStorage so other machines reflect updates. */
export function applySyncedBrowserPreferences(raw: unknown): boolean {
  if (typeof localStorage === "undefined") return false;
  const incoming = asRecord(raw);
  if (!incoming) return false;
  let anyChanged = false;
  for (const ns of SYNCED_BROWSER_PREF_NAMESPACES) {
    const incomingUser = asRecord(incoming[ns]);
    if (!incomingUser || Object.keys(incomingUser).length === 0) continue;
    const key = `${BROWSER_PREF_STORAGE_PREFIX}${ns}`;
    try {
      const existingRaw = localStorage.getItem(key);
      const existingRec = existingRaw ? asRecord(JSON.parse(existingRaw)) : null;
      const existingUser = existingRec ? (asRecord(existingRec.user) ?? {}) : {};
      const existingRev =
        existingRec &&
        typeof existingRec.revision === "number" &&
        Number.isSafeInteger(existingRec.revision) &&
        existingRec.revision >= 0
          ? existingRec.revision
          : 0;
      const mergedUser = { ...existingUser, ...incomingUser };
      if (JSON.stringify(existingUser) === JSON.stringify(mergedUser)) continue;
      const nextSerialized = JSON.stringify({ user: mergedUser, revision: existingRev + 1 });
      localStorage.setItem(key, nextSerialized);
      anyChanged = true;
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key,
            oldValue: existingRaw,
            newValue: nextSerialized,
          }),
        );
      }
    } catch {
      // Ignore unavailable storage.
    }
  }
  return anyChanged;
}

export const accountApi = {
  status: async (options?: AccountRpcCallOptions): Promise<AccountStatus> => {
    try {
      const raw = await activeTransport<unknown>(ACCOUNT_STATUS_METHOD, {}, options);
      return normalizeAccountStatus(raw);
    } catch (error) {
      if (isAccountRpcUnsupportedError(error)) return createUnsupportedAccountStatus();
      throw error;
    }
  },
  loginStart: async (options?: AccountRpcCallOptions): Promise<AccountLoginStartResult> => {
    const raw = await activeTransport<unknown>(ACCOUNT_LOGIN_START_METHOD, {}, options);
    return normalizeLoginStartResult(raw);
  },
  loginCancel: async (options?: AccountRpcCallOptions): Promise<void> => {
    try {
      await activeTransport<unknown>(ACCOUNT_LOGIN_CANCEL_METHOD, {}, options);
    } catch (error) {
      if (isAccountRpcUnsupportedError(error)) return;
      throw error;
    }
  },
  logout: async (options?: AccountRpcCallOptions): Promise<void> => {
    try {
      await activeTransport<unknown>(ACCOUNT_LOGOUT_METHOD, {}, options);
    } catch (error) {
      if (isAccountRpcUnsupportedError(error)) return;
      throw error;
    }
  },
  deleteAccount: async (options?: AccountRpcCallOptions): Promise<void> => {
    await activeTransport<unknown>(ACCOUNT_DELETE_METHOD, {}, options);
  },
  syncStatus: async (options?: AccountRpcCallOptions): Promise<SyncStatus> => {
    try {
      const raw = await activeTransport<unknown>(SYNC_STATUS_METHOD, {}, options);
      return normalizeSyncStatus(raw);
    } catch (error) {
      if (isAccountRpcUnsupportedError(error)) return createUnsupportedSyncStatus();
      throw error;
    }
  },
  syncSetConfig: async (
    params: SyncSetConfigParams,
    options?: AccountRpcCallOptions,
  ): Promise<SyncStatus> => {
    const args: Record<string, unknown> = {};
    if (params.enabled !== undefined) args.enabled = params.enabled;
    if (params.domains !== undefined) args.domains = params.domains;
    const raw = await activeTransport<unknown>(SYNC_SET_CONFIG_METHOD, args, options);
    return normalizeSyncStatus(raw);
  },
  syncRunNow: async (options?: AccountRpcCallOptions): Promise<SyncStatus> => {
    const browserPreferences = collectLocalBrowserPreferences();
    const args: Record<string, unknown> =
      Object.keys(browserPreferences).length > 0 ? { browserPreferences } : {};
    const raw = await activeTransport<unknown>(SYNC_RUN_NOW_METHOD, args, options);
    const rec = asRecord(raw);
    if (rec?.appliedBrowserPreferences !== undefined) {
      applySyncedBrowserPreferences(rec.appliedBrowserPreferences);
    }
    return normalizeSyncStatus(raw);
  },
};
