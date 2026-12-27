import type { InspectHarnessAccountInput } from "@codexhost/harness-adapter";
import type { HarnessAccountSnapshot } from "@codexhost/shared-contracts";
import path from "node:path";

import {
  authVersion,
  fetchGrokAccount,
  resolveGrokHome,
  type GrokCreditsSnapshot,
  type UnifiedQuotaCache,
} from "./grok-credits.js";

export interface GrokQuotaDependencies {
  fetchCredits?(input: { environment?: NodeJS.ProcessEnv }): Promise<GrokCreditsSnapshot | null>;
  fetchAccount?(input: {
    allowCredentialRefresh?: boolean;
    command?: string;
    environment?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  }): Promise<HarnessAccountSnapshot | null>;
}

export interface GrokQuotaControllerOptions {
  command?: string;
  environment?: NodeJS.ProcessEnv;
  dependencies: GrokQuotaDependencies;
  effectiveEnvironment: () => Promise<NodeJS.ProcessEnv | undefined>;
  hasSessions: () => boolean;
  isClosed: () => boolean;
  notifyCreditsChanged: () => void;
}

/** Coordinates account inspection, Composer quota polling, cache invalidation, and native login watching. */
export class GrokQuotaController {
  readonly #options: GrokQuotaControllerOptions;
  readonly #accountAbort = new AbortController();
  #creditsRefresh: Promise<GrokCreditsSnapshot | null> | null = null;
  #creditsGeneration = 0;
  #unifiedQuota: UnifiedQuotaCache = {};
  #loginCheck: NodeJS.Timeout | undefined;

  constructor(options: GrokQuotaControllerOptions) {
    this.#options = options;
  }

  accountCacheVersion(): string | null {
    return authVersion(path.join(resolveGrokHome(this.#options.environment), "auth.json"));
  }

  invalidate(): void {
    clearInterval(this.#loginCheck);
    this.#loginCheck = undefined;
    this.#unifiedQuota = {};
    this.#creditsRefresh = null;
    this.#creditsGeneration++;
  }

  close(): void {
    this.#accountAbort.abort();
    this.invalidate();
  }

  watchUnifiedLogin(): void {
    const login = this.#unifiedQuota.entry?.unified;
    if (!login || !this.#options.hasSessions() || this.#options.isClosed() || this.#loginCheck) {
      return;
    }
    // Native CLI login bypasses the Host's auth mutation events. Only monitor
    // metadata while an open Composer can be displaying this subscription.
    this.#loginCheck = setInterval(() => {
      if (this.#options.hasSessions() && login.isCurrent()) return;
      clearInterval(this.#loginCheck);
      this.#loginCheck = undefined;
      if (!this.#options.hasSessions()) return;
      this.credits();
      this.#options.notifyCreditsChanged();
      this.watchUnifiedLogin();
    }, 1_000).unref();
  }

  async inspectAccount(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot | null> {
    if (this.#options.isClosed()) return null;
    const generation = this.#creditsGeneration;
    const effectiveEnv = await this.#options.effectiveEnvironment();
    if (generation !== this.#creditsGeneration) return null;
    const account = await (this.#options.dependencies.fetchAccount ?? fetchGrokAccount)({
      unifiedCache: this.#unifiedQuota,
      ...(input?.allowCredentialRefresh === false ? { allowCredentialRefresh: false } : {}),
      ...(this.#options.command ? { command: this.#options.command } : {}),
      ...(effectiveEnv ? { environment: effectiveEnv } : {}),
      signal: this.#accountAbort.signal,
    });
    // A login change or close also invalidates the result for the waiting caller.
    if (generation !== this.#creditsGeneration) return null;
    this.watchUnifiedLogin();
    // The account overview reports the shared plan cap. Product breakdowns
    // remain available through credits(), not a Renderer Harness-ID filter.
    if (!account?.credits) return account;
    const credits = { ...account.credits };
    delete credits.productUsage;
    return { ...account, credits };
  }

  credits(): GrokCreditsSnapshot | null {
    const login = this.#unifiedQuota.entry?.unified;
    if (login && (Date.now() >= login.until || !login.isCurrent())) delete this.#unifiedQuota.entry;
    return this.#unifiedQuota.entry?.snapshot ?? null;
  }

  refreshCredits(): Promise<GrokCreditsSnapshot | null> {
    if (this.#options.isClosed()) return Promise.resolve(null);
    if (this.#creditsRefresh) return this.#creditsRefresh;
    const task = this.#loadCredits().finally(() => {
      if (this.#creditsRefresh === task) {
        this.#creditsRefresh = null;
      }
    });
    this.#creditsRefresh = task;
    return task;
  }

  scheduleCreditsRefresh(): void {
    void this.refreshCredits();
  }

  async refreshTurnCredits(): Promise<boolean> {
    const cache = this.#unifiedQuota;
    // credits() evicts expired entries. Compare against what the Composer last saw.
    const before = cache.entry?.snapshot ?? null;
    await this.refreshCredits();
    // A newer account inspection can supersede this refresh and commit after it.
    while (cache === this.#unifiedQuota && cache.refresh) await cache.refresh;
    return cache === this.#unifiedQuota && this.credits() !== before;
  }

  async #loadCredits(): Promise<GrokCreditsSnapshot | null> {
    const generation = this.#creditsGeneration;
    try {
      const effectiveEnv = await this.#options.effectiveEnvironment();
      if (generation !== this.#creditsGeneration || this.#options.isClosed()) return null;
      const cache = this.#unifiedQuota;
      const input = effectiveEnv ? { environment: effectiveEnv } : {};
      if (this.#options.dependencies.fetchCredits) {
        const snapshot = await this.#options.dependencies.fetchCredits(input);
        if (snapshot) cache.entry = { snapshot };
      } else {
        await fetchGrokAccount({
          ...input,
          ...(this.#options.command ? { command: this.#options.command } : {}),
          unifiedCache: cache,
          includePlan: false,
          signal: this.#accountAbort.signal,
        });
      }
    } catch {
      // Optional telemetry cannot fail a Turn.
    }
    if (generation !== this.#creditsGeneration || this.#options.isClosed()) return null;
    this.watchUnifiedLogin();
    return this.credits();
  }
}
