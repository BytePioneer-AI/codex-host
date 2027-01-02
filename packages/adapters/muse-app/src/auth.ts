// SPDX-License-Identifier: LGPL-3.0-or-later
// Authentication and multi-account slot management for Meta Muse (muse.ai).

import { randomUUID } from "node:crypto";

import {
  createAuthSlotStore,
  parseHarnessAccountCredits,
  SanitizedAuthError,
  type AuthSlotMetadata,
  type AuthSlotStore,
  type HarnessAuthCapability,
} from "@codexhost/harness-adapter";
import {
  harnessAdapterAuthStatusSchema,
  harnessIdSchema,
  type AccountCreditsSnapshot,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import {
  MuseLoginTargetChangedError,
  MuseReloginError,
  resolveVerifiedAccount,
  type MuseLoginTarget,
} from "./auth-account.js";
import {
  detectLocalChromiumExecutable,
  launchIsolatedCdpBrowser,
  parseMuseCookieInput,
  type MuseBrowserLoginSession,
} from "./browser-login.js";
import {
  DEFAULT_MUSE_ORIGIN,
  MuseVerificationNetworkError,
  type MuseControlPlane,
  type MuseSessionProfile,
} from "./control-plane.js";
import { sanitizeMuseDiagnostic } from "./errors.js";
import {
  iterLocalBrowserCookieCandidates,
  type LocalBrowserDiscoveryOptions,
} from "./local-browser-cookies.js";

export { detectLocalChromiumExecutable, parseMuseCookieInput, type MuseBrowserLoginSession };

export const MUSE_APP_HARNESS_ID = harnessIdSchema.parse("muse-app");
export const MUSE_COOKIE_METHOD_ID = "muse-cookies";
export const MUSE_BROWSER_METHOD_ID = "muse-browser";
export const MUSE_IMPORT_LOCAL_BROWSER_METHOD_ID = "import-local-browser";
const SLOT_PAYLOAD_FILE = "credentials.json";
const MUSE_REQUIRED_COOKIE_NAMES = ["hatch_sess", "hatch_gw", "hatch_vml"] as const;
const BROWSER_LOGIN_TIMEOUT_MS = 5 * 60_000;
const BROWSER_POLL_INTERVAL_MS = 1_500;

export interface MuseSlotCredential {
  readonly cookies: Record<string, string>;
  readonly cookieHeader: string;
  readonly nodeId: string;
  readonly viewerId?: string | undefined;
}

export interface MuseActiveSlotSummary {
  readonly slotId: string;
  readonly email?: string | undefined;
  readonly label?: string | undefined;
  readonly cookieHeader: string;
}

export interface MuseAuthOptions {
  readonly authSlotsDir?: string | undefined;
  readonly managedRemoteHost?: boolean | undefined;
  readonly platform?: string | undefined;
  readonly origin?: string | undefined;
  readonly controlPlane: MuseControlPlane;
  readonly onAuthChanged?: (() => Promise<void> | void) | undefined;
  readonly onCredentialChanged?: (() => Promise<void> | void) | undefined;
  readonly browserExecutable?: string | null | undefined;
  readonly launchBrowserSession?: ((url: string) => Promise<MuseBrowserLoginSession>) | undefined;
  readonly browserPollIntervalMs?: number | undefined;
  readonly browserLoginTimeoutMs?: number | undefined;
  readonly localBrowserDiscovery?: LocalBrowserDiscoveryOptions | false | undefined;
  readonly now?: (() => Date) | undefined;
}

interface ActiveBrowserLogin extends MuseLoginTarget {
  readonly loginId: string;
  state: HarnessAuthActiveLogin["state"];
  error?: SanitizedAuthError;
  readonly controller: AbortController;
  session?: MuseBrowserLoginSession | undefined;
  pollTimer?: ReturnType<typeof setInterval> | undefined;
  timeoutTimer?: ReturnType<typeof setTimeout> | undefined;
  polling: boolean;
}

const BROWSER_LOGIN_INSTRUCTIONS_EN =
  "Complete sign-in in the browser window that just opened. It will close automatically once connected.";
const BROWSER_LOGIN_INSTRUCTIONS_ZH =
  "请在刚弹出的浏览器窗口中完成登录（含二次验证），验证通过后窗口会自动关闭并完成连接。";

const BROWSER_LOGIN_METHOD: HarnessAuthMethod = {
  id: MUSE_BROWSER_METHOD_ID,
  label: "Browser Sign-In",
  description:
    "Sign in automatically using an existing browser session, or open muse.ai in a browser window to sign in.",
  localizations: {
    en: {
      label: "Browser Sign-In",
      description:
        "Sign in automatically using an existing browser session, or open muse.ai in a browser window to sign in.",
    },
    "zh-CN": {
      label: "浏览器登录",
      description:
        "优先复用本机浏览器已登录的 Meta Muse 会话；如未登录或已过期，将自动打开浏览器窗口供你登录。",
    },
  },
  primitive: "browser-oauth",
  supportsAddSlot: true,
  remoteSupported: false,
};

const COOKIE_FORM_METHOD: HarnessAuthMethod = {
  id: MUSE_COOKIE_METHOD_ID,
  label: "Paste Cookies",
  description:
    "For remote or headless setups: paste your muse.ai browser cookies. Verified before saving.",
  localizations: {
    en: {
      label: "Paste Cookies",
      description:
        "For remote or headless setups: paste your muse.ai browser cookies. Verified before saving.",
    },
    "zh-CN": {
      label: "手动粘贴 Cookie",
      description: "适用于远程或无浏览器环境：粘贴来自 muse.ai 的浏览器 Cookie，验证有效后再保存。",
    },
  },
  primitive: "secret-form",
  supportsAddSlot: true,
  remoteSupported: true,
  fields: [
    {
      id: "cookies",
      label: "Browser Cookies",
      type: "secret",
      required: true,
      placeholder: "Paste muse.ai Cookie header or cURL",
      localizations: {
        en: { label: "Browser Cookies" },
        "zh-CN": { label: "浏览器 Cookie" },
      },
      placeholderLocalizations: {
        en: "Paste muse.ai Cookie header or cURL",
        "zh-CN": "粘贴来自 muse.ai 的 Cookie 或 cURL",
      },
    },
    {
      id: "label",
      label: "Account Label (Optional)",
      type: "text",
      required: false,
      placeholder: "Work Muse",
      localizations: {
        en: { label: "Account Label (Optional)" },
        "zh-CN": { label: "账号备注（可选）" },
      },
      placeholderLocalizations: {
        en: "Work Muse",
        "zh-CN": "例如：常用 Meta Muse",
      },
    },
  ],
};

export class MuseAuthCapability implements HarnessAuthCapability {
  readonly #store: AuthSlotStore | null;
  readonly #cp: MuseControlPlane;
  readonly #origin: string;
  readonly #managedRemoteHost: boolean;
  readonly #platform: string | undefined;
  readonly #browserExecutable: string | null;
  readonly #launchBrowserSession?: ((url: string) => Promise<MuseBrowserLoginSession>) | undefined;
  readonly #pollIntervalMs: number;
  readonly #loginTimeoutMs: number;
  readonly #localBrowserDiscovery: LocalBrowserDiscoveryOptions | false | undefined;
  readonly #onAuthChanged?: (() => Promise<void> | void) | undefined;
  readonly #onCredentialChanged?: (() => Promise<void> | void) | undefined;
  readonly #now: () => Date;

  #memoryCredential: MuseSlotCredential | null = null;
  #memoryProfile: { email?: string | undefined; label?: string | undefined } | null = null;
  #credentialRevision = 0;
  #activeLogin: ActiveBrowserLogin | null = null;
  #passiveDiscoveryExhausted = false;
  #interactiveDiscoveryExhausted = false;
  #autoDiscoveryInFlight: Promise<MuseSlotCredential | null> | null = null;
  #lastLocalBrowserRejection: { browser: string; reason: string } | null = null;
  readonly #disposeController = new AbortController();

  get #disposed(): boolean {
    return this.#disposeController.signal.aborted;
  }

  constructor(options: MuseAuthOptions) {
    this.#cp = options.controlPlane;
    this.#origin = (options.origin ?? DEFAULT_MUSE_ORIGIN).replace(/\/+$/u, "");
    this.#managedRemoteHost = Boolean(options.managedRemoteHost);
    this.#platform = options.platform;
    this.#browserExecutable =
      options.browserExecutable !== undefined
        ? options.browserExecutable
        : this.#managedRemoteHost
          ? null
          : detectLocalChromiumExecutable(options.platform);
    this.#launchBrowserSession = options.launchBrowserSession;
    this.#pollIntervalMs = options.browserPollIntervalMs ?? BROWSER_POLL_INTERVAL_MS;
    this.#loginTimeoutMs = options.browserLoginTimeoutMs ?? BROWSER_LOGIN_TIMEOUT_MS;
    this.#localBrowserDiscovery = options.localBrowserDiscovery;
    this.#onAuthChanged = options.onAuthChanged;
    this.#onCredentialChanged = options.onCredentialChanged;
    this.#now = options.now ?? (() => new Date());
    this.#store = options.authSlotsDir
      ? createAuthSlotStore({
          harnessId: MUSE_APP_HARNESS_ID,
          authSlotsDir: options.authSlotsDir,
          now: this.#now,
        })
      : null;
  }

  #methods(): HarnessAuthMethod[] {
    const canUseBrowserSignIn =
      !this.#managedRemoteHost &&
      Boolean(
        this.#launchBrowserSession ||
        this.#browserExecutable ||
        this.#localBrowserDiscovery !== false,
      );
    return canUseBrowserSignIn ? [BROWSER_LOGIN_METHOD, COOKIE_FORM_METHOD] : [COOKIE_FORM_METHOD];
  }

  /**
   * Attempts to reuse a signed-in local browser's muse.ai session and verify it
   * against `/api/auth/check` + `/api/session`. Passive calls (`allowInteractiveKeychain: false`)
   * only probe zero-prompt sources (CDP & Firefox) so macOS Keychain never pops up in the background.
   */
  async tryDiscoverLocalBrowserCredential(
    options?: MuseLoginTarget & {
      force?: boolean | undefined;
      allowInteractiveKeychain?: boolean | undefined;
      reportNetworkFailure?: boolean;
    },
  ): Promise<MuseSlotCredential | null> {
    if (this.#disposed) return null;
    if (!options?.force) {
      const existing = await this.getActiveCredential();
      if (existing) return existing;
    }
    if (this.#managedRemoteHost || this.#localBrowserDiscovery === false) return null;
    const allowInteractiveKeychain = Boolean(options?.allowInteractiveKeychain);
    const exhausted = allowInteractiveKeychain
      ? this.#interactiveDiscoveryExhausted
      : this.#passiveDiscoveryExhausted;
    if (!options?.force && exhausted) return null;
    if (!options?.force && !allowInteractiveKeychain && this.#autoDiscoveryInFlight) {
      return this.#autoDiscoveryInFlight;
    }

    const task = (async (): Promise<MuseSlotCredential | null> => {
      if (options?.force || allowInteractiveKeychain) {
        this.#lastLocalBrowserRejection = null;
      }
      try {
        const discoveryOptions: LocalBrowserDiscoveryOptions = {
          ...(this.#platform ? { platform: this.#platform } : {}),
          ...(this.#localBrowserDiscovery ? this.#localBrowserDiscovery : {}),
          allowInteractiveKeychain,
        };
        for await (const candidate of iterLocalBrowserCookieCandidates(discoveryOptions)) {
          if (this.#disposed) return null;
          try {
            const profile = await this.#cp.verifyCookies(
              candidate.cookieHeader,
              this.#disposeController.signal,
            );
            if (this.#disposed) return null;
            await this.#persistVerifiedAccount({
              cookies: candidate.cookies,
              cookieHeader: candidate.cookieHeader,
              profile,
              authKind: "local-browser",
              addAsNewSlot: options?.addAsNewSlot,
              expectedSlotId: options?.expectedSlotId,
              customLabel: options?.customLabel,
              defaultLabel: `Local Browser (${candidate.browser})`,
            });
            this.#passiveDiscoveryExhausted = false;
            this.#interactiveDiscoveryExhausted = false;
            this.#lastLocalBrowserRejection = null;
            return await this.getActiveCredential();
          } catch (error) {
            if (this.#disposed) return null;
            if (
              error instanceof MuseLoginTargetChangedError ||
              error instanceof MuseVerificationNetworkError
            ) {
              throw error;
            }
            const rawReason = error instanceof Error ? error.message : "verification failed";
            const sanitizedReason = sanitizeMuseDiagnostic(rawReason, [
              candidate.cookieHeader,
              ...Object.values(candidate.cookies),
            ]);
            const parenMatch = /\((HTTP\s+\d{3}[^)]*)\)/iu.exec(sanitizedReason);
            this.#lastLocalBrowserRejection = {
              browser: candidate.browser,
              reason: (parenMatch?.[1] ?? sanitizedReason).slice(0, 160) || "verification failed",
            };
          }
        }
      } catch (error) {
        if (error instanceof MuseLoginTargetChangedError) throw error;
        if (options?.reportNetworkFailure && error instanceof MuseVerificationNetworkError) {
          throw error;
        }
        // Passive discovery failures otherwise fall back to sign-in.
      }
      if (allowInteractiveKeychain) {
        this.#interactiveDiscoveryExhausted = true;
      } else {
        this.#passiveDiscoveryExhausted = true;
      }
      return null;
    })();

    if (!options?.force && !allowInteractiveKeychain) {
      this.#autoDiscoveryInFlight = task.finally(() => {
        if (this.#autoDiscoveryInFlight === task) this.#autoDiscoveryInFlight = null;
      });
      return this.#autoDiscoveryInFlight;
    }
    return task;
  }

  async getActiveCredential(): Promise<MuseSlotCredential | null> {
    if (!this.#store) return this.#memoryCredential;
    const index = await this.#store.readIndex();
    if (!index.activeSlotId) return null;
    try {
      const payload = await this.#store.readSlotJson<MuseSlotCredential>(
        index.activeSlotId,
        SLOT_PAYLOAD_FILE,
      );
      return payload?.cookieHeader ? payload : null;
    } catch {
      return null;
    }
  }

  async getActiveCookieHeader(): Promise<string | undefined> {
    const credential = await this.getActiveCredential();
    return credential?.cookieHeader;
  }

  get credentialRevision(): number {
    return this.#credentialRevision;
  }

  async getActiveSlotId(): Promise<string | undefined> {
    if (!this.#store) return this.#memoryCredential ? "memory" : undefined;
    const index = await this.#store.readIndex();
    return index.activeSlotId;
  }

  /**
   * Read-only view of the active slot identity and cookies for quota probes.
   * Never triggers local browser discovery or interactive authentication.
   */
  async getActiveSlotSummary(): Promise<MuseActiveSlotSummary | null> {
    if (!this.#store) {
      if (!this.#memoryCredential?.cookieHeader) return null;
      return {
        slotId: "memory",
        cookieHeader: this.#memoryCredential.cookieHeader,
        ...(this.#memoryProfile?.email ? { email: this.#memoryProfile.email } : {}),
        ...(this.#memoryProfile?.label ? { label: this.#memoryProfile.label } : {}),
      };
    }
    const index = await this.#store.readIndex();
    if (!index.activeSlotId) return null;
    try {
      const payload = await this.#store.readSlotJson<MuseSlotCredential>(
        index.activeSlotId,
        SLOT_PAYLOAD_FILE,
      );
      if (!payload?.cookieHeader) return null;
      const meta = index.slots.find((slot) => slot.id === index.activeSlotId);
      return {
        slotId: index.activeSlotId,
        cookieHeader: payload.cookieHeader,
        ...(meta?.email ? { email: meta.email } : {}),
        ...(meta?.label ? { label: meta.label } : {}),
      };
    } catch {
      return null;
    }
  }

  /** Persists a validated quota snapshot onto the currently active slot metadata. */
  async recordActiveSlotCredits(
    slotId: string,
    data: {
      credits: AccountCreditsSnapshot;
      plan?: string | undefined;
      observedAt?: string | undefined;
    },
  ): Promise<void> {
    if (this.#disposed || !this.#store) return;
    const validatedCredits = parseHarnessAccountCredits(data.credits);
    if (!validatedCredits) return;
    const trimmedPlan = data.plan?.trim();
    const observedAt = data.observedAt ?? this.#now().toISOString();

    await this.#store.withLock(async () => {
      if (this.#disposed) return;
      const index = await this.#store!.readIndex();
      if (index.activeSlotId !== slotId) return;
      const pos = index.slots.findIndex((slot) => slot.id === slotId);
      if (pos < 0) return;
      index.slots[pos] = {
        ...index.slots[pos]!,
        cachedCredits: validatedCredits,
        cachedQuotaUpdatedAt: observedAt,
        ...(trimmedPlan ? { plan: trimmedPlan } : {}),
      };
      await this.#store!.writeIndex(index);
    });
  }

  async #notifyAuthChanged(): Promise<void> {
    this.#credentialRevision += 1;
    await this.#onCredentialChanged?.();
    await this.#onAuthChanged?.();
  }

  async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
    try {
      switch (params.action) {
        case "status":
          await this.tryDiscoverLocalBrowserCredential();
          return await this.#buildStatus();
        case "loginStart":
          return await this.#loginStart(params);
        case "loginStatus":
          return await this.#loginStatus(params.loginId);
        case "loginSubmit":
          throw new Error("Meta Muse login does not accept manual callback submissions");
        case "loginCancel":
          return await this.#loginCancel(params.loginId);
        case "switchAccount":
          return await this.#switchAccount(params.accountId);
        case "logout":
          return await this.#logout(params.accountId);
      }
    } catch (error) {
      throw new SanitizedAuthError(error, {
        params,
        redact: sanitizeMuseDiagnostic,
        fallback: "Meta Muse authentication failed",
      });
    }
  }

  async dispose(): Promise<void> {
    this.#disposeController.abort();
    await this.#cancelBrowserLogin();
  }

  async #buildStatus(loginOverride?: ActiveBrowserLogin): Promise<HarnessAuthStatus> {
    const index = this.#store
      ? await this.#store.readIndex()
      : { schemaVersion: 1 as const, slots: [] };
    const activeSlot = index.activeSlotId
      ? index.slots.find((slot) => slot.id === index.activeSlotId)
      : undefined;
    const accounts: HarnessAuthAccount[] = index.slots.map((slot) => {
      const active = slot.id === activeSlot?.id;
      const cachedCredits = parseHarnessAccountCredits(slot.cachedCredits);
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
        ...(cachedCredits ? { cachedCredits } : {}),
        ...(cachedCredits && slot.cachedQuotaUpdatedAt
          ? { cachedQuotaUpdatedAt: slot.cachedQuotaUpdatedAt }
          : {}),
        updatedAt: slot.updatedAt,
      };
    });

    const activeLogin =
      loginOverride ??
      (this.#activeLogin &&
      (this.#activeLogin.state === "starting" || this.#activeLogin.state === "waiting")
        ? this.#activeLogin
        : undefined);

    const authenticated = Boolean(activeSlot || (!this.#store && this.#memoryCredential));
    return harnessAdapterAuthStatusSchema.parse({
      harnessId: MUSE_APP_HARNESS_ID,
      mode: "single-slot",
      authenticated,
      ...(activeSlot ? { activeAccountId: activeSlot.id } : {}),
      accounts,
      methods: this.#methods(),
      ...(activeLogin ? { activeLogin: this.#toActiveLoginSnapshot(activeLogin) } : {}),
      ...(activeLogin?.error ? { authDiagnostic: activeLogin.error.authDiagnostic } : {}),
    });
  }

  #toActiveLoginSnapshot(login: ActiveBrowserLogin): HarnessAuthActiveLogin {
    return {
      loginId: login.loginId,
      methodId: MUSE_BROWSER_METHOD_ID,
      primitive: "browser-oauth",
      state: login.state,
      instructions: BROWSER_LOGIN_INSTRUCTIONS_EN,
      instructionsLocalizations: {
        en: BROWSER_LOGIN_INSTRUCTIONS_EN,
        "zh-CN": BROWSER_LOGIN_INSTRUCTIONS_ZH,
      },
      ...(login.error ? { error: login.error.message } : {}),
    };
  }

  async #persistVerifiedAccount(
    input: MuseLoginTarget & {
      cookies: Record<string, string>;
      cookieHeader: string;
      profile: MuseSessionProfile;
      authKind: string;
      defaultLabel?: string | undefined;
    },
  ): Promise<void> {
    if (this.#disposed) return;
    if (!this.#store) {
      const { viewerId, email, label } = resolveVerifiedAccount(
        input,
        !input.addAsNewSlot && this.#memoryCredential
          ? { slotId: "memory", viewerId: this.#memoryCredential.viewerId, ...this.#memoryProfile }
          : undefined,
      );
      this.#memoryCredential = {
        cookies: input.cookies,
        cookieHeader: input.cookieHeader,
        nodeId: this.#memoryCredential?.nodeId ?? randomUUID(),
        ...(viewerId ? { viewerId } : {}),
      };
      this.#memoryProfile = { email, label };
      this.#cp.riskGuard.reset();
      this.#cp.clearLease();
      await this.#notifyAuthChanged();
      return;
    }

    await this.#store.withLock(async () => {
      const index = await this.#store!.readIndex();
      const existing = input.addAsNewSlot
        ? undefined
        : index.slots.find((slot) => slot.id === index.activeSlotId);
      const slotId = existing?.id ?? `muse-${randomUUID().slice(0, 12)}`;
      const existingPayload = existing
        ? await this.#store!.readSlotJson<MuseSlotCredential>(slotId, SLOT_PAYLOAD_FILE).catch(
            () => null,
          )
        : null;
      const { viewerId, email, label } = resolveVerifiedAccount(
        input,
        existing && {
          slotId,
          viewerId: existingPayload?.viewerId,
          email: existing.email,
          label: existing.label,
        },
      );
      const credential: MuseSlotCredential = {
        cookies: input.cookies,
        cookieHeader: input.cookieHeader,
        nodeId: existingPayload?.nodeId || randomUUID(),
        ...(viewerId ? { viewerId } : {}),
      };
      this.#disposeController.signal.throwIfAborted();
      await this.#store!.writeSlotJson(slotId, credential, SLOT_PAYLOAD_FILE);

      const meta: AuthSlotMetadata = {
        id: slotId,
        label,
        ...(email ? { email } : {}),
        provider: "Meta Muse",
        authKind: input.authKind,
        updatedAt: this.#now().toISOString(),
      };
      const nextSlots = [...index.slots];
      const existingIdx = nextSlots.findIndex((entry) => entry.id === slotId);
      if (existingIdx >= 0) nextSlots[existingIdx] = meta;
      else nextSlots.push(meta);
      await this.#store!.writeIndex({
        schemaVersion: 1,
        activeSlotId: slotId,
        slots: nextSlots,
      });
    });

    this.#cp.riskGuard.reset();
    this.#cp.clearLease();
    await this.#notifyAuthChanged();
  }

  async #loginStart(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    const target: MuseLoginTarget = {
      addAsNewSlot: Boolean(params.addAsNewSlot),
      expectedSlotId: params.addAsNewSlot ? undefined : ((await this.getActiveSlotId()) ?? null),
      customLabel: params.options?.label,
    };
    if (params.methodId === MUSE_IMPORT_LOCAL_BROWSER_METHOD_ID) {
      if (this.#managedRemoteHost || this.#localBrowserDiscovery === false) {
        throw new Error(
          "Local browser session import is unavailable in this environment. Use Muse Session Cookies instead.",
        );
      }
      await this.#cancelBrowserLogin();
      const imported = await this.tryDiscoverLocalBrowserCredential({
        force: true,
        allowInteractiveKeychain: true,
        reportNetworkFailure: true,
        ...target,
      });
      this.#disposeController.signal.throwIfAborted();
      if (!imported) {
        if (this.#lastLocalBrowserRejection) {
          const { browser, reason } = this.#lastLocalBrowserRejection;
          throw new Error(
            `Found muse.ai cookies in ${browser}, but muse.ai rejected the session (${reason}). Refresh https://muse.ai in your browser and retry, or use Muse Session Cookies / Local Browser Sign-In.`,
          );
        }
        throw new Error(
          "No valid muse.ai session was found in local browsers. Sign in at https://muse.ai or use Muse Session Cookies / Local Browser Sign-In.",
        );
      }
      return this.#buildStatus();
    }

    if (params.methodId === MUSE_COOKIE_METHOD_ID) {
      await this.#cancelBrowserLogin();
      const parsed = parseMuseCookieInput(params.secrets?.cookies);
      const profile = await this.#cp.verifyCookies(
        parsed.cookieHeader,
        this.#disposeController.signal,
      );
      await this.#persistVerifiedAccount({
        cookies: parsed.cookies,
        cookieHeader: parsed.cookieHeader,
        profile,
        authKind: "cookies",
        ...target,
      });
      return this.#buildStatus();
    }

    if (params.methodId === MUSE_BROWSER_METHOD_ID) {
      if (this.#managedRemoteHost) {
        throw new Error(
          "Browser sign-in is unavailable on a managed remote host. Use Paste Cookies instead.",
        );
      }
      await this.#cancelBrowserLogin();

      if (!params.addAsNewSlot && this.#localBrowserDiscovery !== false) {
        const reused = await this.tryDiscoverLocalBrowserCredential({
          force: true,
          allowInteractiveKeychain: true,
          reportNetworkFailure: true,
          ...target,
        });
        if (reused) {
          return this.#buildStatus();
        }
      }

      if (this.#disposed) return this.#buildStatus();
      if (!this.#launchBrowserSession && !this.#browserExecutable) {
        if (this.#lastLocalBrowserRejection) {
          const { browser, reason } = this.#lastLocalBrowserRejection;
          throw new Error(
            `Found muse.ai cookies in ${browser}, but muse.ai rejected the session (${reason}), and no local Chromium browser is available to open sign-in. Refresh https://muse.ai or use Paste Cookies.`,
          );
        }
        throw new Error(
          "No valid muse.ai session was found in local browsers and no local Chromium browser is available. Use Paste Cookies instead.",
        );
      }

      const login: ActiveBrowserLogin = {
        loginId: randomUUID(),
        ...target,
        state: "starting",
        controller: new AbortController(),
        polling: false,
      };
      this.#activeLogin = login;
      const launcher =
        this.#launchBrowserSession ??
        ((url: string) => launchIsolatedCdpBrowser(this.#browserExecutable!, url));
      try {
        login.session = await launcher(`${this.#origin}/`);
        if (login.controller.signal.aborted) {
          await login.session.close();
          return this.#buildStatus();
        }
        login.state = "waiting";
        this.#startBrowserPolling(login);
      } catch (error) {
        login.state = "failed";
        login.error = new SanitizedAuthError(error, {
          params,
          redact: sanitizeMuseDiagnostic,
          fallback: "Failed to start local browser",
        });
        await this.#closeBrowserLogin(login);
      }
      return this.#buildStatus(login);
    }

    throw new Error(`Unsupported Meta Muse auth method: '${params.methodId}'`);
  }

  #startBrowserPolling(login: ActiveBrowserLogin): void {
    const signal = AbortSignal.any([this.#disposeController.signal, login.controller.signal]);
    let cdpFailures = 0;
    const finish = async (state: "succeeded" | "failed", error?: unknown): Promise<void> => {
      if (signal.aborted) return;
      login.state = state;
      if (state === "failed")
        login.error = new SanitizedAuthError(error, { redact: sanitizeMuseDiagnostic });
      await this.#closeBrowserLogin(login);
    };

    const pollOnce = async (): Promise<void> => {
      if (signal.aborted || login.polling || !login.session) return;
      login.polling = true;
      try {
        let captured: Record<string, string>;
        try {
          captured = await login.session.cookies();
          cdpFailures = 0;
        } catch (error) {
          if (++cdpFailures >= 3) await finish("failed", error);
          return;
        }
        if (signal.aborted) return;
        const hasSessionCookie = MUSE_REQUIRED_COOKIE_NAMES.some((name) => Boolean(captured[name]));
        if (!hasSessionCookie) return;
        const cookieHeader = Object.entries(captured)
          .map(([k, v]) => `${k}=${v}`)
          .join("; ");
        const profile = await this.#cp.verifyCookies(cookieHeader, signal);
        if (signal.aborted) return;
        await this.#persistVerifiedAccount({
          cookies: captured,
          cookieHeader,
          profile,
          authKind: "browser-session",
          addAsNewSlot: login.addAsNewSlot,
          expectedSlotId: login.expectedSlotId,
          customLabel: login.customLabel,
        });
        await finish("succeeded");
      } catch (error) {
        if (signal.aborted) return;
        // The control plane already retries transport failures. A 401/403 may still
        // resolve as the user completes login or 2FA.
        if (error instanceof MuseReloginError || error instanceof MuseVerificationNetworkError) {
          await finish("failed", error);
        }
      } finally {
        login.polling = false;
      }
    };

    login.pollTimer = setInterval(() => {
      void pollOnce();
    }, this.#pollIntervalMs);
    login.pollTimer.unref();

    login.timeoutTimer = setTimeout(() => {
      void finish(
        "failed",
        "Browser sign-in timed out before muse.ai session cookies were verified.",
      );
    }, this.#loginTimeoutMs);
    login.timeoutTimer.unref();

    void pollOnce();
  }

  async #loginStatus(loginId: string): Promise<HarnessAuthStatus> {
    const login = this.#activeLogin;
    if (!login || login.loginId !== loginId) return this.#buildStatus();
    return this.#buildStatus(login);
  }

  async #loginCancel(loginId: string): Promise<HarnessAuthStatus> {
    if (this.#activeLogin && this.#activeLogin.loginId === loginId) {
      await this.#cancelBrowserLogin();
    }
    return this.#buildStatus();
  }

  async #cancelBrowserLogin(): Promise<void> {
    const login = this.#activeLogin;
    if (!login) return;
    this.#activeLogin = null;
    await this.#closeBrowserLogin(login);
  }

  async #closeBrowserLogin(login: ActiveBrowserLogin): Promise<void> {
    login.controller.abort();
    if (login.pollTimer) clearInterval(login.pollTimer);
    if (login.timeoutTimer) clearTimeout(login.timeoutTimer);
    login.pollTimer = undefined;
    login.timeoutTimer = undefined;
    const session = login.session;
    login.session = undefined;
    await session?.close().catch(() => undefined);
  }

  async #switchAccount(accountId: string): Promise<HarnessAuthStatus> {
    if (!this.#store) {
      throw new Error("Meta Muse auth slot storage directory is not configured");
    }
    await this.#cancelBrowserLogin();
    await this.#store.setActiveSlot(accountId);
    this.#cp.riskGuard.reset();
    this.#cp.clearLease();
    await this.#notifyAuthChanged();
    return this.#buildStatus();
  }

  async #logout(accountId?: string): Promise<HarnessAuthStatus> {
    await this.#cancelBrowserLogin();
    this.#passiveDiscoveryExhausted = true;
    this.#interactiveDiscoveryExhausted = true;
    if (!this.#store) {
      this.#memoryCredential = null;
      this.#memoryProfile = null;
      this.#cp.riskGuard.reset();
      this.#cp.clearLease();
      await this.#notifyAuthChanged();
      return this.#buildStatus();
    }
    const index = await this.#store.readIndex();
    const targetId = accountId ?? index.activeSlotId;
    if (targetId && index.slots.some((slot) => slot.id === targetId)) {
      await this.#store.deleteSlot(targetId);
    }
    this.#cp.riskGuard.reset();
    this.#cp.clearLease();
    await this.#notifyAuthChanged();
    return this.#buildStatus();
  }
}
