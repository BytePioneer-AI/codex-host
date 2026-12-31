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
const DEFAULT_CLOSE_DRAIN_TIMEOUT_MS = 8_000;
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

interface LoginConstraint {
  readonly expectedUserId: string;
  readonly expiresAt: number;
  readonly onConflict: () => void;
  readonly signal: AbortSignal;
}

const shareTokenResponseSchema = z.object({
  ok: z.literal(true).optional(),
  shareToken: z.string().min(1),
  expiresAt: z.number().positive(),
});

export interface AccountClientOptions {
  data: DataDir;
  events?: Pick<EventHub, "emit"> | undefined;
  serviceUrl?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  clientName?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
  refreshLeadMs?: number | undefined;
  closeDrainTimeoutMs?: number | undefined;
  minPollIntervalMs?: number | undefined;
  now?: (() => number) | undefined;
  onRelayTokenChanged?: ((relayToken: string) => void) | undefined;
  /** Returns true only when Official Relay v2 is active and needs 1h `relayToken` renewal. */
  isOfficialRelayActive?: (() => boolean) | undefined;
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
  private readonly closeDrainTimeoutMs: number;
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

  private startingLogin:
    { controller: AbortController; binding: boolean; expiryTimer?: NodeJS.Timeout } | undefined;
  private pendingLogin:
    | {
        info: PendingDeviceLogin;
        constraint: LoginConstraint | undefined;
        approved?: z.infer<typeof authRefreshResponseSchema>;
        deviceCode: string;
        expiresAtMs: number;
        intervalMs: number;
        abortController: AbortController;
        timer: NodeJS.Timeout | undefined;
        expiryTimer?: NodeJS.Timeout;
      }
    | undefined;

  private refreshTimer: NodeJS.Timeout | undefined;
  private inflightRefresh: Promise<boolean> | undefined;
  private inflightRefreshAbort: AbortController | undefined;
  private transientRefreshFailures = 0;
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(private readonly options: AccountClientOptions) {
    this.store = new AccountSessionStore(options.data);
    this.session = this.store.load();
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.clientName = options.clientName ?? defaultClientName();
    this.refreshLeadMs = Math.max(0, options.refreshLeadMs ?? DEFAULT_REFRESH_LEAD_MS);
    this.closeDrainTimeoutMs = Math.max(
      10,
      options.closeDrainTimeoutMs ?? DEFAULT_CLOSE_DRAIN_TIMEOUT_MS,
    );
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

  start(): void {
    if (this.isClosedOrClosing()) return;
    if (this.session.refreshToken && this.isOfficialRelayActive()) {
      void this.refreshSession().catch(() => undefined);
    }
  }

  /** Reconcile the 1h `relayToken` renewal timer when Official Relay v2 turns on or off. */
  notifyOfficialRelayActivityChanged(): void {
    if (this.isClosedOrClosing()) return;
    if (!this.isOfficialRelayActive() || !this.session.refreshToken) {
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
      void this.refreshSession().catch(() => undefined);
      return;
    }
    this.scheduleRefresh();
  }

  private isOfficialRelayActive(): boolean {
    return this.options.isOfficialRelayActive?.() === true;
  }

  private isClosedOrClosing(): boolean {
    return this.closed || this.closePromise !== undefined;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (this.closePromise) return this.closePromise;
    this.cancelPendingLoginInternal(false);
    this.clearRefreshTimer();

    const inflightRefresh = this.inflightRefresh;
    const inflightRefreshAbort = this.inflightRefreshAbort;
    this.closePromise = (async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        if (inflightRefresh) {
          const timeout = new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              this.closed = true;
              inflightRefreshAbort?.abort();
              resolve();
            }, this.closeDrainTimeoutMs);
          });
          await Promise.race([inflightRefresh.catch(() => undefined), timeout]);
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        this.closed = true;
      }
    })();
    await this.closePromise;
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

  /** Return a valid `relayToken`, refreshing the account session on demand when missing or expiring soon. */
  async ensureValidRelayToken(forceRefresh = false): Promise<string | undefined> {
    if (this.isClosedOrClosing() || !this.session.refreshToken) return undefined;
    const recentlyRefreshed =
      this.lastRefreshSucceededAtMs !== undefined &&
      this.now() - this.lastRefreshSucceededAtMs < MIN_REFRESH_DELAY_MS;
    const needsRefresh =
      forceRefresh ||
      (!recentlyRefreshed &&
        (!this.relayToken ||
          this.isTokenExpiringSoon(
            this.relayTokenExpiresAtMs,
            this.relayTokenIssuedAtMs,
            this.relayTokenReceivedAtMs,
          )));
    if (needsRefresh) {
      await this.refreshSession();
    }
    if (!this.relayToken) return undefined;
    const remainingMs = this.tokenRemainingMs(
      this.relayTokenExpiresAtMs,
      this.relayTokenIssuedAtMs,
      this.relayTokenReceivedAtMs,
    );
    return remainingMs !== undefined && remainingMs <= 0 ? undefined : this.relayToken;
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
      // Only the SSH binding flow explains that approval also enables Relay.
      ...(this.pendingLogin && !this.pendingLogin.constraint
        ? { pendingDeviceCode: this.pendingLogin.info }
        : {}),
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

  private scheduleRefresh(): void {
    this.clearRefreshTimer();
    if (this.isClosedOrClosing() || !this.session.refreshToken || !this.isOfficialRelayActive()) {
      return;
    }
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
      if (!this.isClosedOrClosing() && this.session.refreshToken && this.isOfficialRelayActive()) {
        void this.refreshSession().catch(() => undefined);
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
    this.scheduleRefresh();
  }

  private clearSignedInState(errorMessage?: string): void {
    this.clearRefreshTimer();
    this.transientRefreshFailures = 0;
    this.accessToken = undefined;
    this.accessTokenExpiresAtMs = undefined;
    this.accessTokenIssuedAtMs = undefined;
    this.accessTokenReceivedAtMs = undefined;
    this.relayToken = undefined;
    this.relayTokenExpiresAtMs = undefined;
    this.relayTokenIssuedAtMs = undefined;
    this.relayTokenReceivedAtMs = undefined;
    this.lastRefreshSucceededAtMs = undefined;
    this.lastError = errorMessage;
    this.session = this.store.clearAuth();
    // Notify listeners so any online official relay clears its relayToken even if in-memory token was empty.
    this.notifyRelayToken("");
    this.notifySignedOut();
  }

  private clearPendingLogin(): void {
    clearTimeout(this.pendingLogin?.timer);
    clearTimeout(this.pendingLogin?.expiryTimer);
    this.pendingLogin = undefined;
  }

  private cancelStartingLogin(): void {
    const starting = this.startingLogin;
    this.startingLogin = undefined;
    clearTimeout(starting?.expiryTimer);
    starting?.controller.abort();
  }

  private cancelPendingLoginInternal(emitEvent: boolean): void {
    this.cancelStartingLogin();
    if (!this.pendingLogin) return;
    const pending = this.pendingLogin;
    this.clearPendingLogin();
    pending.abortController.abort();
    if (emitEvent) {
      this.emitAccountChanged();
    }
  }

  get loginInProgress(): boolean {
    return !!(this.startingLogin || this.pendingLogin);
  }

  ownsBindingLogin(login: PendingDeviceLogin | undefined): boolean {
    return !!this.pendingLogin?.constraint && this.pendingLogin.info === login;
  }

  cancelBindingLogin(login: PendingDeviceLogin | undefined): void {
    if (this.ownsBindingLogin(login)) this.cancelPendingLoginInternal(true);
  }

  // A stale settings page must not replace or cancel an SSH device authorization.
  private assertNoBindingLogin(): void {
    if (this.startingLogin?.binding || this.pendingLogin?.constraint)
      throw new RpcError("account/busy", "SSH account binding is in progress", {});
  }

  /** Only the owning SSH binding can confirm a staged device login. */
  deviceLoginApproval(
    login: PendingDeviceLogin,
    mode: "check" | "commit",
  ): "expired" | "pending" | "approved" {
    const pending = this.pendingLogin;
    if (!pending?.constraint || pending.info !== login) return "expired";
    if (this.now() >= pending.expiresAtMs) {
      this.cancelPendingLoginInternal(true);
      return "expired";
    }
    if (!pending.approved) return "pending";
    if (mode === "commit") {
      this.cancelPendingLoginInternal(false);
      this.applySessionTokens(pending.approved);
      this.emitAccountChanged();
    }
    return "approved";
  }

  async loginStart(constraint?: LoginConstraint): Promise<PendingDeviceLogin> {
    if (this.isClosedOrClosing()) {
      throw new RpcError("account/closed", "Account client is closed", {});
    }
    this.assertNoBindingLogin();
    if (constraint && (this.loginInProgress || this.status().state !== "signed-out"))
      throw new RpcError("account/busy", "Account login is unavailable", {});
    this.cancelPendingLoginInternal(false);
    const controller = new AbortController();
    this.startingLogin = { controller, binding: !!constraint };
    if (constraint) {
      this.startingLogin.expiryTimer = setTimeout(() => {
        if (this.startingLogin?.controller === controller) this.cancelStartingLogin();
      }, constraint.expiresAt - this.now()).unref();
    }
    const signal = constraint
      ? AbortSignal.any([controller.signal, constraint.signal])
      : controller.signal;
    try {
      return await this.beginLogin(signal, constraint);
    } finally {
      if (this.startingLogin?.controller === controller) {
        clearTimeout(this.startingLogin.expiryTimer);
        this.startingLogin = undefined;
      }
    }
  }

  private async beginLogin(
    signal: AbortSignal,
    constraint?: LoginConstraint,
  ): Promise<PendingDeviceLogin> {
    this.lastError = undefined;

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.serviceUrl}/v1/device/start`, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientKind: "web",
          clientName: this.clientName,
        }),
      });
    } catch (error) {
      signal.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = `Unable to reach account service: ${message}`;
      this.emitAccountChanged();
      throw new RpcError("account/network-error", this.lastError, {});
    }

    if (constraint) signal.throwIfAborted();
    if (!response.ok) {
      const message = `Failed to start device login (HTTP ${String(response.status)})`;
      this.lastError = message;
      this.emitAccountChanged();
      throw new RpcError("account/login-start-failed", message, { status: response.status });
    }

    const parsed = deviceStartResponseSchema.safeParse(await response.json());
    signal.throwIfAborted();
    if (!parsed.success) {
      const message = "Invalid device login response from account service";
      this.lastError = message;
      this.emitAccountChanged();
      throw new RpcError("account/invalid-response", message, {});
    }

    const nowMs = this.now();
    const expiresAtMs = Math.min(
      nowMs + parsed.data.expiresIn * 1000,
      constraint?.expiresAt ?? Infinity,
    );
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
    const pending: NonNullable<AccountClient["pendingLogin"]> = {
      info,
      constraint,
      deviceCode: parsed.data.deviceCode,
      expiresAtMs,
      intervalMs,
      abortController,
      timer: undefined,
    };
    this.pendingLogin = pending;
    if (constraint) {
      // SSH cancellation may never arrive, even while a device poll is stalled.
      pending.expiryTimer = setTimeout(() => {
        if (this.pendingLogin === pending) this.cancelPendingLoginInternal(true);
      }, expiresAtMs - this.now()).unref();
    }
    this.emitAccountChanged();
    this.scheduleNextDevicePoll(pending);
    return info;
  }

  private scheduleNextDevicePoll(pending: NonNullable<AccountClient["pendingLogin"]>): void {
    if (
      this.isClosedOrClosing() ||
      this.pendingLogin !== pending ||
      pending.abortController.signal.aborted
    ) {
      return;
    }
    const remainingMs = pending.expiresAtMs - this.now();
    if (remainingMs <= 0) {
      this.clearPendingLogin();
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
    if (
      this.isClosedOrClosing() ||
      this.pendingLogin !== pending ||
      pending.abortController.signal.aborted
    ) {
      return;
    }
    if (this.now() >= pending.expiresAtMs) {
      this.clearPendingLogin();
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

      if (
        this.isClosedOrClosing() ||
        this.pendingLogin !== pending ||
        pending.abortController.signal.aborted
      ) {
        return;
      }

      if (response.status === 400 || response.status === 404 || response.status === 410) {
        this.clearPendingLogin();
        this.lastError = "Device login code expired or is invalid. Please try again.";
        this.emitAccountChanged();
        return;
      }

      if (!response.ok) {
        this.scheduleNextDevicePoll(pending);
        return;
      }

      const parsed = devicePollResponseSchema.safeParse(await response.json());
      if (this.pendingLogin !== pending || this.closed) return;
      if (pending.constraint && this.now() >= pending.expiresAtMs) {
        this.cancelPendingLoginInternal(true);
        return;
      }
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
        this.clearPendingLogin();
        this.lastError = "Device login code expired. Please try again.";
        this.emitAccountChanged();
        return;
      }
      if (result.status === "denied") {
        this.clearPendingLogin();
        this.lastError = "Sign-in request was denied.";
        this.emitAccountChanged();
        return;
      }

      // status === "approved"
      if (!result.refreshToken || !result.accessToken || !result.user) {
        this.clearPendingLogin();
        this.lastError = "Account service returned an incomplete sign-in response.";
        this.emitAccountChanged();
        return;
      }

      if (pending.constraint && result.user.id !== pending.constraint.expectedUserId) {
        this.clearPendingLogin();
        pending.constraint.onConflict();
        this.emitAccountChanged();
        return;
      }
      const tokens = {
        refreshToken: result.refreshToken,
        accessToken: result.accessToken,
        relayToken: result.relayToken,
        user: result.user,
      };
      if (pending.constraint) {
        pending.approved = tokens;
        return;
      }
      this.clearPendingLogin();
      this.applySessionTokens(tokens);
      this.emitAccountChanged();
    } catch (error) {
      if (
        pending.abortController.signal.aborted ||
        this.isClosedOrClosing() ||
        this.pendingLogin !== pending
      ) {
        return;
      }
      if (error instanceof Error && error.name === "AbortError") {
        return;
      }
      this.scheduleNextDevicePoll(pending);
    }
  }

  loginCancel(): AccountStatusSnapshot {
    this.assertNoBindingLogin();
    this.cancelPendingLoginInternal(true);
    return this.status();
  }

  async refreshSession(): Promise<boolean> {
    if (this.isClosedOrClosing()) return false;
    if (this.inflightRefresh) return this.inflightRefresh;

    const currentRefreshToken = this.session.refreshToken;
    if (!currentRefreshToken) return false;

    const controller = new AbortController();
    const { signal } = controller;
    const execute = async (): Promise<boolean> => {
      try {
        const response = await this.fetchImpl(`${this.serviceUrl}/v1/auth/refresh`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ refreshToken: currentRefreshToken }),
          signal,
        });

        if (this.closed || signal.aborted) return false;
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
          this.scheduleTransientRetry(response.headers.get("retry-after"));
          return false;
        }

        const parsed = authRefreshResponseSchema.safeParse(await response.json());
        if (this.closed || signal.aborted) return false;
        if (!parsed.success) {
          this.scheduleTransientRetry();
          return false;
        }

        this.transientRefreshFailures = 0;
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
        if (!this.isClosedOrClosing()) {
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
          this.inflightRefreshAbort = undefined;
        }
      }
    };

    const run = execute();

    this.inflightRefresh = run;
    this.inflightRefreshAbort = controller;
    return run;
  }

  private scheduleTransientRetry(retryAfterHeader?: string | null): void {
    if (this.isClosedOrClosing() || !this.session.refreshToken || !this.isOfficialRelayActive()) {
      return;
    }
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
      if (!this.isClosedOrClosing() && this.session.refreshToken && this.isOfficialRelayActive()) {
        void this.refreshSession().catch(() => undefined);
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
        throw new RpcError(
          "account/auth-expired",
          this.lastError ?? "Account session expired or could not be refreshed.",
          {},
        );
      }
    }
    return this.accessToken!;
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

  async requestShareToken(
    signal?: AbortSignal,
  ): Promise<{ shareToken: string; expiresAt: number }> {
    const response = await this.fetchAuthorized("/v1/share-token", {
      method: "POST",
      ...(signal ? { signal } : {}),
    });
    if (response.status === 401 || response.status === 403) {
      throw new RpcError(
        "account/auth-expired",
        `Account authorization rejected when requesting share token (HTTP ${String(response.status)})`,
        { status: response.status },
      );
    }
    if (!response.ok) {
      throw new RpcError(
        "account/request-failed",
        `Failed to issue share token (HTTP ${String(response.status)})`,
        { status: response.status },
      );
    }
    const parsed = shareTokenResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      throw new RpcError(
        "account/invalid-response",
        "Invalid share token response from account service",
        {},
      );
    }
    return {
      shareToken: parsed.data.shareToken,
      expiresAt: parsed.data.expiresAt,
    };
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
