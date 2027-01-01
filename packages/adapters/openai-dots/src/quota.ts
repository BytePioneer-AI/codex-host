// SPDX-License-Identifier: LGPL-3.0-only
// Strictly read-only ChatGPT WHAM usage quota controller (`GET /backend-api/wham/usage`)
// with TTL caching, single-flight deduplication, and 401/403/429 backoff.

import { isDeepStrictEqual } from "node:util";

import type { InspectHarnessAccountInput } from "@codexhost/harness-adapter";
import {
  harnessAccountSnapshotSchema,
  type AccountCreditBalance,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
  type HarnessLocalizations,
} from "@codexhost/shared-contracts";

import type { CodexReadOnlyAuthProvider } from "./auth.js";
import {
  DEFAULT_CHATGPT_ORIGIN,
  buildDotsHeaders,
  dotsHttpRequest,
  isCloudflareChallengeResponse,
  parseRetryAfterMs,
  type DotsFetch,
} from "./transport.js";

export const DEFAULT_DOTS_QUOTA_TTL_MS = 60_000;
export const DEFAULT_DOTS_QUOTA_TIMEOUT_MS = 8_000;
const BACKOFF_STEPS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

export interface OpenAiDotsQuotaOptions {
  readonly auth: CodexReadOnlyAuthProvider;
  readonly baseUrl?: string | undefined;
  readonly fetchImpl?: DotsFetch | undefined;
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined;
  readonly ttlMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
  readonly onCreditsChanged?: (() => void) | undefined;
}

interface ParsedWindow {
  readonly usedPercent: number;
  readonly periodType: AccountCreditsSnapshot["periodType"];
  readonly windowDurationMins?: number | undefined;
  readonly resetsAtIso?: string | undefined;
  readonly label?: string | undefined;
  readonly localizations?: HarnessLocalizations | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function finitePercent(value: unknown): number | undefined {
  const num = finiteNumber(value);
  if (num === undefined || num < 0 || num > 100) return undefined;
  return num;
}

function parseResetIso(value: Record<string, unknown>, nowMs: number): string | undefined {
  const rawTs = value.reset_at ?? value.resets_at ?? value.resetsAt ?? value.resetAt;
  const numeric = finiteNumber(rawTs);
  if (numeric !== undefined && numeric > 0) {
    const ms = numeric < 1e11 ? Math.floor(numeric * 1_000) : Math.floor(numeric);
    return new Date(ms).toISOString();
  }
  if (typeof rawTs === "string" && rawTs.trim()) {
    const parsed = Date.parse(rawTs.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return new Date(parsed).toISOString();
    }
  }
  const afterSeconds = finiteNumber(value.reset_after_seconds ?? value.resetAfterSeconds);
  if (afterSeconds !== undefined && afterSeconds >= 0) {
    return new Date(nowMs + Math.round(afterSeconds * 1_000)).toISOString();
  }
  return undefined;
}

function classifyPeriod(windowSeconds: number | undefined): {
  readonly periodType: AccountCreditsSnapshot["periodType"];
  readonly windowDurationMins?: number | undefined;
  readonly label?: string | undefined;
  readonly localizations?: HarnessLocalizations | undefined;
} {
  if (!windowSeconds || windowSeconds <= 0) return { periodType: "unknown" };
  const mins = Math.round(windowSeconds / 60);
  if (mins === 300) return { periodType: "five_hour", windowDurationMins: mins };
  if (mins === 1_440) return { periodType: "daily", windowDurationMins: mins };
  if (mins === 10_080) return { periodType: "seven_day", windowDurationMins: mins };
  if (mins >= 40_320 && mins <= 44_640) return { periodType: "monthly", windowDurationMins: mins };
  if (mins >= 1_440 && mins % 1_440 === 0) {
    const days = mins / 1_440;
    return {
      periodType: "unknown",
      windowDurationMins: mins,
      label: days === 1 ? "1-day limit" : `${days}-day limit`,
      localizations: { "zh-CN": { label: `${days} 天额度` } },
    };
  }
  if (mins >= 60 && mins % 60 === 0) {
    const hours = mins / 60;
    return {
      periodType: "unknown",
      windowDurationMins: mins,
      label: hours === 1 ? "1-hour limit" : `${hours}-hour limit`,
      localizations: { "zh-CN": { label: `${hours} 小时额度` } },
    };
  }
  return { periodType: "unknown", windowDurationMins: mins };
}

function parseWindow(raw: unknown, nowMs: number): ParsedWindow | null {
  if (!isRecord(raw)) return null;
  const usedPercent = finitePercent(raw.used_percent ?? raw.usedPercent);
  if (usedPercent === undefined) return null;
  const windowSeconds =
    finiteNumber(raw.limit_window_seconds ?? raw.limitWindowSeconds) ??
    (() => {
      const mins = finiteNumber(raw.window_duration_mins ?? raw.windowDurationMins);
      return mins !== undefined ? mins * 60 : undefined;
    })();
  const classified = classifyPeriod(windowSeconds);
  const resetsAtIso = parseResetIso(raw, nowMs);
  return {
    usedPercent,
    periodType: classified.periodType,
    windowDurationMins: classified.windowDurationMins,
    ...(resetsAtIso ? { resetsAtIso } : {}),
    ...(classified.label ? { label: classified.label } : {}),
    ...(classified.localizations ? { localizations: classified.localizations } : {}),
  };
}

function parseCreditBalance(raw: unknown): AccountCreditBalance | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.unlimited === true) return { unlimited: true };
  if ((raw.has_credits ?? raw.hasCredits) !== true) return undefined;
  const rawBalance = raw.balance;
  if (
    rawBalance === null ||
    rawBalance === undefined ||
    (typeof rawBalance === "string" && rawBalance.trim() === "")
  ) {
    return { balance: null };
  }
  const num = finiteNumber(rawBalance);
  if (num !== undefined && num > 0) return { balance: num };
  return undefined;
}

function secondaryProductLabel(window: ParsedWindow): string {
  if (window.label) return window.label;
  if (window.periodType === "five_hour") return "5-hour window";
  if (window.periodType === "daily") return "Daily window";
  if (window.periodType === "seven_day") return "7-day window";
  if (window.periodType === "weekly") return "Weekly window";
  if (window.periodType === "monthly") return "Monthly window";
  return "Allowance";
}

function formatPlanName(planType: string | undefined): string | undefined {
  if (!planType) return undefined;
  const lower = planType.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower === "team") return "Business";
  if (lower === "pro") return "Pro";
  if (lower === "enterprise") return "Enterprise";
  if (lower === "plus") return "Plus";
  if (lower === "free") return "Free";
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/**
 * Maps a `GET /backend-api/wham/usage` payload into the shared `HarnessAccountSnapshot`.
 */
export function parseWhamUsageToAccountSnapshot(
  raw: unknown,
  options: {
    readonly fallbackEmail?: string | undefined;
    readonly nowMs?: number | undefined;
  } = {},
): HarnessAccountSnapshot | null {
  if (!isRecord(raw)) return null;
  const nowMs = options.nowMs ?? Date.now();
  const rateLimit = isRecord(raw.rate_limit) ? raw.rate_limit : null;

  const primary = parseWindow(rateLimit?.primary_window ?? rateLimit?.primaryWindow, nowMs);
  const secondary = parseWindow(rateLimit?.secondary_window ?? rateLimit?.secondaryWindow, nowMs);
  const creditBalance = parseCreditBalance(raw.credits);

  const resetCreditsRaw = isRecord(raw.rate_limit_reset_credits)
    ? raw.rate_limit_reset_credits
    : isRecord(raw.rateLimitResetCredits)
      ? raw.rateLimitResetCredits
      : null;
  const resetCount = finiteNumber(
    resetCreditsRaw?.available_count ?? resetCreditsRaw?.availableCount,
  );
  const resetCredits =
    resetCount !== undefined && Number.isSafeInteger(resetCount) && resetCount > 0
      ? { availableCount: resetCount }
      : undefined;

  const rawWindows = [primary, secondary].filter((w): w is ParsedWindow => w !== null);
  const ordered =
    rawWindows.length === 2 &&
    rawWindows[0]!.periodType === "seven_day" &&
    rawWindows[1]!.periodType === "five_hour"
      ? [rawWindows[1]!, rawWindows[0]!]
      : rawWindows;

  const productUsage: NonNullable<AccountCreditsSnapshot["productUsage"]> = [];
  if (ordered[1]) {
    const sec = ordered[1];
    productUsage.push({
      product: secondaryProductLabel(sec),
      periodType: sec.periodType,
      usagePercent: sec.usedPercent,
      ...(sec.resetsAtIso ? { resetsAt: sec.resetsAtIso } : {}),
      ...(sec.localizations ? { localizations: sec.localizations } : {}),
    });
  }

  // Include any additional metered rate limits (e.g. model-specific buckets) as extra product usage rows.
  if (Array.isArray(raw.additional_rate_limits)) {
    for (const extra of raw.additional_rate_limits) {
      if (!isRecord(extra)) continue;
      const extraName =
        nonEmptyString(extra.limit_name) ??
        nonEmptyString(extra.metered_feature) ??
        nonEmptyString(extra.name);
      const extraLimit = isRecord(extra.rate_limit) ? extra.rate_limit : extra;
      const extraWin = parseWindow(
        extraLimit.primary_window ?? extraLimit.primaryWindow ?? extraLimit,
        nowMs,
      );
      if (extraName && extraWin) {
        productUsage.push({
          product: extraName,
          periodType: extraWin.periodType,
          usagePercent: extraWin.usedPercent,
          ...(extraWin.resetsAtIso ? { resetsAt: extraWin.resetsAtIso } : {}),
        });
      }
    }
  }

  let credits: AccountCreditsSnapshot | null = null;
  if (ordered[0]) {
    const pri = ordered[0];
    credits = {
      usedPercent: pri.usedPercent,
      periodType: pri.periodType,
      ...(pri.label ? { label: pri.label } : {}),
      ...(pri.localizations ? { localizations: pri.localizations } : {}),
      ...(pri.resetsAtIso ? { resetsAt: pri.resetsAtIso } : {}),
      ...(productUsage.length > 0 ? { productUsage } : {}),
      ...(resetCredits ? { resetCredits } : {}),
      ...(creditBalance ? { creditBalance } : {}),
    };
  } else if (creditBalance) {
    credits = {
      periodType: "unknown",
      creditBalance,
      ...(productUsage.length > 0 ? { productUsage } : {}),
      ...(resetCredits ? { resetCredits } : {}),
    };
  }

  if (!credits) return null;

  const email = nonEmptyString(raw.email) ?? nonEmptyString(options.fallbackEmail);
  const plan = formatPlanName(nonEmptyString(raw.plan_type ?? raw.planType));

  const parsed = harnessAccountSnapshotSchema.safeParse({
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
    credits,
  });
  return parsed.success ? parsed.data : null;
}

export class OpenAiDotsQuotaController {
  readonly #auth: CodexReadOnlyAuthProvider;
  readonly #baseUrl: string;
  readonly #fetchImpl?: DotsFetch | undefined;
  readonly #environment: Readonly<Record<string, string | undefined>>;
  readonly #ttlMs: number;
  readonly #timeoutMs: number;
  readonly #now: () => Date;
  readonly #onCreditsChanged?: (() => void) | undefined;

  #cached: {
    readonly fingerprint: string;
    readonly snapshot: HarnessAccountSnapshot;
    readonly fetchedAtMs: number;
  } | null = null;
  #inFlight: Promise<HarnessAccountSnapshot | null> | null = null;
  #inFlightAbort: AbortController | null = null;
  #cooldownUntilMs = 0;
  #backoffStep = 0;
  #cacheRevision = 0;
  #closed = false;

  constructor(options: OpenAiDotsQuotaOptions) {
    this.#auth = options.auth;
    this.#baseUrl = (options.baseUrl ?? DEFAULT_CHATGPT_ORIGIN).replace(/\/+$/u, "");
    this.#fetchImpl = options.fetchImpl;
    this.#environment = options.environment ?? process.env;
    this.#ttlMs = options.ttlMs ?? DEFAULT_DOTS_QUOTA_TTL_MS;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_DOTS_QUOTA_TIMEOUT_MS;
    this.#now = options.now ?? (() => new Date());
    this.#onCreditsChanged = options.onCreditsChanged;
  }

  get cacheVersion(): string {
    return `${this.#auth.cacheVersion()}:q${this.#cacheRevision}`;
  }

  credits(): AccountCreditsSnapshot | null {
    if (this.#closed) return null;
    return this.#cached?.snapshot.credits ?? null;
  }

  async inspectAccount(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot | null> {
    if (this.#closed) return null;
    const nowMs = this.#now().getTime();
    const credential = await this.#auth.tryGetCredential();
    if (!credential) {
      this.#clearCache();
      return null;
    }

    if (this.#cached && this.#cached.fingerprint !== credential.fingerprint) {
      this.#clearCache();
    }

    const forceRefresh = input?.refresh === true;
    if (!forceRefresh && this.#cached && nowMs - this.#cached.fetchedAtMs < this.#ttlMs) {
      return this.#cached.snapshot;
    }

    if (!forceRefresh && nowMs < this.#cooldownUntilMs) {
      return this.#cached?.snapshot ?? null;
    }

    const fresh = await this.#fetchDeduplicated();
    if (fresh) return fresh;

    if (this.#cached) {
      return forceRefresh
        ? { ...this.#cached.snapshot, freshness: "cached" }
        : this.#cached.snapshot;
    }
    return null;
  }

  async refreshCredits(): Promise<AccountCreditsSnapshot | null> {
    if (this.#closed) return null;
    const snapshot = await this.inspectAccount({ refresh: true });
    return snapshot?.credits ?? null;
  }

  /** Triggered gently after a Turn succeeds; honors TTL and cooldowns without throwing. */
  schedulePassiveRefresh(): void {
    if (this.#closed) return;
    const nowMs = this.#now().getTime();
    if (nowMs < this.#cooldownUntilMs) return;
    if (this.#cached && nowMs - this.#cached.fetchedAtMs < this.#ttlMs) return;
    void this.#fetchDeduplicated().catch(() => undefined);
  }

  invalidate(): void {
    this.#clearCache();
    this.#cooldownUntilMs = 0;
    this.#backoffStep = 0;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#inFlightAbort?.abort();
    this.#inFlightAbort = null;
    this.#inFlight = null;
  }

  #clearCache(): void {
    if (this.#cached !== null) {
      this.#cached = null;
      this.#cacheRevision += 1;
    }
  }

  #applyBackoff(explicitDelayMs?: number): void {
    const nowMs = this.#now().getTime();
    const stepDelay = BACKOFF_STEPS_MS[Math.min(this.#backoffStep, BACKOFF_STEPS_MS.length - 1)]!;
    this.#backoffStep = Math.min(this.#backoffStep + 1, BACKOFF_STEPS_MS.length - 1);
    const delay = explicitDelayMs ?? stepDelay;
    this.#cooldownUntilMs = Math.max(this.#cooldownUntilMs, nowMs + delay);
  }

  #fetchDeduplicated(): Promise<HarnessAccountSnapshot | null> {
    if (this.#inFlight) return this.#inFlight;
    const promise = this.#fetchOnce().finally(() => {
      if (this.#inFlight === promise) {
        this.#inFlight = null;
        this.#inFlightAbort = null;
      }
    });
    this.#inFlight = promise;
    return promise;
  }

  async #fetchOnce(): Promise<HarnessAccountSnapshot | null> {
    if (this.#closed) return null;
    let credential = await this.#auth.tryGetCredential();
    if (!credential) {
      this.#clearCache();
      return null;
    }

    const abort = new AbortController();
    this.#inFlightAbort = abort;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.#closed || abort.signal.aborted) return null;
      try {
        const response = await dotsHttpRequest({
          url: `${this.#baseUrl}/backend-api/wham/usage`,
          method: "GET",
          headers: buildDotsHeaders({
            accessToken: credential.accessToken,
            accountId: credential.accountId,
            origin: this.#baseUrl,
          }),
          timeoutMs: this.#timeoutMs,
          signal: abort.signal,
          fetchImpl: this.#fetchImpl,
          environment: this.#environment,
          secrets: [credential.accessToken],
        });

        if (this.#closed || abort.signal.aborted) return null;
        const nowMs = this.#now().getTime();

        if (response.status === 401) {
          if (attempt === 0) {
            const reloaded = await this.#auth.reloadAfterUnauthorized(credential.accessToken);
            if (reloaded) {
              credential = reloaded;
              continue;
            }
          }
          this.#clearCache();
          this.#applyBackoff();
          return null;
        }

        if (response.status === 403) {
          this.#applyBackoff();
          return null;
        }

        if (response.status === 429) {
          const retryAfter = parseRetryAfterMs(response.headers["retry-after"], nowMs);
          this.#applyBackoff(retryAfter);
          return null;
        }

        if (
          response.status !== 200 ||
          isCloudflareChallengeResponse(
            response.status,
            response.headers["content-type"],
            response.text,
          )
        ) {
          this.#applyBackoff();
          return null;
        }

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(response.text);
        } catch {
          this.#applyBackoff();
          return null;
        }

        const snapshot = parseWhamUsageToAccountSnapshot(parsedJson, {
          fallbackEmail: credential.email,
          nowMs,
        });
        this.#backoffStep = 0;
        this.#cooldownUntilMs = 0;
        if (!snapshot) return null;

        const changed = !isDeepStrictEqual(this.#cached?.snapshot, snapshot);
        this.#cached = {
          fingerprint: credential.fingerprint,
          snapshot,
          fetchedAtMs: nowMs,
        };
        if (changed) {
          this.#cacheRevision += 1;
          this.#onCreditsChanged?.();
        }
        return snapshot;
      } catch {
        if (this.#closed || abort.signal.aborted) return null;
        this.#applyBackoff();
        return null;
      }
    }

    return null;
  }
}
