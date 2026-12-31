/**
 * Browser RPC client for `codexhost/account/*` and `codexhost/sync/*` methods.
 *
 * Uses the same `POST api/<method>` `client-request` envelope as other
 * `ui-codexhost` RPC modules and degrades gracefully when connected to an older
 * server that has not registered these endpoints yet.
 */
import type { CodexAccountSummary, DeviceQuotaResult } from "@codexhost/shared-contracts";
import {
  DEVICE_QUOTA_RPC,
  codexQuotaIdentity,
  type LocalHarnessQuotaIdentity,
} from "@codexhost/shared-contracts/constants";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";

export const ACCOUNT_STATUS_METHOD = "codexhost/account/status";
export const ACCOUNT_LOGIN_START_METHOD = "codexhost/account/loginStart";
export const ACCOUNT_LOGIN_CANCEL_METHOD = "codexhost/account/loginCancel";
export const ACCOUNT_LOGOUT_METHOD = "codexhost/account/logout";
export const ACCOUNT_DELETE_METHOD = "codexhost/account/delete";
export const SYNC_STATUS_METHOD = "codexhost/sync/status";
export const SYNC_SET_CONFIG_METHOD = "codexhost/sync/setConfig";
export const SYNC_RUN_NOW_METHOD = "codexhost/sync/runNow";

export const ACCOUNT_DEVICES_LIST_METHOD = "codexhost/account/devices/list";
export const ACCOUNT_DEVICE_REVOKE_METHOD = "codexhost/account/devices/revoke";
export const ACCOUNT_DEVICE_PAIR_STATUS_METHOD = "codexhost/account/devices/pair-status";
export const ACCOUNT_DEVICE_PAIR_START_METHOD = "codexhost/account/devices/pair-start";
export const ACCOUNT_DEVICE_PAIR_CANCEL_METHOD = "codexhost/account/devices/pair-cancel";
export const ACCOUNT_DEVICE_PAIR_APPROVE_METHOD = "codexhost/account/devices/pair-approve";
export const ACCOUNT_DEVICE_PAIR_REJECT_METHOD = "codexhost/account/devices/pair-reject";
export const ACCOUNT_DEVICE_PAIR_CHANGED_EVENT = "codexhost/account/device-pair-changed";
export const ACCOUNT_DEVICE_PAIR_UPDATED_BROWSER_EVENT = "codexhost:account-device-pair-changed";
export const ACCOUNT_AUTH_UPDATED_BROWSER_EVENT = "codexhost:account-auth-updated";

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

export type AccountDeviceReachability = "global" | "lan" | "none";

export interface AccountDeviceView {
  readonly deviceId: string;
  readonly name: string;
  readonly platform: string;
  readonly appVersion?: string | undefined;
  readonly online: boolean;
  readonly shareable: boolean;
  readonly reachability?: AccountDeviceReachability | undefined;
  readonly shareFingerprint?: string | null | undefined;
  readonly lastSeenAt: number;
  readonly paired: boolean;
  readonly pairedPeerId?: string | undefined;
  readonly isSelf: boolean;
}

export interface AccountDevicesListResult {
  readonly supported: boolean;
  readonly selfDeviceId: string;
  readonly devices: readonly AccountDeviceView[];
}

export type DevicePairStatusPhase =
  "pending" | "verifying" | "approved" | "completed" | "rejected" | "expired" | "failed";

export type IncomingDevicePairStatusPhase = Exclude<DevicePairStatusPhase, "pending">;

export interface OutgoingDevicePairView {
  readonly requestId: string;
  readonly targetDeviceId: string;
  readonly targetName: string;
  readonly targetPlatform: string;
  readonly status: DevicePairStatusPhase;
  readonly sasCode: string | null;
  readonly bidirectional?: boolean | undefined;
  readonly error?: string | null | undefined;
  readonly expiresAt: number;
}

export interface IncomingDevicePairView {
  readonly requestId: string;
  readonly fromDeviceId: string;
  readonly fromName: string;
  readonly fromPlatform: string;
  readonly status: IncomingDevicePairStatusPhase;
  readonly sasCode: string;
  readonly bidirectional?: boolean | undefined;
  readonly error?: string | null | undefined;
  readonly expiresAt: number;
}

export interface DevicePairStatus {
  readonly outgoing: OutgoingDevicePairView | null;
  readonly incoming: readonly IncomingDevicePairView[];
}

export interface DevicePairApproveResult {
  readonly ok: true;
  readonly status: "approved" | "completed";
  readonly bidirectional: boolean;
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

export function createUnsupportedAccountDevicesList(): AccountDevicesListResult {
  return {
    supported: false,
    selfDeviceId: "",
    devices: [],
  };
}

export function createEmptyDevicePairStatus(): DevicePairStatus {
  return {
    outgoing: null,
    incoming: [],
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

const VALID_PAIR_PHASES = new Set<DevicePairStatusPhase>([
  "pending",
  "verifying",
  "approved",
  "completed",
  "rejected",
  "expired",
  "failed",
]);

const VALID_INCOMING_PAIR_PHASES = new Set<IncomingDevicePairStatusPhase>([
  "verifying",
  "approved",
  "completed",
  "rejected",
  "expired",
  "failed",
]);

const VALID_DEVICE_REACHABILITY = new Set<AccountDeviceReachability>(["global", "lan", "none"]);

export function normalizeAccountDevice(raw: unknown): AccountDeviceView | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  const deviceId = readString(rec.deviceId);
  if (deviceId === null) return null;
  const name = readString(rec.name) ?? deviceId;
  const platform = readString(rec.platform) ?? "unknown";
  const appVersion = readString(rec.appVersion);
  const rawReachability = readString(rec.reachability)?.toLowerCase();
  const reachability =
    rawReachability !== undefined &&
    VALID_DEVICE_REACHABILITY.has(rawReachability as AccountDeviceReachability)
      ? (rawReachability as AccountDeviceReachability)
      : undefined;
  const shareFingerprint =
    rec.shareFingerprint === undefined ? undefined : readString(rec.shareFingerprint);
  const pairedPeerId = readString(rec.pairedPeerId);
  return {
    deviceId,
    name,
    platform,
    ...(appVersion !== null ? { appVersion } : {}),
    online: rec.online === true,
    shareable: rec.shareable !== false,
    ...(reachability !== undefined ? { reachability } : {}),
    ...(shareFingerprint !== undefined ? { shareFingerprint } : {}),
    lastSeenAt: readTimestampMs(rec.lastSeenAt) ?? 0,
    paired: rec.paired === true,
    ...(pairedPeerId !== null ? { pairedPeerId } : {}),
    isSelf: rec.isSelf === true,
  };
}

export function normalizeAccountDevicesList(raw: unknown): AccountDevicesListResult {
  const rec = asRecord(raw);
  if (rec === null || rec.supported === false) {
    return {
      supported: false,
      selfDeviceId: readString(rec?.selfDeviceId) ?? "",
      devices: [],
    };
  }
  const devices: AccountDeviceView[] = [];
  if (Array.isArray(rec.devices)) {
    for (const item of rec.devices) {
      const normalized = normalizeAccountDevice(item);
      if (normalized !== null) devices.push(normalized);
    }
  }
  return {
    supported: true,
    selfDeviceId: readString(rec.selfDeviceId) ?? "",
    devices,
  };
}

export function normalizeOutgoingDevicePair(raw: unknown): OutgoingDevicePairView | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  const requestId = readString(rec.requestId);
  const targetDeviceId = readString(rec.targetDeviceId);
  if (requestId === null || targetDeviceId === null) return null;
  const rawStatus = readString(rec.status);
  const status: DevicePairStatusPhase =
    rawStatus !== null && VALID_PAIR_PHASES.has(rawStatus as DevicePairStatusPhase)
      ? (rawStatus as DevicePairStatusPhase)
      : "pending";
  const error = rec.error === undefined ? undefined : readString(rec.error);
  return {
    requestId,
    targetDeviceId,
    targetName: readString(rec.targetName) ?? targetDeviceId,
    targetPlatform: readString(rec.targetPlatform) ?? "unknown",
    status,
    sasCode: readString(rec.sasCode),
    ...(typeof rec.bidirectional === "boolean" ? { bidirectional: rec.bidirectional } : {}),
    ...(error !== undefined ? { error } : {}),
    expiresAt: readTimestampMs(rec.expiresAt) ?? 0,
  };
}

export function normalizeIncomingDevicePair(raw: unknown): IncomingDevicePairView | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  const requestId = readString(rec.requestId);
  const fromDeviceId = readString(rec.fromDeviceId);
  if (requestId === null || fromDeviceId === null) return null;
  const rawStatus = readString(rec.status);
  const status: IncomingDevicePairStatusPhase =
    rawStatus !== null && VALID_INCOMING_PAIR_PHASES.has(rawStatus as IncomingDevicePairStatusPhase)
      ? (rawStatus as IncomingDevicePairStatusPhase)
      : "verifying";
  const error = rec.error === undefined ? undefined : readString(rec.error);
  return {
    requestId,
    fromDeviceId,
    fromName: readString(rec.fromName) ?? fromDeviceId,
    fromPlatform: readString(rec.fromPlatform) ?? "unknown",
    status,
    sasCode: readString(rec.sasCode) ?? "",
    ...(typeof rec.bidirectional === "boolean" ? { bidirectional: rec.bidirectional } : {}),
    ...(error !== undefined ? { error } : {}),
    expiresAt: readTimestampMs(rec.expiresAt) ?? 0,
  };
}

export function normalizeDevicePairStatus(raw: unknown): DevicePairStatus {
  const rec = asRecord(raw);
  if (rec === null) return createEmptyDevicePairStatus();
  const incoming: IncomingDevicePairView[] = [];
  if (Array.isArray(rec.incoming)) {
    for (const item of rec.incoming) {
      const normalized = normalizeIncomingDevicePair(item);
      if (normalized !== null) incoming.push(normalized);
    }
  }
  return {
    outgoing: normalizeOutgoingDevicePair(rec.outgoing),
    incoming,
  };
}

/** Broadcast a `codexhost/account/device-pair-changed` update across mounted UI listeners. */
export function dispatchDevicePairChangedEvent(status: DevicePairStatus): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<DevicePairStatus>(ACCOUNT_DEVICE_PAIR_UPDATED_BROWSER_EVENT, {
      detail: status,
    }),
  );
}

/** Subscribe to real-time device pairing updates bridged from Host events. */
export function subscribeDevicePairChangedEvent(
  listener: (status: DevicePairStatus) => void,
): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<DevicePairStatus | undefined>).detail;
    if (detail !== undefined) {
      listener(detail);
    }
  };
  window.addEventListener(ACCOUNT_DEVICE_PAIR_UPDATED_BROWSER_EVENT, handler);
  return () => {
    window.removeEventListener(ACCOUNT_DEVICE_PAIR_UPDATED_BROWSER_EVENT, handler);
  };
}

/** Notify mounted account device cards when auth state changes (sign-in/out/delete). */
export function dispatchAccountAuthUpdatedEvent(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(ACCOUNT_AUTH_UPDATED_BROWSER_EVENT));
}

export function subscribeAccountAuthUpdatedEvent(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = () => listener();
  window.addEventListener(ACCOUNT_AUTH_UPDATED_BROWSER_EVENT, handler);
  return () => {
    window.removeEventListener(ACCOUNT_AUTH_UPDATED_BROWSER_EVENT, handler);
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
const BROWSER_PREF_SYNC_SNAPSHOT_KEY = "codexhost.web.sync.browserPreferencesSnapshot.v1";

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalJsonValue((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalJsonValue(value));
}

function readBrowserPrefSyncSnapshot(): Record<string, string> | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(BROWSER_PREF_SYNC_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = asRecord(JSON.parse(raw));
    if (!parsed) return null;
    const snapshot: Record<string, string> = {};
    for (const ns of SYNCED_BROWSER_PREF_NAMESPACES) {
      if (typeof parsed[ns] === "string") {
        snapshot[ns] = parsed[ns];
      }
    }
    return snapshot;
  } catch {
    return null;
  }
}

function writeBrowserPrefSyncSnapshot(snapshot: Record<string, string>): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(BROWSER_PREF_SYNC_SNAPSHOT_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignore unavailable storage.
  }
}

interface LocalBrowserPrefEntry {
  user: Record<string, unknown>;
  userJson: string;
  revision: number;
}

function readLocalBrowserPrefEntries(): Record<string, LocalBrowserPrefEntry> {
  if (typeof localStorage === "undefined") return {};
  const entries: Record<string, LocalBrowserPrefEntry> = {};
  for (const ns of SYNCED_BROWSER_PREF_NAMESPACES) {
    try {
      const raw = localStorage.getItem(`${BROWSER_PREF_STORAGE_PREFIX}${ns}`);
      if (!raw) continue;
      const parsed: unknown = JSON.parse(raw);
      const rec = asRecord(parsed);
      const user = rec ? asRecord(rec.user) : null;
      if (!user || Object.keys(user).length === 0) continue;
      const revision =
        rec &&
        typeof rec.revision === "number" &&
        Number.isSafeInteger(rec.revision) &&
        rec.revision >= 0
          ? rec.revision
          : 0;
      entries[ns] = { user: { ...user }, userJson: canonicalJson(user), revision };
    } catch {
      // Ignore corrupt or unavailable localStorage entries.
    }
  }
  return entries;
}

/** Collect whitelisted per-browser UI preferences from localStorage for cloud sync upload. */
export function collectLocalBrowserPreferences(
  onlyChangedFromSnapshot = false,
): Record<string, Record<string, unknown>> {
  const entries = readLocalBrowserPrefEntries();
  const prevSnapshot = onlyChangedFromSnapshot ? readBrowserPrefSyncSnapshot() : null;
  const result: Record<string, Record<string, unknown>> = {};
  for (const [ns, entry] of Object.entries(entries)) {
    if (onlyChangedFromSnapshot) {
      if (prevSnapshot !== null) {
        if (prevSnapshot[ns] === entry.userJson) continue;
      } else if (entry.revision === 0) {
        continue;
      }
    }
    result[ns] = entry.user;
  }
  return result;
}

/** Merge cloud-synced browser preferences back into localStorage so other machines reflect updates. */
export function applySyncedBrowserPreferences(
  raw: unknown,
  expectedRevisions?: Readonly<Record<string, number>>,
): boolean {
  if (typeof localStorage === "undefined") return false;
  const incoming = asRecord(raw);
  if (!incoming) return false;
  let anyChanged = false;
  const nextSnapshot = { ...(readBrowserPrefSyncSnapshot() ?? {}) };
  let snapshotUpdated = false;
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
      const expectedRev = expectedRevisions?.[ns];
      if (expectedRev !== undefined && existingRev !== expectedRev) {
        // Local preferences were edited concurrently while sync was in flight; do not overwrite.
        continue;
      }
      const mergedUser = { ...existingUser, ...incomingUser };
      nextSnapshot[ns] = canonicalJson(mergedUser);
      snapshotUpdated = true;
      if (canonicalJson(existingUser) === nextSnapshot[ns]) continue;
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
  if (snapshotUpdated) {
    writeBrowserPrefSyncSnapshot(nextSnapshot);
  }
  return anyChanged;
}

export const accountApi = {
  remoteQuotas: (
    refresh: boolean,
    signal: AbortSignal,
    hiddenCodexIds: string[],
    current?: CodexAccountSummary,
    localHarnesses?: readonly LocalHarnessQuotaIdentity[],
  ) =>
    activeTransport<DeviceQuotaResult>(
      DEVICE_QUOTA_RPC,
      {
        local: false,
        refresh,
        matchLocalCodex: Boolean(current || hiddenCodexIds.length),
        expectedLocalCodex: codexQuotaIdentity(current),
        ...(hiddenCodexIds.length ? { hiddenCodexIds } : {}),
        ...(localHarnesses?.length ? { expectedLocalHarnesses: localHarnesses } : {}),
      },
      { signal },
    ),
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
    const entriesBefore = readLocalBrowserPrefEntries();
    const expectedRevisions: Record<string, number> = {};
    for (const [ns, entry] of Object.entries(entriesBefore)) {
      expectedRevisions[ns] = entry.revision;
    }
    const browserPreferences = collectLocalBrowserPreferences(true);
    const args: Record<string, unknown> =
      Object.keys(browserPreferences).length > 0 ? { browserPreferences } : {};
    const raw = await activeTransport<unknown>(SYNC_RUN_NOW_METHOD, args, options);
    const rec = asRecord(raw);
    if (rec?.appliedBrowserPreferences !== undefined) {
      applySyncedBrowserPreferences(rec.appliedBrowserPreferences, expectedRevisions);
    }
    return normalizeSyncStatus(raw);
  },
  listDevices: async (options?: AccountRpcCallOptions): Promise<AccountDevicesListResult> => {
    try {
      const raw = await activeTransport<unknown>(ACCOUNT_DEVICES_LIST_METHOD, {}, options);
      return normalizeAccountDevicesList(raw);
    } catch (error) {
      if (isAccountRpcUnsupportedError(error)) return createUnsupportedAccountDevicesList();
      throw error;
    }
  },
  deviceRevoke: async (
    deviceId: string,
    options?: AccountRpcCallOptions,
  ): Promise<{ ok: true }> => {
    try {
      await activeTransport<unknown>(ACCOUNT_DEVICE_REVOKE_METHOD, { deviceId }, options);
      return { ok: true };
    } catch (error) {
      if (isAccountRpcUnsupportedError(error)) {
        throw new AccountApiError(
          "This Host version does not support revoking devices remotely.",
          "account/unsupported",
          error instanceof AccountApiError ? error.httpStatus : undefined,
          error instanceof AccountApiError ? error.jsonRpcCode : undefined,
        );
      }
      throw error;
    }
  },
  devicePairStatus: async (options?: AccountRpcCallOptions): Promise<DevicePairStatus> => {
    try {
      const raw = await activeTransport<unknown>(ACCOUNT_DEVICE_PAIR_STATUS_METHOD, {}, options);
      return normalizeDevicePairStatus(raw);
    } catch (error) {
      if (isAccountRpcUnsupportedError(error)) return createEmptyDevicePairStatus();
      throw error;
    }
  },
  devicePairStart: async (
    targetDeviceId: string,
    options?: AccountRpcCallOptions,
  ): Promise<OutgoingDevicePairView> => {
    const raw = await activeTransport<unknown>(
      ACCOUNT_DEVICE_PAIR_START_METHOD,
      { targetDeviceId },
      options,
    );
    const normalized = normalizeOutgoingDevicePair(raw);
    if (normalized === null) {
      throw new AccountApiError(
        "Invalid device pair response: missing request metadata.",
        "account/invalid-response",
      );
    }
    return normalized;
  },
  devicePairCancel: async (
    requestId: string,
    options?: AccountRpcCallOptions,
  ): Promise<{ ok: true }> => {
    try {
      await activeTransport<unknown>(ACCOUNT_DEVICE_PAIR_CANCEL_METHOD, { requestId }, options);
      return { ok: true };
    } catch (error) {
      if (isAccountRpcUnsupportedError(error)) return { ok: true };
      throw error;
    }
  },
  devicePairApprove: async (
    requestId: string,
    options?: AccountRpcCallOptions,
  ): Promise<DevicePairApproveResult> => {
    const raw = await activeTransport<unknown>(
      ACCOUNT_DEVICE_PAIR_APPROVE_METHOD,
      { requestId },
      options,
    );
    const rec = asRecord(raw);
    return {
      ok: true,
      status: rec?.status === "completed" ? "completed" : "approved",
      bidirectional: rec?.bidirectional === true,
    };
  },
  devicePairReject: async (
    requestId: string,
    options?: AccountRpcCallOptions,
  ): Promise<{ ok: true }> => {
    try {
      await activeTransport<unknown>(ACCOUNT_DEVICE_PAIR_REJECT_METHOD, { requestId }, options);
      return { ok: true };
    } catch (error) {
      if (isAccountRpcUnsupportedError(error)) return { ok: true };
      throw error;
    }
  },
};
