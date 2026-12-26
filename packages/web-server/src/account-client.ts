import { hostname as osHostname } from "node:os";
import {
  ACCOUNT_CHANGED_EVENT,
  DEFAULT_ACCOUNT_SERVICE_URL,
  accountUserProfileSchema,
  syncConfigSchema,
  syncUsageSchema,
  type AccountStatusSnapshot,
  type AccountUserProfile,
  type PendingDeviceLogin,
  type SyncConfig,
  type SyncSetConfigParams,
  type SyncUsage,
} from "@codexhost/shared-contracts";
import { z } from "zod";
import { AccountSessionStore, type PersistedAccountSession } from "./account-store.ts";
import type { DataDir } from "./store.ts";
import { RpcError, type EventHub } from "./transport.ts";

const DEFAULT_REFRESH_LEAD_MS = 5 * 60_000;
const MIN_REFRESH_DELAY_MS = 30_000;
const REFRESH_RETRY_ON_TRANSIENT_ERROR_MS = 30_000;
const MAX_REFRESH_RETRY_BACKOFF_MS = 30 * 60_000;
const DEFAULT_DEVICE_POLL_INTERVAL_SEC = 5;
const SLOW_DOWN_INCREMENT_MS = 5_000;

const deviceStartResponseSchema = z.object({
  deviceCode: z.string().min(1),
  userCode: z.string().min(1),
  verificationUri: z.string().min(1),
  verificationUriComplete: z.string().min(1),
  expiresIn: z.number().positive(),
  interval: z.number().positive().optional(),
});

const devicePollResponseSchema = z.object({
  status: z.enum(["pending", "slow_down", "expired", "denied", "approved"]),
  accessToken: z.string().min(1).optional(),
  refreshToken: z.string().min(1).optional(),
  relayToken: z.string().optional(),
  user: accountUserProfileSchema.optional(),
});

const authRefreshResponseSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  relayToken: z.string().optional(),
  user: accountUserProfileSchema.optional(),
});

const meResponseSchema = z.object({
  user: accountUserProfileSchema,
  syncUsage: syncUsageSchema.optional(),
});

const relayTokenResponseSchema = z.object({
  relayToken: z.string().min(1),
  expiresAt: z.number().positive().optional(),
});

const signalTokenResponseSchema = z.object({
  signalToken: z.string().min(1),
  expiresAt: z.number().positive(),
  signalUrl: z.string().min(1),
  keepaliveIntervalMs: z.number().positive().optional(),
  onlineTimeoutMs: z.number().positive().optional(),
  directoryRenewIntervalMs: z.number().positive().optional(),
});

export interface MintedSignalToken {
  readonly signalToken: string;
  readonly expiresAtMs: number;
  readonly issuedAtMs?: number | undefined;
  readonly receivedAtMs: number;
  readonly signalUrl: string;
  readonly keepaliveIntervalMs: number;
  readonly onlineTimeoutMs: number;
  readonly directoryRenewIntervalMs: number;
}

export interface AccountClientOptions {
  data: DataDir;
  events?: Pick<EventHub, "emit"> | undefined;
  serviceUrl?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  clientName?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
  refreshLeadMs?: number | undefined;
  minPollIntervalMs?: number | undefined;
  now?: (() => number) | undefined;
  isRelayTokenNeeded?: (() => boolean) | undefined;
  onRelayTokenChanged?: ((relayToken: string) => void) | undefined;
  onAccountDeleted?: (() => void) | undefined;
  onSignedIn?: (() => void) | undefined;
  onSignedOut?: (() => void) | undefined;
  onBeforeLogout?: (() => Promise<void>) | undefined;
}

export function normalizeAccountServiceUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return undefined;
  }
  return parsed.toString().replace(/\/+$/u, "");
}

/** Decode JWT `iat` / `exp` claims (milliseconds) without verifying signature (server issues tokens over HTTPS). */
export function parseJwtTimesMs(token: string | undefined): { expMs?: number; iatMs?: number } {
  if (!token) return {};
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return {};
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(json) as { exp?: unknown; iat?: unknown };
    return {
      ...(typeof parsed.exp === "number" && Number.isFinite(parsed.exp) && parsed.exp > 0
        ? { expMs: parsed.exp * 1000 }
        : {}),
      ...(typeof parsed.iat === "number" && Number.isFinite(parsed.iat) && parsed.iat > 0
        ? { iatMs: parsed.iat * 1000 }
        : {}),
    };
  } catch {
    return {};
  }
}

export function parseJwtExpirationMs(token: string | undefined): number | undefined {
  return parseJwtTimesMs(token).expMs;
}

function defaultClientName(): string {
  try {
    const name = osHostname().trim();
    return name || "CodexHost Web";
  } catch {
    return "CodexHost Web";
  }
}

export class AccountClient {
  readonly serviceUrl: string;
  readonly configured: boolean;
  private readonly store: AccountSessionStore;
  private readonly fetchImpl: typeof fetch;
  private readonly clientName: string;
  private readonly refreshLeadMs: number;
  private readonly minPollIntervalMs: number;
  private readonly now: () => number;
  private readonly relayTokenListeners = new Set<(relayToken: string) => void>();
  private readonly signedInListeners = new Set<() => void>();
  private readonly signedOutListeners = new Set<() => void>();
  private readonly beforeLogoutHooks = new Set<() => Promise<void>>();

  private session: PersistedAccountSession;
  private accessToken: string | undefined;
  private accessTokenExpiresAtMs: number | undefined;
  private accessTokenIssuedAtMs: number | undefined;
  private accessTokenReceivedAtMs: number | undefined;
  private relayToken: string | undefined;
  private relayTokenExpiresAtMs: number | undefined;
  private relayTokenIssuedAtMs: number | undefined;
  private relayTokenReceivedAtMs: number | undefined;
  private lastRefreshSucceededAtMs: number | undefined;
  private lastError: string | undefined;

  private pendingLogin:
    | {
        info: PendingDeviceLogin;
        deviceCode: string;
        expiresAtMs: number;
        intervalMs: number;
        abortController: AbortController;
        timer: NodeJS.Timeout | undefined;
      }
    | undefined;

  private refreshTimer: NodeJS.Timeout | undefined;
  private inflightRefresh: Promise<boolean> | undefined;
  private inflightRelayRefresh: Promise<string | undefined> | undefined;
  private readonly signalTokensByDevice = new Map<string, MintedSignalToken>();
  private readonly inflightSignalMints = new Map<string, Promise<MintedSignalToken>>();
  private transientRefreshFailures = 0;
  private lastTransientRefreshStatus: number | undefined;
  private lastTransientRetryAfterMs = 0;
  private signalTokenRetryAfterUntilMs = 0;
  private signalTokenRetryAfterStatus = 429;
  private signalTokenRetryAfterError = "rate_limited";
  private authGeneration = 0;
  private closed = false;

  constructor(private readonly options: AccountClientOptions) {
    this.store = new AccountSessionStore(options.data);
    this.session = this.store.load();
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.clientName = options.clientName ?? defaultClientName();
    this.refreshLeadMs = Math.max(0, options.refreshLeadMs ?? DEFAULT_REFRESH_LEAD_MS);
    this.minPollIntervalMs = Math.max(10, options.minPollIntervalMs ?? 50);
    this.now = options.now ?? (() => Date.now());
    if (options.onRelayTokenChanged) {
      this.relayTokenListeners.add(options.onRelayTokenChanged);
    }
    if (options.onSignedIn) {
      this.signedInListeners.add(options.onSignedIn);
    }
    if (options.onSignedOut) {
      this.signedOutListeners.add(options.onSignedOut);
    }
    if (options.onBeforeLogout) {
      this.beforeLogoutHooks.add(options.onBeforeLogout);
    }

    const envUrl = normalizeAccountServiceUrl((options.env ?? process.env).CODEXHOST_ACCOUNT_URL);
    const optUrl = normalizeAccountServiceUrl(options.serviceUrl);
    const storedUrl = normalizeAccountServiceUrl(this.session.serviceUrl);
    const resolved = optUrl ?? envUrl ?? storedUrl ?? DEFAULT_ACCOUNT_SERVICE_URL;
    this.serviceUrl = resolved;
    this.configured = Boolean(resolved);
  }

  private needsRelayToken(): boolean {
    if (this.options.isRelayTokenNeeded) {
      try {
        return Boolean(this.options.isRelayTokenNeeded());
      } catch {
        return false;
      }
    }
    return this.relayTokenListeners.size > 0;
  }

  start(): void {
    if (this.closed) return;
    // Access tokens are refreshed strictly on demand; only proactively hydrate on startup
    // when an active official Relay v2 channel actually needs a relayToken.
    if (this.session.refreshToken && this.needsRelayToken()) {
      void this.ensureValidRelayToken().catch(() => undefined);
    }
  }

  /** Notify AccountClient when official Relay v2 demand toggles on/off (e.g. self-hosted vs official). */
  notifyRelayDemandChanged(): void {
    if (this.closed || !this.session.refreshToken) {
      this.clearRefreshTimer();
      return;
    }
    if (!this.needsRelayToken()) {
      this.clearRefreshTimer();
      return;
    }
    if (
      !this.relayToken ||
      this.isTokenExpiringSoon(
        this.relayTokenExpiresAtMs,
        this.relayTokenIssuedAtMs,
        this.relayTokenReceivedAtMs,
      )
    ) {
      void this.ensureValidRelayToken().catch(() => undefined);
    } else {
      this.scheduleRelayRefresh();
    }
  }

  close(): void {
    this.closed = true;
    this.authGeneration += 1;
    this.cancelPendingLoginInternal(false);
    this.clearRefreshTimer();
    this.signalTokensByDevice.clear();
    this.inflightSignalMints.clear();
    this.signalTokenRetryAfterUntilMs = 0;
  }

  onRelayTokenChange(listener: (relayToken: string) => void): () => void {
    this.relayTokenListeners.add(listener);
    return () => {
      this.relayTokenListeners.delete(listener);
    };
  }

  onSignedIn(listener: () => void): () => void {
    this.signedInListeners.add(listener);
    return () => {
      this.signedInListeners.delete(listener);
    };
  }

  onSignedOut(listener: () => void): () => void {
    this.signedOutListeners.add(listener);
    return () => {
      this.signedOutListeners.delete(listener);
    };
  }

  onBeforeLogout(hook: () => Promise<void>): () => void {
    this.beforeLogoutHooks.add(hook);
    return () => {
      this.beforeLogoutHooks.delete(hook);
    };
  }

  currentAccessToken(): string | undefined {
    return this.accessToken;
  }

  currentRelayToken(): string | undefined {
    return this.relayToken;
  }

  getSyncConfig(): SyncConfig {
    return {
      enabled: this.session.syncConfig.enabled,
      backend: this.session.syncConfig.backend,
      domains: { ...this.session.syncConfig.domains },
    };
  }

  setSyncConfig(patch: SyncSetConfigParams): SyncConfig {
    const next = syncConfigSchema.parse({
      enabled: patch.enabled ?? this.session.syncConfig.enabled,
      backend: patch.backend ?? this.session.syncConfig.backend,
      domains: {
        ...this.session.syncConfig.domains,
        ...(patch.domains ?? {}),
      },
    });
    this.session = this.store.update((current) => ({
      ...current,
      syncConfig: next,
    }));
    return this.getSyncConfig();
  }

  getLastSyncedAt(): string | null | undefined {
    return this.session.lastSyncedAt;
  }

  setLastSyncedAt(iso: string | null): void {
    this.session = this.store.update((current) => ({
      ...current,
      lastSyncedAt: iso,
    }));
  }

  status(): AccountStatusSnapshot {
    const state = this.pendingLogin
      ? "signing-in"
      : this.session.refreshToken && this.session.user
        ? "signed-in"
        : "signed-out";

    return {
      configured: this.configured,
      serviceUrl: this.serviceUrl,
      state,
      ...(state === "signed-in" && this.session.user ? { user: this.session.user } : {}),
      ...(this.pendingLogin ? { pendingDeviceCode: this.pendingLogin.info } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  private emitAccountChanged(): void {
    this.options.events?.emit(ACCOUNT_CHANGED_EVENT, this.status());
  }

  private notifyRelayToken(nextToken: string): void {
    for (const listener of [...this.relayTokenListeners]) {
      try {
        listener(nextToken);
      } catch (error) {
        console.error("[account-client] relayToken listener threw:", error);
      }
    }
  }

  private notifySignedIn(): void {
    for (const listener of [...this.signedInListeners]) {
      try {
        listener();
      } catch (error) {
        console.error("[account-client] signedIn listener threw:", error);
      }
    }
  }

  private notifySignedOut(): void {
    for (const listener of [...this.signedOutListeners]) {
      try {
        listener();
      } catch (error) {
        console.error("[account-client] signedOut listener threw:", error);
      }
    }
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
  }

  private effectiveLeadMs(expMs: number, iatMs?: number): number {
    if (iatMs !== undefined && expMs > iatMs && expMs - iatMs <= this.refreshLeadMs) {
      return Math.max(0, Math.floor((expMs - iatMs) * 0.25));
    }
    return this.refreshLeadMs;
  }

  private tokenRemainingMs(
    expMs: number | undefined,
    iatMs: number | undefined,
    receivedAtMs: number | undefined,
  ): number | undefined {
    if (expMs === undefined || !Number.isFinite(expMs)) return undefined;
    const nowMs = this.now();
    if (iatMs !== undefined && receivedAtMs !== undefined && expMs > iatMs) {
      return receivedAtMs + (expMs - iatMs) - nowMs;
    }
    return expMs - nowMs;
  }

  private scheduleRelayRefresh(): void {
    this.clearRefreshTimer();
    if (this.closed || !this.session.refreshToken || !this.needsRelayToken()) return;

    // Schedule background renewal strictly on the 1-hour relayToken TTL — NEVER on the
    // 15-minute accessToken TTL, which is refreshed lazily on demand to eliminate idle D1 writes.
    if (this.relayTokenExpiresAtMs === undefined || !Number.isFinite(this.relayTokenExpiresAtMs)) {
      return;
    }
    const remainingMs = this.tokenRemainingMs(
      this.relayTokenExpiresAtMs,
      this.relayTokenIssuedAtMs,
      this.relayTokenReceivedAtMs,
    );
    if (remainingMs === undefined) return;
    const leadMs = this.effectiveLeadMs(this.relayTokenExpiresAtMs, this.relayTokenIssuedAtMs);
    const delayMs = Math.max(MIN_REFRESH_DELAY_MS, remainingMs - leadMs);

    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (!this.closed && this.session.refreshToken && this.needsRelayToken()) {
        void this.ensureValidRelayToken().catch(() => undefined);
      }
    }, delayMs);
    this.refreshTimer.unref();
  }

  private applySessionTokens(params: {
    refreshToken: string;
    accessToken: string;
    relayToken?: string | undefined;
    user?: AccountUserProfile | undefined;
  }): void {
    const previousRelayToken = this.relayToken;
    const hadAccessToken = Boolean(this.accessToken);
    const nextUser = params.user ?? this.session.user;
    if (!nextUser) {
      throw new RpcError("account/invalid-response", "Account user profile missing", {});
    }

    const receivedAtMs = this.now();
    const accessTimes = parseJwtTimesMs(params.accessToken);
    this.accessToken = params.accessToken;
    this.accessTokenExpiresAtMs = accessTimes.expMs;
    this.accessTokenIssuedAtMs = accessTimes.iatMs;
    this.accessTokenReceivedAtMs = receivedAtMs;
    this.relayToken =
      params.relayToken && params.relayToken.length > 0 ? params.relayToken : undefined;
    const relayTimes = parseJwtTimesMs(this.relayToken);
    this.relayTokenExpiresAtMs = relayTimes.expMs;
    this.relayTokenIssuedAtMs = relayTimes.iatMs;
    this.relayTokenReceivedAtMs = this.relayToken ? receivedAtMs : undefined;
    this.lastRefreshSucceededAtMs = receivedAtMs;
    this.lastError = undefined;

    this.session = this.store.update((current) => ({
      ...current,
      refreshToken: params.refreshToken,
      user: nextUser,
    }));

    if (this.relayToken && this.relayToken !== previousRelayToken) {
      this.notifyRelayToken(this.relayToken);
    } else if (!this.relayToken && previousRelayToken) {
      this.notifyRelayToken("");
    }
    if (!hadAccessToken) {
      this.notifySignedIn();
    }
    this.scheduleRelayRefresh();
  }

  private clearSignedInState(errorMessage?: string): void {
    this.authGeneration += 1;
    this.clearRefreshTimer();
    this.transientRefreshFailures = 0;
    this.lastTransientRefreshStatus = undefined;
    this.lastTransientRetryAfterMs = 0;
    this.signalTokenRetryAfterUntilMs = 0;
    this.accessToken = undefined;
    this.accessTokenExpiresAtMs = undefined;
    this.accessTokenIssuedAtMs = undefined;
    this.accessTokenReceivedAtMs = undefined;
    this.relayToken = undefined;
    this.relayTokenExpiresAtMs = undefined;
    this.relayTokenIssuedAtMs = undefined;
    this.relayTokenReceivedAtMs = undefined;
    this.signalTokensByDevice.clear();
    this.inflightSignalMints.clear();
    this.signalTokenRetryAfterUntilMs = 0;
    this.lastRefreshSucceededAtMs = undefined;
    this.lastError = errorMessage;
    this.session = this.store.clearAuth();
    // Notify listeners so any online official relay clears its relayToken even if in-memory token was empty.
    this.notifyRelayToken("");
    this.notifySignedOut();
  }

  private cancelPendingLoginInternal(emitEvent: boolean): void {
    if (!this.pendingLogin) return;
    const pending = this.pendingLogin;
    this.pendingLogin = undefined;
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
      pending.timer = undefined;
    }
    pending.abortController.abort();
    if (emitEvent) {
      this.emitAccountChanged();
    }
  }

  async loginStart(): Promise<PendingDeviceLogin> {
    if (this.closed) {
      throw new RpcError("account/closed", "Account client is closed", {});
    }
    this.authGeneration += 1;
    this.cancelPendingLoginInternal(false);
    this.lastError = undefined;

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.serviceUrl}/v1/device/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientKind: "web",
          clientName: this.clientName,
        }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = `Unable to reach account service: ${message}`;
      this.emitAccountChanged();
      throw new RpcError("account/network-error", this.lastError, {});
    }

    if (!response.ok) {
      const message = `Failed to start device login (HTTP ${String(response.status)})`;
      this.lastError = message;
      this.emitAccountChanged();
      throw new RpcError("account/login-start-failed", message, { status: response.status });
    }

    const parsed = deviceStartResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      const message = "Invalid device login response from account service";
      this.lastError = message;
      this.emitAccountChanged();
      throw new RpcError("account/invalid-response", message, {});
    }

    const nowMs = this.now();
    const expiresAtMs = nowMs + parsed.data.expiresIn * 1000;
    const info: PendingDeviceLogin = {
      userCode: parsed.data.userCode,
      verificationUri: parsed.data.verificationUri,
      verificationUriComplete: parsed.data.verificationUriComplete,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    const intervalMs = Math.max(
      this.minPollIntervalMs,
      (parsed.data.interval ?? DEFAULT_DEVICE_POLL_INTERVAL_SEC) * 1000,
    );
    const abortController = new AbortController();
    const pending = {
      info,
      deviceCode: parsed.data.deviceCode,
      expiresAtMs,
      intervalMs,
      abortController,
      timer: undefined as NodeJS.Timeout | undefined,
    };
    this.pendingLogin = pending;
    this.emitAccountChanged();
    this.scheduleNextDevicePoll(pending);
    return info;
  }

  private scheduleNextDevicePoll(pending: NonNullable<AccountClient["pendingLogin"]>): void {
    if (this.closed || this.pendingLogin !== pending || pending.abortController.signal.aborted) {
      return;
    }
    const remainingMs = pending.expiresAtMs - this.now();
    if (remainingMs <= 0) {
      this.pendingLogin = undefined;
      this.lastError = "Device login code expired. Please try again.";
      this.emitAccountChanged();
      return;
    }
    const delayMs = Math.min(pending.intervalMs, remainingMs);
    pending.timer = setTimeout(() => {
      pending.timer = undefined;
      void this.pollDeviceCode(pending);
    }, delayMs);
    pending.timer.unref();
  }

  private async pollDeviceCode(pending: NonNullable<AccountClient["pendingLogin"]>): Promise<void> {
    if (this.closed || this.pendingLogin !== pending || pending.abortController.signal.aborted) {
      return;
    }
    if (this.now() >= pending.expiresAtMs) {
      this.pendingLogin = undefined;
      this.lastError = "Device login code expired. Please try again.";
      this.emitAccountChanged();
      return;
    }

    try {
      const response = await this.fetchImpl(`${this.serviceUrl}/v1/device/poll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceCode: pending.deviceCode }),
        signal: pending.abortController.signal,
      });

      if (this.closed || this.pendingLogin !== pending || pending.abortController.signal.aborted) {
        return;
      }

      if (response.status === 400 || response.status === 404 || response.status === 410) {
        this.pendingLogin = undefined;
        this.lastError = "Device login code expired or is invalid. Please try again.";
        this.emitAccountChanged();
        return;
      }

      if (!response.ok) {
        this.scheduleNextDevicePoll(pending);
        return;
      }

      const parsed = devicePollResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        this.scheduleNextDevicePoll(pending);
        return;
      }

      const result = parsed.data;
      if (result.status === "pending") {
        this.scheduleNextDevicePoll(pending);
        return;
      }
      if (result.status === "slow_down") {
        pending.intervalMs += SLOW_DOWN_INCREMENT_MS;
        this.scheduleNextDevicePoll(pending);
        return;
      }
      if (result.status === "expired") {
        this.pendingLogin = undefined;
        this.lastError = "Device login code expired. Please try again.";
        this.emitAccountChanged();
        return;
      }
      if (result.status === "denied") {
        this.pendingLogin = undefined;
        this.lastError = "Sign-in request was denied.";
        this.emitAccountChanged();
        return;
      }

      // status === "approved"
      if (!result.refreshToken || !result.accessToken || !result.user) {
        this.pendingLogin = undefined;
        this.lastError = "Account service returned an incomplete sign-in response.";
        this.emitAccountChanged();
        return;
      }

      this.pendingLogin = undefined;
      this.applySessionTokens({
        refreshToken: result.refreshToken,
        accessToken: result.accessToken,
        relayToken: result.relayToken,
        user: result.user,
      });
      this.emitAccountChanged();
    } catch (error) {
      if (pending.abortController.signal.aborted || this.closed || this.pendingLogin !== pending) {
        return;
      }
      if (error instanceof Error && error.name === "AbortError") {
        return;
      }
      this.scheduleNextDevicePoll(pending);
    }
  }

  loginCancel(): AccountStatusSnapshot {
    this.cancelPendingLoginInternal(true);
    return this.status();
  }

  async refreshSession(): Promise<boolean> {
    if (this.closed) return false;
    if (this.inflightRefresh) return this.inflightRefresh;

    const currentRefreshToken = this.session.refreshToken;
    if (!currentRefreshToken) return false;

    const execute = async (): Promise<boolean> => {
      try {
        const response = await this.fetchImpl(`${this.serviceUrl}/v1/auth/refresh`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ refreshToken: currentRefreshToken }),
        });

        if (this.closed) return false;
        // If user logged out or re-logged in while refresh was in flight, do not clobber newer state.
        if (this.session.refreshToken !== currentRefreshToken) {
          return Boolean(this.accessToken);
        }

        if (response.status === 401 || response.status === 403 || response.status === 400) {
          this.clearSignedInState(
            "Your account session expired or was revoked. Please sign in again.",
          );
          this.emitAccountChanged();
          return false;
        }

        if (!response.ok) {
          this.lastTransientRefreshStatus = response.status;
          this.lastTransientRetryAfterMs = this.parseRetryAfterHeaderMs(
            response.headers.get("retry-after"),
          );
          this.scheduleTransientRetry(response.headers.get("retry-after"));
          return false;
        }

        const parsed = authRefreshResponseSchema.safeParse(await response.json());
        if (!parsed.success) {
          this.lastTransientRefreshStatus = undefined;
          this.lastTransientRetryAfterMs = 0;
          this.scheduleTransientRetry();
          return false;
        }

        this.transientRefreshFailures = 0;
        this.lastTransientRefreshStatus = undefined;
        this.lastTransientRetryAfterMs = 0;
        const previousUserJson = this.session.user ? JSON.stringify(this.session.user) : "";
        this.applySessionTokens({
          refreshToken: parsed.data.refreshToken,
          accessToken: parsed.data.accessToken,
          relayToken: parsed.data.relayToken,
          user: parsed.data.user,
        });
        if (parsed.data.user && JSON.stringify(parsed.data.user) !== previousUserJson) {
          this.emitAccountChanged();
        }
        return true;
      } catch (error) {
        if (!this.closed) {
          this.lastTransientRefreshStatus = undefined;
          this.lastTransientRetryAfterMs = 0;
          console.warn(
            "[account-client] token refresh failed:",
            error instanceof Error ? error.message : String(error),
          );
          this.scheduleTransientRetry();
        }
        return false;
      } finally {
        if (this.inflightRefresh === run) {
          this.inflightRefresh = undefined;
        }
      }
    };

    const run = execute();

    this.inflightRefresh = run;
    return run;
  }

  private parseRetryAfterHeaderMs(retryAfterHeader: string | null): number {
    const trimmed = retryAfterHeader?.trim();
    if (!trimmed) return 0;
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(30 * 60_000, Math.round(secs * 1000));
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate) && parsedDate > this.now()) {
      return Math.min(30 * 60_000, parsedDate - this.now());
    }
    return 0;
  }

  private scheduleTransientRetry(retryAfterHeader?: string | null): void {
    if (this.closed || !this.session.refreshToken || !this.needsRelayToken()) return;
    this.clearRefreshTimer();
    const expDelay = Math.min(
      REFRESH_RETRY_ON_TRANSIENT_ERROR_MS * 2 ** this.transientRefreshFailures,
      MAX_REFRESH_RETRY_BACKOFF_MS,
    );
    this.transientRefreshFailures = Math.min(this.transientRefreshFailures + 1, 10);
    let retryAfterMs = 0;
    if (retryAfterHeader) {
      const seconds = Number(retryAfterHeader.trim());
      if (Number.isFinite(seconds) && seconds > 0) {
        retryAfterMs = Math.min(Math.round(seconds * 1000), MAX_REFRESH_RETRY_BACKOFF_MS);
      }
    }
    const delayMs = Math.max(expDelay, retryAfterMs);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (!this.closed && this.session.refreshToken && this.needsRelayToken()) {
        void this.ensureValidRelayToken().catch(() => undefined);
      }
    }, delayMs);
    this.refreshTimer.unref();
  }

  private isTokenExpiringSoon(
    expiresAtMs: number | undefined,
    issuedAtMs?: number,
    receivedAtMs?: number,
  ): boolean {
    if (expiresAtMs === undefined) return false;
    const remainingMs = this.tokenRemainingMs(expiresAtMs, issuedAtMs, receivedAtMs);
    if (remainingMs === undefined) return false;
    return remainingMs <= this.effectiveLeadMs(expiresAtMs, issuedAtMs);
  }

  async ensureValidAccessToken(forceRefresh = false): Promise<string> {
    if (!this.session.refreshToken) {
      throw new RpcError("account/signed-out", "Not signed in to a CodexHost account.", {});
    }
    const recentlyRefreshed =
      this.lastRefreshSucceededAtMs !== undefined &&
      this.now() - this.lastRefreshSucceededAtMs < MIN_REFRESH_DELAY_MS;
    const needsRefresh =
      forceRefresh ||
      !this.accessToken ||
      (!recentlyRefreshed &&
        this.isTokenExpiringSoon(
          this.accessTokenExpiresAtMs,
          this.accessTokenIssuedAtMs,
          this.accessTokenReceivedAtMs,
        ));

    if (needsRefresh) {
      const ok = await this.refreshSession();
      if (!ok || !this.accessToken) {
        // Distinguish transient 5xx/429/network refresh failures (session still signed in)
        // from true 400/401/403 revocations (which clear `this.session.refreshToken`).
        if (this.session.refreshToken) {
          throw new RpcError(
            "account/refresh-transient-failed",
            "Account service temporarily unavailable while refreshing session.",
            {
              transient: true,
              ...(this.lastTransientRefreshStatus !== undefined
                ? { status: this.lastTransientRefreshStatus }
                : {}),
              ...(this.lastTransientRetryAfterMs > 0
                ? { retryAfterMs: this.lastTransientRetryAfterMs }
                : {}),
            },
          );
        }
        throw new RpcError(
          "account/auth-expired",
          this.lastError ?? "Account session expired or could not be refreshed.",
          {},
        );
      }
    }
    return this.accessToken!;
  }

  /**
   * Ensure a valid 1-hour Relay v2 quota token.
   * Prefers zero-D1-write `POST /v1/relay-token` when `accessToken` is still fresh,
   * falling back to a single `POST /v1/auth/refresh` round-trip when `accessToken` is expired.
   */
  async ensureValidRelayToken(forceRefresh = false): Promise<string | undefined> {
    if (this.closed || !this.session.refreshToken) return undefined;
    if (
      !forceRefresh &&
      this.relayToken &&
      !this.isTokenExpiringSoon(
        this.relayTokenExpiresAtMs,
        this.relayTokenIssuedAtMs,
        this.relayTokenReceivedAtMs,
      )
    ) {
      this.scheduleRelayRefresh();
      return this.relayToken;
    }
    if (this.inflightRelayRefresh) return this.inflightRelayRefresh;

    const execute = async (): Promise<string | undefined> => {
      const currentRefreshToken = this.session.refreshToken;
      if (!currentRefreshToken) return undefined;
      const accessFresh =
        Boolean(this.accessToken) &&
        !this.isTokenExpiringSoon(
          this.accessTokenExpiresAtMs,
          this.accessTokenIssuedAtMs,
          this.accessTokenReceivedAtMs,
        );

      if (accessFresh && this.accessToken) {
        try {
          const response = await this.fetchImpl(`${this.serviceUrl}/v1/relay-token`, {
            method: "POST",
            headers: { authorization: `Bearer ${this.accessToken}` },
          });
          if (this.closed || this.session.refreshToken !== currentRefreshToken) {
            return this.relayToken;
          }
          if (response.ok) {
            const parsed = relayTokenResponseSchema.safeParse(await response.json());
            if (parsed.success) {
              const receivedAtMs = this.now();
              const prev = this.relayToken;
              const times = parseJwtTimesMs(parsed.data.relayToken);
              this.relayToken = parsed.data.relayToken;
              this.relayTokenExpiresAtMs = times.expMs ?? parsed.data.expiresAt;
              this.relayTokenIssuedAtMs = times.iatMs;
              this.relayTokenReceivedAtMs = receivedAtMs;
              this.transientRefreshFailures = 0;
              if (this.relayToken !== prev) {
                this.notifyRelayToken(this.relayToken);
              }
              this.scheduleRelayRefresh();
              return this.relayToken;
            }
          } else if (response.status === 403) {
            this.clearSignedInState(
              "Your account session expired or was revoked. Please sign in again.",
            );
            this.emitAccountChanged();
            return undefined;
          } else if (response.status !== 401) {
            this.scheduleTransientRetry(response.headers.get("retry-after"));
            return this.relayToken;
          }
        } catch {
          this.scheduleTransientRetry();
          return this.relayToken;
        }
      }

      const ok = await this.refreshSession();
      return ok ? this.relayToken : undefined;
    };

    const run = execute().finally(() => {
      if (this.inflightRelayRefresh === run) {
        this.inflightRelayRefresh = undefined;
      }
    });
    this.inflightRelayRefresh = run;
    return run;
  }

  /**
   * Mint or reuse an isolated short-lived `signalToken` (`aud: codexhost-signal`) bound to `deviceId`.
   * Reuses an existing valid `accessToken` (0 D1 writes) or performs an on-demand refresh once.
   */
  async mintSignalToken(
    deviceId: string,
    options?: {
      clientRole?: "host" | "client" | undefined;
      forceRefresh?: boolean | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<MintedSignalToken> {
    if (this.closed) {
      throw new RpcError("account/closed", "Account client is closed", {});
    }
    if (!this.session.refreshToken) {
      throw new RpcError("account/signed-out", "Not signed in to a CodexHost account.", {});
    }
    const trimmedDeviceId = deviceId.trim();
    if (!trimmedDeviceId) {
      throw new RpcError("account/invalid-device-id", "Device ID is required for signalToken.", {});
    }

    const remainingRetryAfterMs = this.signalTokenRetryAfterUntilMs - this.now();
    if (remainingRetryAfterMs > 0 && this.signalTokenRetryAfterError === "signal_disabled") {
      throw new RpcError(
        "account/signal-token-failed",
        `Signal token minting backed off (${this.signalTokenRetryAfterError})`,
        {
          status: this.signalTokenRetryAfterStatus,
          error: this.signalTokenRetryAfterError,
          retryAfterMs: remainingRetryAfterMs,
          rateLimited: true,
        },
      );
    }

    const cached = this.signalTokensByDevice.get(trimmedDeviceId);
    if (
      !options?.forceRefresh &&
      cached &&
      !this.isTokenExpiringSoon(cached.expiresAtMs, cached.issuedAtMs, cached.receivedAtMs)
    ) {
      return cached;
    }

    if (remainingRetryAfterMs > 0) {
      throw new RpcError(
        "account/signal-token-failed",
        `Signal token minting backed off (${this.signalTokenRetryAfterError})`,
        {
          status: this.signalTokenRetryAfterStatus,
          error: this.signalTokenRetryAfterError,
          retryAfterMs: remainingRetryAfterMs,
          rateLimited: true,
        },
      );
    }

    if (!options?.forceRefresh) {
      const inflight = this.inflightSignalMints.get(trimmedDeviceId);
      if (inflight) return inflight;
    }

    const currentAuthGeneration = this.authGeneration;
    const execute = async (): Promise<MintedSignalToken> => {
      const response = await this.fetchAuthorized("/v1/signal/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deviceId: trimmedDeviceId,
          ...(options?.clientRole ? { clientRole: options.clientRole } : {}),
        }),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (!response.ok) {
        let errorCode = `http_${String(response.status)}`;
        let retryAfterMs = 0;
        const retryHeader = response.headers.get("retry-after")?.trim();
        if (retryHeader) {
          const secs = Number(retryHeader);
          if (Number.isFinite(secs) && secs > 0) {
            retryAfterMs = Math.min(30 * 60_000, Math.round(secs * 1000));
          } else {
            const parsedDate = Date.parse(retryHeader);
            if (Number.isFinite(parsedDate) && parsedDate > this.now()) {
              retryAfterMs = Math.min(30 * 60_000, parsedDate - this.now());
            }
          }
        }
        try {
          const errJson = (await response.json()) as { error?: unknown; retryAfterSec?: unknown };
          if (typeof errJson?.error === "string" && errJson.error.trim()) {
            errorCode = errJson.error.trim();
          }
          if (
            retryAfterMs === 0 &&
            typeof errJson?.retryAfterSec === "number" &&
            Number.isFinite(errJson.retryAfterSec) &&
            errJson.retryAfterSec > 0
          ) {
            retryAfterMs = Math.min(30 * 60_000, Math.round(errJson.retryAfterSec * 1000));
          }
        } catch {
          // ignore non-json error body
        }
        if (errorCode === "signal_disabled") {
          this.signalTokensByDevice.clear();
        }
        if (retryAfterMs > 0) {
          this.signalTokenRetryAfterUntilMs = Math.max(
            this.signalTokenRetryAfterUntilMs,
            this.now() + retryAfterMs,
          );
          this.signalTokenRetryAfterStatus = response.status;
          this.signalTokenRetryAfterError = errorCode;
        }
        throw new RpcError(
          "account/signal-token-failed",
          `Failed to mint signalToken (${errorCode})`,
          {
            status: response.status,
            error: errorCode,
            ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
          },
        );
      }

      this.signalTokenRetryAfterUntilMs = 0;

      const parsed = signalTokenResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw new RpcError("account/invalid-response", "Invalid signalToken response payload.", {});
      }

      const receivedAtMs = this.now();
      const times = parseJwtTimesMs(parsed.data.signalToken);
      const minted: MintedSignalToken = {
        signalToken: parsed.data.signalToken,
        expiresAtMs: times.expMs ?? parsed.data.expiresAt,
        ...(times.iatMs !== undefined ? { issuedAtMs: times.iatMs } : {}),
        receivedAtMs,
        signalUrl: parsed.data.signalUrl,
        keepaliveIntervalMs: parsed.data.keepaliveIntervalMs ?? 60_000,
        onlineTimeoutMs: parsed.data.onlineTimeoutMs ?? 150_000,
        directoryRenewIntervalMs: parsed.data.directoryRenewIntervalMs ?? 24 * 60 * 60 * 1000,
      };
      if (
        !this.closed &&
        this.authGeneration === currentAuthGeneration &&
        Boolean(this.session.refreshToken)
      ) {
        this.signalTokensByDevice.set(trimmedDeviceId, minted);
      }
      return minted;
    };

    const run = execute().finally(() => {
      if (this.inflightSignalMints.get(trimmedDeviceId) === run) {
        this.inflightSignalMints.delete(trimmedDeviceId);
      }
    });
    this.inflightSignalMints.set(trimmedDeviceId, run);
    return run;
  }

  async fetchAuthorized(path: string, init: RequestInit = {}): Promise<Response> {
    const url =
      path.startsWith("http://") || path.startsWith("https://")
        ? path
        : `${this.serviceUrl}${path.startsWith("/") ? path : `/${path}`}`;

    const sendWithToken = async (token: string): Promise<Response> => {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${token}`);
      return this.fetchImpl(url, { ...init, headers });
    };

    const token = await this.ensureValidAccessToken(false);
    let response = await sendWithToken(token);
    if (response.status === 401 && this.session.refreshToken) {
      void response.body?.cancel().catch(() => undefined);
      const refreshed = await this.refreshSession();
      if (refreshed && this.accessToken) {
        response = await sendWithToken(this.accessToken);
      }
    }
    return response;
  }

  async fetchProfileAndUsage(
    signal?: AbortSignal,
  ): Promise<{ user: AccountUserProfile; syncUsage?: SyncUsage | undefined }> {
    const response = await this.fetchAuthorized("/v1/me", {
      method: "GET",
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw new RpcError(
        "account/request-failed",
        `Failed to fetch account profile (HTTP ${String(response.status)})`,
        { status: response.status },
      );
    }
    const parsed = meResponseSchema.parse(await response.json());
    if (JSON.stringify(parsed.user) !== JSON.stringify(this.session.user)) {
      this.session = this.store.update((current) => ({
        ...current,
        user: parsed.user,
      }));
      this.emitAccountChanged();
    }
    return parsed;
  }

  async logout(): Promise<AccountStatusSnapshot> {
    this.authGeneration += 1;
    this.cancelPendingLoginInternal(false);
    if (this.session.refreshToken || this.accessToken) {
      await Promise.allSettled(
        [...this.beforeLogoutHooks].map((hook) => hook().catch(() => undefined)),
      );
    }
    const refreshToken = this.session.refreshToken;
    const accessToken = this.accessToken;
    this.clearSignedInState(undefined);
    this.emitAccountChanged();

    if (refreshToken || accessToken) {
      try {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (accessToken) headers.authorization = `Bearer ${accessToken}`;
        await this.fetchImpl(`${this.serviceUrl}/v1/auth/logout`, {
          method: "POST",
          headers,
          body: JSON.stringify(refreshToken ? { refreshToken } : {}),
        });
      } catch {
        // Local logout always succeeds even when offline.
      }
    }
    return this.status();
  }

  async deleteAccount(): Promise<AccountStatusSnapshot> {
    if (!this.session.refreshToken) {
      throw new RpcError("account/signed-out", "Not signed in to a CodexHost account.", {});
    }
    const response = await this.fetchAuthorized("/v1/me", { method: "DELETE" });
    if (!response.ok) {
      throw new RpcError(
        "account/delete-failed",
        `Failed to delete account (HTTP ${String(response.status)})`,
        { status: response.status },
      );
    }
    this.authGeneration += 1;
    this.cancelPendingLoginInternal(false);
    this.clearRefreshTimer();
    this.accessToken = undefined;
    this.accessTokenExpiresAtMs = undefined;
    this.accessTokenIssuedAtMs = undefined;
    this.accessTokenReceivedAtMs = undefined;
    this.relayToken = undefined;
    this.relayTokenExpiresAtMs = undefined;
    this.relayTokenIssuedAtMs = undefined;
    this.relayTokenReceivedAtMs = undefined;
    this.signalTokensByDevice.clear();
    this.inflightSignalMints.clear();
    this.signalTokenRetryAfterUntilMs = 0;
    this.lastRefreshSucceededAtMs = undefined;
    this.lastError = undefined;
    this.session = this.store.resetAll();
    this.notifyRelayToken("");
    this.options.onAccountDeleted?.();
    this.notifySignedOut();
    this.emitAccountChanged();
    return this.status();
  }
}
