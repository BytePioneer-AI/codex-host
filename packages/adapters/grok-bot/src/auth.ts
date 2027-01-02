// SPDX-License-Identifier: LGPL-3.0-only

import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  createAuthSlotStore,
  parseHarnessAccountBalance,
  parseHarnessAccountCredits,
  SanitizedAuthError,
  authErrorFields,
  type AuthSlotIndex,
  type AuthSlotMetadata,
  type AuthSlotStore,
  type HarnessAuthCapability,
} from "@codexhost/harness-adapter";
import {
  harnessAdapterAuthStatusSchema,
  harnessIdSchema,
  type AccountBalanceSnapshot,
  type AccountCreditsSnapshot,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthDiagnostic,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import {
  GROK_LOGIN_BASE,
  REFRESH_MARGIN_MS,
  buildGrokLoginUrl,
  createGrokPkce,
  extractAccountHandleFromJwt,
  extractEmailFromJwt,
  parseGrokCredentialInput,
  parseSandTokens,
  refreshGrokToken,
  tokenExpiresAtMs,
  type GrokSandTokens,
} from "./auth-tokens.js";
import { GROK_API_BASE, GROK_SERVICE, createGrokMachineId } from "./checksum.js";
import { GrokConnectClient } from "./connect-client.js";
import { sanitizeGrokDiagnostic } from "./errors.js";
import {
  discoverLocalDesktopCredential,
  type LocalDesktopDiscoveryFailureReason,
  type LocalDesktopDiscoveryOptions,
  type SafeStoragePasswordReader,
} from "./local-desktop-auth.js";

export const GROK_BOT_HARNESS_ID = harnessIdSchema.parse("grok-bot");
export const GROK_BOT_PKCE_METHOD_ID = "grok-bot-pkce";
export const GROK_BOT_SECRET_METHOD_ID = "grok-bot-secret";
export const GROK_BOT_LOCAL_DESKTOP_METHOD_ID = "import-local-desktop";
const SLOT_PAYLOAD_FILE = "credentials.json";

const GROK_BOT_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: GROK_BOT_PKCE_METHOD_ID,
    label: "Browser Sign-In",
    description:
      "Open your browser to authorize Grok Bot with one click. No system Keychain prompt required.",
    primitive: "browser-oauth",
    supportsAddSlot: true,
    remoteSupported: true,
    localizations: {
      en: {
        label: "Browser Sign-In",
        description:
          "Open your browser to authorize Grok Bot with one click. No system Keychain prompt required.",
      },
      "zh-CN": {
        label: "浏览器登录",
        description: "打开浏览器一键确认授权即可登录 Grok Bot，无需访问系统钥匙串。",
      },
    },
  },
  {
    id: GROK_BOT_LOCAL_DESKTOP_METHOD_ID,
    label: "Import from Desktop App",
    description:
      "Reuse the account already signed in to the local Grok Bot app. On macOS, approve the Keychain prompt (Always Allow) once.",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: false,
    localizations: {
      en: {
        label: "Import from Desktop App",
        description:
          "Reuse the account already signed in to the local Grok Bot app. On macOS, approve the Keychain prompt (Always Allow) once.",
      },
      "zh-CN": {
        label: "从桌面端导入",
        description:
          "复用本机 Grok Bot 桌面端已登录账号；macOS 首次导入请在系统钥匙串弹窗点「始终允许」。",
      },
    },
    fields: [
      {
        id: "label",
        label: "Account Label (Optional)",
        type: "text",
        required: false,
        placeholder: "Local Grok Bot",
        placeholderLocalizations: {
          en: "Local Grok Bot",
          "zh-CN": "例如：本机 Grok Bot",
        },
        localizations: {
          en: { label: "Account Label (Optional)" },
          "zh-CN": { label: "账号备注（可选）" },
        },
      },
    ],
  },
  {
    id: GROK_BOT_SECRET_METHOD_ID,
    label: "Paste Credentials",
    description:
      "For remote or headless setups: paste a Grok Bot token, session cookie, or API key. Verified before saving.",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    localizations: {
      en: {
        label: "Paste Credentials",
        description:
          "For remote or headless setups: paste a Grok Bot token, session cookie, or API key. Verified before saving.",
      },
      "zh-CN": {
        label: "手动粘贴凭证",
        description:
          "适用于远程或无浏览器环境：粘贴 Grok Bot Token、Cookie 或 API Key，验证有效后再保存。",
      },
    },
    fields: [
      {
        id: "credential",
        label: "Token, Cookie, or API Key",
        type: "secret",
        required: true,
        placeholder: "Paste token JSON, cookie, or API key",
        placeholderLocalizations: {
          en: "Paste token JSON, cookie, or API key",
          "zh-CN": "粘贴 Token JSON、Cookie 或 API Key",
        },
        localizations: {
          en: { label: "Token, Cookie, or API Key" },
          "zh-CN": { label: "Token、Cookie 或 API Key" },
        },
      },
      {
        id: "label",
        label: "Account Label (Optional)",
        type: "text",
        required: false,
        placeholder: "Work Grok Bot",
        placeholderLocalizations: {
          en: "Work Grok Bot",
          "zh-CN": "例如：常用 Grok Bot",
        },
        localizations: {
          en: { label: "Account Label (Optional)" },
          "zh-CN": { label: "账号备注（可选）" },
        },
      },
    ],
  },
];

export interface GrokSlotCredentialPayload {
  readonly tokens: GrokSandTokens;
  readonly machineId: string;
}

export interface GrokActiveCredential {
  readonly slotId: string;
  readonly revision: number;
  readonly tokens: GrokSandTokens;
  readonly machineId: string;
}

export interface GrokActiveSlotSummary extends GrokActiveCredential {
  readonly email?: string | undefined;
  readonly label?: string | undefined;
  readonly plan?: string | undefined;
}

export interface GrokSlotQuotaUpdate {
  readonly credits?: AccountCreditsSnapshot | undefined;
  readonly balance?: AccountBalanceSnapshot | undefined;
  readonly plan?: string | undefined;
  readonly email?: string | undefined;
  readonly observedAt?: string | undefined;
}

export interface GrokBotAuthOptions {
  readonly authSlotsDir?: string | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly loginBaseUrl?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly openLocalUrl?: ((url: string) => Promise<void>) | undefined;
  readonly now?: (() => Date) | undefined;
  readonly pollInitialDelayMs?: number | undefined;
  readonly pollMaxDelayMs?: number | undefined;
  readonly pollMaxAttempts?: number | undefined;
  readonly onCredentialChanged?: (() => void) | undefined;
  readonly desktopAppDataDir?: string | undefined;
  readonly readSafeStoragePassword?: SafeStoragePasswordReader | undefined;
  readonly localDesktopDiscovery?: LocalDesktopDiscoveryOptions | undefined;
}

type PkceLoginSnapshot = HarnessAuthActiveLogin & { authDiagnostic?: HarnessAuthDiagnostic };

function redactGrokAuthError(value: string): string {
  return sanitizeGrokDiagnostic(value, 8000) ?? "";
}

interface ActivePkceLogin {
  readonly loginId: string;
  readonly methodId: string;
  readonly verificationUri: string;
  readonly addAsNewSlot: boolean;
  readonly customLabel?: string | undefined;
  readonly abortController: AbortController;
  readonly startedRevision: number;
  state: HarnessAuthActiveLogin["state"];
  error?: SanitizedAuthError;
  finished: Promise<void>;
}

interface SharedLocalDiscoveryState {
  attempted: boolean;
  rejectedReason: "keychainDenied" | "keychainTimeout" | null;
}

const sharedLocalDiscoveryInFlight = new Map<string, Promise<GrokActiveCredential | null>>();
const sharedLocalDiscoveryState = new Map<string, SharedLocalDiscoveryState>();

function getSharedDiscoveryState(scopeKey: string): SharedLocalDiscoveryState {
  let state = sharedLocalDiscoveryState.get(scopeKey);
  if (!state) {
    state = { attempted: false, rejectedReason: null };
    sharedLocalDiscoveryState.set(scopeKey, state);
  }
  return state;
}

export class GrokBotAuthManager implements HarnessAuthCapability {
  readonly #store: AuthSlotStore | null;
  readonly #discoveryScopeKey: string;
  readonly #apiBaseUrl: string;
  readonly #loginBaseUrl: string;
  readonly #fetchImpl: typeof fetch;
  readonly #openLocalUrl: ((url: string) => Promise<void>) | undefined;
  readonly #now: () => Date;
  readonly #pollInitialDelayMs: number;
  readonly #pollMaxDelayMs: number;
  readonly #pollMaxAttempts: number;
  readonly #onCredentialChanged: (() => void) | undefined;
  readonly #localDesktopOptions: LocalDesktopDiscoveryOptions;

  readonly #memorySlots = new Map<
    string,
    { meta: AuthSlotMetadata; payload: GrokSlotCredentialPayload }
  >();
  #memoryActiveSlotId: string | undefined;
  #cachedActiveSlotId: string | undefined;
  #cachedActiveSlotIdLoaded = false;
  #credentialRevision = 0;
  #activeLogin: ActivePkceLogin | null = null;
  #lastTerminalLogin: PkceLoginSnapshot | null = null;
  #refreshInFlight: {
    slotId: string;
    revision: number;
    promise: Promise<GrokActiveCredential | null>;
  } | null = null;
  #lastDiscoveryFailureReason: LocalDesktopDiscoveryFailureReason | null = null;
  #disposed = false;

  constructor(options: GrokBotAuthOptions = {}) {
    this.#discoveryScopeKey = options.authSlotsDir
      ? `dir:${path.resolve(options.authSlotsDir)}`
      : `mem:${randomUUID()}`;
    this.#apiBaseUrl = (options.apiBaseUrl ?? GROK_API_BASE).replace(/\/+$/u, "");
    this.#loginBaseUrl = (options.loginBaseUrl ?? GROK_LOGIN_BASE).replace(/\/+$/u, "");
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#openLocalUrl = options.openLocalUrl;
    this.#now = options.now ?? (() => new Date());
    this.#pollInitialDelayMs = options.pollInitialDelayMs ?? 900;
    this.#pollMaxDelayMs = options.pollMaxDelayMs ?? 6_000;
    this.#pollMaxAttempts = options.pollMaxAttempts ?? 180;
    this.#onCredentialChanged = options.onCredentialChanged;
    this.#localDesktopOptions = {
      ...options.localDesktopDiscovery,
      ...(options.desktopAppDataDir !== undefined
        ? { desktopAppDataDir: options.desktopAppDataDir }
        : {}),
      ...(options.readSafeStoragePassword !== undefined
        ? { readSafeStoragePassword: options.readSafeStoragePassword }
        : {}),
    };
    this.#store = options.authSlotsDir
      ? createAuthSlotStore({
          harnessId: GROK_BOT_HARNESS_ID,
          authSlotsDir: options.authSlotsDir,
          now: this.#now,
        })
      : null;
  }

  get credentialRevision(): number {
    return this.#credentialRevision;
  }

  getActiveSlotIdSync(): string | undefined {
    if (!this.#store) {
      return this.#memoryActiveSlotId && this.#memorySlots.has(this.#memoryActiveSlotId)
        ? this.#memoryActiveSlotId
        : undefined;
    }
    if (!this.#cachedActiveSlotIdLoaded) {
      this.#cachedActiveSlotIdLoaded = true;
      try {
        const indexPath = path.join(this.#store.rootDir, "index.json");
        const stat = lstatSync(indexPath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          this.#cachedActiveSlotId = undefined;
          return undefined;
        }
        const raw = readFileSync(indexPath, "utf8");
        const parsed = JSON.parse(raw) as Partial<AuthSlotIndex>;
        const activeId = typeof parsed.activeSlotId === "string" ? parsed.activeSlotId : undefined;
        const slots = Array.isArray(parsed.slots) ? parsed.slots : [];
        this.#cachedActiveSlotId =
          activeId && slots.some((slot) => slot?.id === activeId) ? activeId : undefined;
      } catch {
        this.#cachedActiveSlotId = undefined;
      }
    }
    return this.#cachedActiveSlotId;
  }

  #setCachedActiveSlotId(slotId: string | undefined): void {
    this.#cachedActiveSlotId = slotId;
    this.#cachedActiveSlotIdLoaded = true;
  }

  async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
    switch (params.action) {
      case "status":
        await this.ensureActiveOrDiscoverLocalDesktop();
        return this.#buildStatus(this.#activeLoginSnapshot());
      case "loginStart":
        return this.#loginStart(params);
      case "loginStatus":
        return this.#loginStatus(params.loginId);
      case "loginSubmit":
        throw new Error("Grok Bot authentication does not accept manual callback submissions");
      case "loginCancel":
        return this.#loginCancel(params.loginId);
      case "switchAccount":
        return this.#switchAccount(params.accountId);
      case "logout":
        return this.#logout(params.accountId);
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.#cancelActiveLogin();
  }

  async readActiveCredential(): Promise<GrokActiveCredential | null> {
    const summary = await this.readActiveSlotSummary();
    if (!summary) return null;
    return {
      slotId: summary.slotId,
      revision: summary.revision,
      tokens: summary.tokens,
      machineId: summary.machineId,
    };
  }

  async readActiveSlotSummary(): Promise<GrokActiveSlotSummary | null> {
    if (this.#store) {
      const index = await this.#store.readIndex().catch(() => null);
      const activeId = index?.activeSlotId;
      const meta = activeId ? index.slots.find((s) => s.id === activeId) : undefined;
      if (!activeId || !meta) {
        if (index) this.#setCachedActiveSlotId(undefined);
        return null;
      }
      this.#setCachedActiveSlotId(activeId);
      const payload = await this.#store
        .readSlotJson<GrokSlotCredentialPayload>(activeId, SLOT_PAYLOAD_FILE)
        .catch(() => null);
      if (!payload?.tokens?.accessToken) return null;
      return {
        slotId: activeId,
        revision: this.#credentialRevision,
        tokens: payload.tokens,
        machineId: payload.machineId || createGrokMachineId(),
        ...(meta.email ? { email: meta.email } : {}),
        ...(meta.label ? { label: meta.label } : {}),
        ...(meta.plan ? { plan: meta.plan } : {}),
      };
    }
    if (!this.#memoryActiveSlotId) return null;
    const entry = this.#memorySlots.get(this.#memoryActiveSlotId);
    if (!entry) return null;
    return {
      slotId: entry.meta.id,
      revision: this.#credentialRevision,
      tokens: entry.payload.tokens,
      machineId: entry.payload.machineId,
      ...(entry.meta.email ? { email: entry.meta.email } : {}),
      ...(entry.meta.label ? { label: entry.meta.label } : {}),
      ...(entry.meta.plan ? { plan: entry.meta.plan } : {}),
    };
  }

  async recordActiveSlotQuota(slotId: string, update: GrokSlotQuotaUpdate): Promise<void> {
    if (this.#disposed) return;
    const validCredits =
      update.credits !== undefined ? parseHarnessAccountCredits(update.credits) : null;
    const validBalance =
      update.balance !== undefined ? parseHarnessAccountBalance(update.balance) : null;
    if (!validCredits && !validBalance) return;

    const observedAt = update.observedAt?.trim() || this.#now().toISOString();
    const plan = update.plan?.trim();
    const email = update.email?.trim();

    const applyToMeta = (meta: AuthSlotMetadata): AuthSlotMetadata => {
      const next: AuthSlotMetadata = {
        ...meta,
        cachedQuotaUpdatedAt: observedAt,
        ...(plan ? { plan } : {}),
        ...(email && !meta.email ? { email } : {}),
      };
      if (validCredits) next.cachedCredits = validCredits;
      else delete next.cachedCredits;
      if (validBalance) next.cachedBalance = validBalance;
      else delete next.cachedBalance;
      return next;
    };

    const writeOp = async (): Promise<void> => {
      if (this.#store) {
        const index = await this.#store.readIndex().catch(() => null);
        if (!index || index.activeSlotId !== slotId) return;
        const pos = index.slots.findIndex((slot) => slot.id === slotId);
        if (pos < 0) return;
        index.slots[pos] = applyToMeta(index.slots[pos]!);
        await this.#store.writeIndex(index);
      } else {
        if (this.#memoryActiveSlotId !== slotId) return;
        const entry = this.#memorySlots.get(slotId);
        if (!entry) return;
        entry.meta = applyToMeta(entry.meta);
      }
    };

    if (this.#store) await this.#store.withLock(writeOp);
    else await writeOp();
  }

  get lastLocalDesktopDiscoveryFailure(): LocalDesktopDiscoveryFailureReason | null {
    return this.#lastDiscoveryFailureReason;
  }

  /**
   * Returns the active saved slot credential, or if none is configured yet, makes a best-effort
   * attempt to import and verify credentials from the local Grok Bot Desktop app.
   *
   * Single-flight + once-only attempt latch guarantees macOS Keychain prompts at most once per
   * lifecycle when needed; if denied, timed out, or invalid, automatic probes stop reprompting
   * and gracefully fall back to manual login until the user explicitly retries.
   */
  async ensureActiveOrDiscoverLocalDesktop(
    options: { credentialAccess?: "allow" | "retry" | undefined } = {},
  ): Promise<GrokActiveCredential | null> {
    const existing = await this.readActiveCredential();
    if (existing) return existing;
    if (this.#disposed) return null;

    const sharedState = getSharedDiscoveryState(this.#discoveryScopeKey);
    const isExplicitRetry = options.credentialAccess === "retry";

    const inFlight = sharedLocalDiscoveryInFlight.get(this.#discoveryScopeKey);
    if (inFlight) {
      const sharedResult = await inFlight;
      if (sharedResult) return (await this.readActiveCredential()) ?? sharedResult;
      if (sharedState.rejectedReason) {
        this.#lastDiscoveryFailureReason = sharedState.rejectedReason;
      }
      return null;
    }

    if (!isExplicitRetry && sharedState.attempted) {
      if (sharedState.rejectedReason) {
        this.#lastDiscoveryFailureReason = sharedState.rejectedReason;
      }
      return null;
    }
    if (!isExplicitRetry && sharedState.rejectedReason !== null) {
      this.#lastDiscoveryFailureReason = sharedState.rejectedReason;
      return null;
    }

    const run = (async (): Promise<GrokActiveCredential | null> => {
      try {
        const rechecked = await this.readActiveCredential();
        if (rechecked) return rechecked;
        const discovered = await discoverLocalDesktopCredential({
          ...this.#localDesktopOptions,
          allowKeychainPrompt: true,
        });
        if (!discovered.ok) {
          this.#lastDiscoveryFailureReason = discovered.reason;
          if (discovered.reason === "keychainDenied" || discovered.reason === "keychainTimeout") {
            sharedState.rejectedReason = discovered.reason;
          }
          return null;
        }
        if (this.#disposed) return null;
        const machineId = createGrokMachineId();
        try {
          await this.#verifyLiveness(discovered.credential.tokens, machineId);
        } catch {
          this.#lastDiscoveryFailureReason = null;
          return null;
        }
        if (this.#disposed) return null;
        sharedState.rejectedReason = null;
        this.#lastDiscoveryFailureReason = null;
        await this.#saveVerifiedSlot(discovered.credential.tokens, {
          addAsNewSlot: false,
          customLabel: "Grok Bot Desktop (Local)",
          authKindOverride: "local-desktop",
          emailOverride: discovered.credential.profileEmail,
          machineId,
        });
        return this.readActiveCredential();
      } catch {
        return null;
      } finally {
        sharedState.attempted = true;
      }
    })();

    sharedLocalDiscoveryInFlight.set(this.#discoveryScopeKey, run);
    return run.finally(() => {
      if (sharedLocalDiscoveryInFlight.get(this.#discoveryScopeKey) === run) {
        sharedLocalDiscoveryInFlight.delete(this.#discoveryScopeKey);
      }
    });
  }

  async getValidCredential(): Promise<GrokActiveCredential | null> {
    const active = await this.ensureActiveOrDiscoverLocalDesktop();
    if (!active) return null;
    const expMs = tokenExpiresAtMs(active.tokens.accessToken, active.tokens.expiresAtMs);
    if (
      expMs !== null &&
      expMs - this.#now().getTime() < REFRESH_MARGIN_MS &&
      active.tokens.refreshToken
    ) {
      const refreshed = await this.forceRefresh(active.tokens.accessToken, active.revision);
      return refreshed ?? active;
    }
    return active;
  }

  async forceRefresh(
    rejectedAccessToken?: string,
    expectedRevision?: number,
  ): Promise<GrokActiveCredential | null> {
    const active = await this.readActiveCredential();
    if (!active) return null;
    if (expectedRevision !== undefined && expectedRevision !== this.#credentialRevision)
      return null;
    if (!active.tokens.refreshToken) return null;
    if (rejectedAccessToken && active.tokens.accessToken !== rejectedAccessToken) return active;

    const inFlight = this.#refreshInFlight;
    if (inFlight && inFlight.slotId === active.slotId && inFlight.revision === active.revision) {
      return inFlight.promise;
    }

    const targetSlotId = active.slotId;
    const targetRevision = active.revision;
    const promise = (async (): Promise<GrokActiveCredential | null> => {
      try {
        const result = await refreshGrokToken(active.tokens, {
          apiBaseUrl: this.#apiBaseUrl,
          fetchImpl: this.#fetchImpl,
          now: this.#now,
        });
        if (this.#disposed || targetRevision !== this.#credentialRevision) return null;
        if (result.shouldLogout || !result.tokens) return null;
        return this.#persistRefreshedTokens(
          targetSlotId,
          targetRevision,
          result.tokens,
          active.machineId,
        );
      } catch {
        return null;
      }
    })();

    const tracker = { slotId: targetSlotId, revision: targetRevision, promise };
    this.#refreshInFlight = tracker;
    return promise.finally(() => {
      if (this.#refreshInFlight === tracker) this.#refreshInFlight = null;
    });
  }

  async #persistRefreshedTokens(
    slotId: string,
    expectedRevision: number,
    tokens: GrokSandTokens,
    machineId: string,
  ): Promise<GrokActiveCredential | null> {
    const writeOp = async (): Promise<GrokActiveCredential | null> => {
      if (expectedRevision !== this.#credentialRevision) return null;
      const payload: GrokSlotCredentialPayload = { tokens, machineId };
      if (this.#store) {
        const index = await this.#store.readIndex();
        if (index.activeSlotId !== slotId) return null;
        await this.#store.writeSlotJson(slotId, payload, SLOT_PAYLOAD_FILE);
        const pos = index.slots.findIndex((s) => s.id === slotId);
        if (pos >= 0) {
          index.slots[pos] = { ...index.slots[pos]!, updatedAt: this.#now().toISOString() };
          await this.#store.writeIndex(index);
        }
      } else {
        if (this.#memoryActiveSlotId !== slotId) return null;
        const entry = this.#memorySlots.get(slotId);
        if (!entry) return null;
        entry.payload = payload;
        entry.meta = { ...entry.meta, updatedAt: this.#now().toISOString() };
      }
      return { slotId, revision: this.#credentialRevision, tokens, machineId };
    };
    return this.#store ? this.#store.withLock(writeOp) : writeOp();
  }

  async #verifyLiveness(
    tokens: GrokSandTokens,
    machineId: string,
    params?: HarnessAuthParams,
  ): Promise<void> {
    const client = new GrokConnectClient({
      baseUrl: this.#apiBaseUrl,
      auth: { accessToken: tokens.accessToken, teamId: tokens.selectedTeamId, machineId },
      fetchImpl: this.#fetchImpl,
    });
    try {
      await client.listAgents({ includeTeamAgents: true });
    } catch (error) {
      const context =
        params?.action === "loginStart" && params.methodId === GROK_BOT_SECRET_METHOD_ID
          ? "Grok Bot credential verification failed before saving"
          : "Local Grok Bot Desktop credential verification failed";
      throw new SanitizedAuthError(new Error(context, { cause: error }), {
        params,
        redact: redactGrokAuthError,
        target: `${this.#apiBaseUrl}/${GROK_SERVICE}/ListGrokBotAgents`,
        extraSecrets: [tokens.accessToken, tokens.refreshToken],
      });
    }
  }

  async #saveVerifiedSlot(
    tokens: GrokSandTokens,
    options: {
      addAsNewSlot: boolean;
      customLabel?: string | undefined;
      authKindOverride?: string | undefined;
      emailOverride?: string | undefined;
      machineId?: string | undefined;
      expectedRevision?: number | undefined;
    },
  ): Promise<string | null> {
    const commit = async (): Promise<string | null> => {
      if (
        options.expectedRevision !== undefined &&
        options.expectedRevision !== this.#credentialRevision
      ) {
        return null;
      }
      const handle = extractAccountHandleFromJwt(tokens.accessToken) ?? tokens.authId;
      const email = options.emailOverride ?? extractEmailFromJwt(tokens.accessToken);
      const authKind = options.authKindOverride ?? tokens.authKind ?? "cursor";

      if (this.#store) {
        const index = await this.#store.readIndex();
        const reuseActive =
          !options.addAsNewSlot &&
          index.activeSlotId &&
          index.slots.some((slot) => slot.id === index.activeSlotId);
        const slotId = reuseActive ? index.activeSlotId! : `grokbot-${randomUUID().slice(0, 8)}`;
        const existingPayload = reuseActive
          ? await this.#store
              .readSlotJson<GrokSlotCredentialPayload>(slotId, SLOT_PAYLOAD_FILE)
              .catch(() => null)
          : null;
        const machineId = options.machineId ?? existingPayload?.machineId ?? createGrokMachineId();
        await this.#store.writeSlotJson(
          slotId,
          { tokens, machineId } satisfies GrokSlotCredentialPayload,
          SLOT_PAYLOAD_FILE,
        );
        const existingMeta = index.slots.find((slot) => slot.id === slotId);
        const label =
          options.customLabel?.trim() || handle || existingMeta?.label || "Grok Bot Account";
        const meta: AuthSlotMetadata = {
          id: slotId,
          label: label.slice(0, 128),
          ...(email ? { email } : {}),
          provider: authKind === "xai" ? "xAI" : "Grok Bot",
          authKind,
          updatedAt: this.#now().toISOString(),
        };
        const pos = index.slots.findIndex((slot) => slot.id === slotId);
        if (pos >= 0) index.slots[pos] = meta;
        else index.slots.push(meta);
        index.activeSlotId = slotId;
        await this.#store.writeIndex(index);
        this.#setCachedActiveSlotId(slotId);
        this.#bumpRevision();
        return slotId;
      }

      const reuseActive =
        !options.addAsNewSlot &&
        this.#memoryActiveSlotId &&
        this.#memorySlots.has(this.#memoryActiveSlotId);
      const slotId = reuseActive
        ? this.#memoryActiveSlotId!
        : `grokbot-${randomUUID().slice(0, 8)}`;
      const existing = reuseActive ? this.#memorySlots.get(slotId) : undefined;
      const machineId = options.machineId ?? existing?.payload.machineId ?? createGrokMachineId();
      const label =
        options.customLabel?.trim() || handle || existing?.meta.label || "Grok Bot Account";
      const meta: AuthSlotMetadata = {
        id: slotId,
        label: label.slice(0, 128),
        ...(email ? { email } : {}),
        provider: authKind === "xai" ? "xAI" : "Grok Bot",
        authKind,
        updatedAt: this.#now().toISOString(),
      };
      this.#memorySlots.set(slotId, { meta, payload: { tokens, machineId } });
      this.#memoryActiveSlotId = slotId;
      this.#bumpRevision();
      return slotId;
    };
    return this.#store ? this.#store.withLock(commit) : commit();
  }

  #bumpRevision(): void {
    this.#credentialRevision += 1;
    this.#onCredentialChanged?.();
  }

  #activeLoginSnapshot(): PkceLoginSnapshot | undefined {
    if (!this.#activeLogin) return undefined;
    return {
      loginId: this.#activeLogin.loginId,
      methodId: this.#activeLogin.methodId,
      primitive: "browser-oauth",
      state: this.#activeLogin.state,
      verificationUri: this.#activeLogin.verificationUri,
      instructions:
        "Approve Grok Bot sign-in in your browser, then return here. Connection will finish automatically.",
      instructionsLocalizations: {
        en: "Approve Grok Bot sign-in in your browser, then return here. Connection will finish automatically.",
        "zh-CN": "请在浏览器中确认 Grok Bot 授权后返回此页面，连接将自动完成。",
      },
      ...authErrorFields(this.#activeLogin.error),
    };
  }

  async #buildStatus(activeLogin?: PkceLoginSnapshot): Promise<HarnessAuthStatus> {
    let slots: AuthSlotMetadata[];
    let activeSlotId: string | undefined;
    if (this.#store) {
      const fallback: AuthSlotIndex = { schemaVersion: 1, slots: [] };
      const index: AuthSlotIndex = await this.#store.readIndex().catch(() => fallback);
      slots = index.slots;
      activeSlotId =
        index.activeSlotId && slots.some((s) => s.id === index.activeSlotId)
          ? index.activeSlotId
          : undefined;
      this.#setCachedActiveSlotId(activeSlotId);
    } else {
      slots = [...this.#memorySlots.values()].map((entry) => entry.meta);
      activeSlotId =
        this.#memoryActiveSlotId && this.#memorySlots.has(this.#memoryActiveSlotId)
          ? this.#memoryActiveSlotId
          : undefined;
    }

    const accounts: HarnessAuthAccount[] = slots.map((slot) => {
      const active = slot.id === activeSlotId;
      const cachedCredits =
        slot.cachedCredits !== undefined ? parseHarnessAccountCredits(slot.cachedCredits) : null;
      const cachedBalance =
        slot.cachedBalance !== undefined ? parseHarnessAccountBalance(slot.cachedBalance) : null;
      return {
        id: slot.id,
        label: slot.label,
        ...(slot.email ? { email: slot.email } : {}),
        ...(slot.plan ? { plan: slot.plan } : {}),
        ...(slot.provider ? { provider: slot.provider } : {}),
        authKind: slot.authKind,
        active,
        removable: true,
        switchable: !active,
        ...(slot.cachedQuotaSummary ? { cachedQuotaSummary: slot.cachedQuotaSummary } : {}),
        ...(cachedCredits ? { cachedCredits } : {}),
        ...(cachedBalance ? { cachedBalance } : {}),
        ...(slot.cachedQuotaUpdatedAt ? { cachedQuotaUpdatedAt: slot.cachedQuotaUpdatedAt } : {}),
        updatedAt: slot.updatedAt,
      };
    });

    return harnessAdapterAuthStatusSchema.parse({
      harnessId: GROK_BOT_HARNESS_ID,
      mode: "single-slot",
      authenticated: Boolean(activeSlotId),
      ...(activeSlotId ? { activeAccountId: activeSlotId } : {}),
      accounts,
      methods: [...GROK_BOT_AUTH_METHODS],
      ...(activeLogin ? { activeLogin } : {}),
      ...(activeLogin?.authDiagnostic ? { authDiagnostic: activeLogin.authDiagnostic } : {}),
    });
  }

  async #loginStart(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    if (params.methodId === GROK_BOT_SECRET_METHOD_ID) return this.#loginWithSecretForm(params);
    if (params.methodId === GROK_BOT_PKCE_METHOD_ID) return this.#loginWithPkce(params);
    if (params.methodId === GROK_BOT_LOCAL_DESKTOP_METHOD_ID) {
      return this.#loginWithLocalDesktop(params);
    }
    throw new Error(`Unsupported Grok Bot auth method: '${params.methodId}'`);
  }

  async #loginWithLocalDesktop(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    await this.#cancelActiveLogin();
    this.#lastTerminalLogin = null;
    const sharedState = getSharedDiscoveryState(this.#discoveryScopeKey);
    sharedState.attempted = true;

    const discovered = await discoverLocalDesktopCredential({
      ...this.#localDesktopOptions,
      allowKeychainPrompt: true,
    });
    if (!discovered.ok) {
      this.#lastDiscoveryFailureReason = discovered.reason;
      if (discovered.reason === "keychainDenied" || discovered.reason === "keychainTimeout") {
        sharedState.rejectedReason = discovered.reason;
        throw new Error(
          "macOS Keychain authorization timed out or was denied. Click 'Always Allow' and retry, or use Browser PKCE login. (macOS 钥匙串授权超时或被拒绝，请点击“始终允许”后重试，或直接使用 Browser PKCE 登录)",
        );
      }
      if (discovered.reason === "missing") {
        throw new Error(
          "Local Grok Bot Desktop credential file (sand-secrets.json) was not found. Sign in to Grok Bot Desktop first or use Browser PKCE login.",
        );
      }
      throw new Error(
        "Unable to decrypt local Grok Bot Desktop credentials. Please retry or use Browser PKCE login.",
      );
    }

    const machineId = createGrokMachineId();
    await this.#verifyLiveness(discovered.credential.tokens, machineId, params);

    sharedState.rejectedReason = null;
    this.#lastDiscoveryFailureReason = null;
    const customLabel =
      params.options?.label?.trim() || params.secrets?.label?.trim() || "Grok Bot Desktop (Local)";
    await this.#saveVerifiedSlot(discovered.credential.tokens, {
      addAsNewSlot: Boolean(params.addAsNewSlot),
      customLabel,
      authKindOverride: "local-desktop",
      emailOverride: discovered.credential.profileEmail,
      machineId,
    });
    return this.#buildStatus();
  }

  async #loginWithSecretForm(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    const rawCredential = params.secrets?.credential?.trim();
    if (!rawCredential) throw new Error("Grok Bot token JSON, cookie, or API key is required");
    await this.#cancelActiveLogin();
    this.#lastTerminalLogin = null;

    const tokens = await parseGrokCredentialInput(rawCredential, {
      apiBaseUrl: this.#apiBaseUrl,
      fetchImpl: this.#fetchImpl,
    });
    if (!tokens) {
      throw new Error(
        "Unrecognized Grok Bot credential. Provide Token JSON, session cookie, or a valid API key.",
      );
    }

    const machineId = createGrokMachineId();
    await this.#verifyLiveness(tokens, machineId, params);

    await this.#saveVerifiedSlot(tokens, {
      addAsNewSlot: Boolean(params.addAsNewSlot),
      customLabel: params.options?.label,
      machineId,
    });
    return this.#buildStatus();
  }

  async #loginWithPkce(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    await this.#cancelActiveLogin();
    this.#lastTerminalLogin = null;

    const pkce = createGrokPkce();
    const verificationUri = buildGrokLoginUrl(pkce.challenge, pkce.uuid, this.#loginBaseUrl);
    const login: ActivePkceLogin = {
      loginId: randomUUID(),
      methodId: GROK_BOT_PKCE_METHOD_ID,
      verificationUri,
      addAsNewSlot: Boolean(params.addAsNewSlot),
      customLabel: params.options?.label,
      abortController: new AbortController(),
      startedRevision: this.#credentialRevision,
      state: "waiting",
      finished: Promise.resolve(),
    };
    login.finished = this.#pollPkceLogin(login, pkce.uuid, pkce.verifier);
    this.#activeLogin = login;

    if (this.#openLocalUrl) {
      await this.#openLocalUrl(verificationUri).catch(() => undefined);
    }
    return this.#buildStatus(this.#activeLoginSnapshot());
  }

  async #pollPkceLogin(login: ActivePkceLogin, uuid: string, verifier: string): Promise<void> {
    const signal = login.abortController.signal;
    let consecutiveErrors = 0;
    const target = `${this.#apiBaseUrl}/auth/poll`;

    try {
      for (let attempt = 0; attempt < this.#pollMaxAttempts; attempt += 1) {
        if (signal.aborted || this.#disposed) return;
        if (attempt > 0) {
          const waitMs = Math.min(
            this.#pollInitialDelayMs * Math.pow(1.18, attempt - 1),
            this.#pollMaxDelayMs,
          );
          await delay(waitMs, undefined, { signal }).catch(() => undefined);
        }
        if (signal.aborted || this.#disposed) return;

        try {
          const url = `${target}?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`;
          const res = await this.#fetchImpl(url, {
            method: "GET",
            headers: { accept: "application/json" },
            signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
          });
          if (res.status === 404) {
            consecutiveErrors = 0;
            continue;
          }
          if (!res.ok) throw new Error(`PKCE auth poll failed (HTTP ${res.status})`);
          const tokens = parseSandTokens(
            await res.json().catch((error) => {
              if (error instanceof SyntaxError) return null;
              throw error;
            }),
          );
          consecutiveErrors = 0;
          if (!tokens) continue;

          await this.#saveVerifiedSlot(tokens, {
            addAsNewSlot: login.addAsNewSlot,
            customLabel: login.customLabel,
            expectedRevision: login.startedRevision,
          });
          login.state = "succeeded";
          this.#lastTerminalLogin = this.#activeLoginSnapshot() ?? null;
          if (this.#activeLogin === login) this.#activeLogin = null;
          return;
        } catch (error) {
          if (signal.aborted || this.#disposed) return;
          consecutiveErrors += 1;
          if (consecutiveErrors >= 5 || attempt + 1 === this.#pollMaxAttempts) throw error;
        }
      }
      throw new Error("Grok Bot PKCE login timed out");
    } catch (error) {
      if (signal.aborted || this.#disposed) return;
      login.state = "failed";
      login.error = new SanitizedAuthError(error, {
        target,
        extraSecrets: [uuid, verifier],
        fallback: "Grok Bot PKCE login failed",
        redact: redactGrokAuthError,
      });
      this.#lastTerminalLogin = this.#activeLoginSnapshot() ?? null;
      if (this.#activeLogin === login) this.#activeLogin = null;
    }
  }

  async #loginStatus(loginId: string): Promise<HarnessAuthStatus> {
    if (this.#activeLogin?.loginId === loginId)
      return this.#buildStatus(this.#activeLoginSnapshot());
    if (this.#lastTerminalLogin?.loginId === loginId)
      return this.#buildStatus(this.#lastTerminalLogin);
    return this.#buildStatus();
  }

  async #loginCancel(loginId: string): Promise<HarnessAuthStatus> {
    if (this.#activeLogin?.loginId === loginId) await this.#cancelActiveLogin();
    return this.#buildStatus();
  }

  async #cancelActiveLogin(): Promise<void> {
    const login = this.#activeLogin;
    if (!login) return;
    this.#activeLogin = null;
    login.abortController.abort();
    await login.finished.catch(() => undefined);
  }

  async #switchAccount(accountId: string): Promise<HarnessAuthStatus> {
    await this.#cancelActiveLogin();
    if (this.#store) {
      await this.#store.setActiveSlot(accountId);
      this.#setCachedActiveSlotId(accountId);
    } else {
      if (!this.#memorySlots.has(accountId))
        throw new Error(`Auth slot '${accountId}' does not exist`);
      this.#memoryActiveSlotId = accountId;
    }
    this.#bumpRevision();
    return this.#buildStatus();
  }

  async #logout(accountId?: string): Promise<HarnessAuthStatus> {
    await this.#cancelActiveLogin();
    getSharedDiscoveryState(this.#discoveryScopeKey).attempted = true;
    if (this.#store) {
      const index = await this.#store.readIndex();
      const target = accountId ?? index.activeSlotId;
      if (target) {
        await this.#store.deleteSlot(target);
        const updated = await this.#store.readIndex().catch(() => null);
        this.#setCachedActiveSlotId(updated?.activeSlotId);
        this.#bumpRevision();
      }
    } else {
      const target = accountId ?? this.#memoryActiveSlotId;
      if (target) {
        this.#memorySlots.delete(target);
        if (this.#memoryActiveSlotId === target) this.#memoryActiveSlotId = undefined;
        this.#bumpRevision();
      }
    }
    return this.#buildStatus();
  }
}
