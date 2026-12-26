import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  harnessAccountSnapshotSchema,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";

/**
 * Custom Anthropic-compatible Providers configured for Claude Code via
 * `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` do not
 * surface official Claude.ai OAuth `rate_limits` through the Agent SDK.
 *
 * Query the configured Provider's own origin (never official Anthropic hosts,
 * and never following redirects) for structured read-only seat or key quota.
 */
const SEAT_QUOTA_PATH = "/quota-api/seats";
const KEY_QUOTA_PATH = "/v1/me/quota";
const REQUEST_TIMEOUT_MS = 10_000;
const SEAT_QUOTA_TIMEOUT_MS = 5_000;
const MAX_CUSTOM_PROVIDER_ACCOUNTS = 8;

/** Zhipu origins expose a Coding Plan usage endpoint instead of seat/key quota. */
const BIGMODEL_QUOTA_PATH = "/api/monitor/usage/quota/limit";
const BIGMODEL_HOSTS = new Set(["open.bigmodel.cn", "api.z.ai"]);

export interface ClaudeCustomProviderConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly hostLabel: string;
}

export type ClaudeCustomProviderAccountsProbeResult =
  | { readonly status: "unconfigured"; readonly accounts: readonly [] }
  | {
      readonly status: "ready";
      readonly accounts: readonly HarnessAccountSnapshot[];
      readonly providerIdentity?: string;
    }
  | {
      readonly status: "empty";
      readonly accounts: readonly [];
      readonly providerIdentity?: string;
    }
  | {
      readonly status: "transientError";
      readonly accounts: readonly [];
      readonly providerIdentity?: string;
    };

function customProviderIdentity(config: ClaudeCustomProviderConfig): string {
  const origin = customProviderEndpoint(config.baseUrl, "/") ?? config.baseUrl;
  return createHash("sha256").update(`${origin}\0${config.apiKey}`).digest("hex");
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function finitePositive(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function validResetAt(value: unknown): string | undefined {
  const text = trimmedString(value);
  return text && Number.isFinite(Date.parse(text)) ? text : undefined;
}

function roundTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

function isOfficialAnthropicHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/u, "");
  return normalized === "anthropic.com" || normalized.endsWith(".anthropic.com");
}

function isOfficialAnthropicBaseUrl(baseUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    Boolean(url.hostname) &&
    isOfficialAnthropicHost(url.hostname)
  );
}

function parseCustomProviderBaseUrl(baseUrl: string): URL | null {
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname) return null;
  if (isOfficialAnthropicHost(url.hostname)) return null;
  return url;
}

export function customProviderEndpoint(baseUrl: string, pathname: string): string | null {
  const url = parseCustomProviderBaseUrl(baseUrl);
  if (!url) return null;
  url.username = "";
  url.password = "";
  url.pathname = pathname;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function claudeConfigDirectory(environment: NodeJS.ProcessEnv): string {
  const home = environment.HOME || environment.USERPROFILE || os.homedir();
  const configured = trimmedString(environment.CLAUDE_CONFIG_DIR);
  return configured ? path.resolve(home, configured) : path.join(home, ".claude");
}

async function readUserSettingsEnv(
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  const file = path.join(claudeConfigDirectory(environment), "settings.json");
  try {
    signal?.throwIfAborted();
    if (!(await stat(file)).isFile()) return {};
    const text = await readFile(file, {
      encoding: "utf8",
      ...(signal ? { signal } : {}),
    });
    const parsed: unknown = JSON.parse(text);
    const env = record(record(parsed).env);
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === "string") result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

type ClaudeCustomProviderResolution =
  | { readonly kind: "unconfigured" }
  | { readonly kind: "customWithoutQuotaConfig" }
  | { readonly kind: "configured"; readonly config: ClaudeCustomProviderConfig };

async function resolveClaudeCustomProvider(
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ClaudeCustomProviderResolution> {
  const settingsEnv = await readUserSettingsEnv(environment, signal);
  const env: NodeJS.ProcessEnv = { ...environment, ...settingsEnv };
  const baseUrl = trimmedString(env.ANTHROPIC_BASE_URL);
  if (!baseUrl || isOfficialAnthropicBaseUrl(baseUrl)) return { kind: "unconfigured" };
  const apiKey = trimmedString(env.ANTHROPIC_AUTH_TOKEN) ?? trimmedString(env.ANTHROPIC_API_KEY);
  if (!apiKey) return { kind: "customWithoutQuotaConfig" };
  const parsedUrl = parseCustomProviderBaseUrl(baseUrl);
  if (!parsedUrl) return { kind: "customWithoutQuotaConfig" };
  return {
    kind: "configured",
    config: {
      baseUrl,
      apiKey,
      hostLabel: parsedUrl.hostname,
    },
  };
}

/**
 * Resolve a non-official Anthropic-compatible Provider from Claude Code's
 * process environment and user `settings.json` `env` (matching Claude Code
 * precedence where `settings.json` `env` overrides inherited process env).
 */
export async function readClaudeCustomProviderConfig(
  environment: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<ClaudeCustomProviderConfig | null> {
  const resolved = await resolveClaudeCustomProvider(environment, signal);
  return resolved.kind === "configured" ? resolved.config : null;
}

interface ProjectedWindow {
  readonly product: string;
  readonly periodType: AccountCreditsSnapshot["periodType"];
  readonly scope?: NonNullable<AccountCreditsSnapshot["productUsage"]>[number]["scope"];
  readonly usagePercent: number;
  readonly used?: number;
  readonly limit?: number;
  readonly unit?: string;
  readonly resetsAt?: string;
}

function creditsFromWindows(windows: readonly ProjectedWindow[]): AccountCreditsSnapshot | null {
  const [primary, ...others] = windows;
  if (!primary) return null;
  const genericPrimary =
    !primary.scope && (primary.product === "5-hour window" || primary.product === "7-day window");
  return {
    usedPercent: primary.usagePercent,
    periodType: primary.periodType,
    ...(primary.scope ? { scope: primary.scope } : {}),
    ...(!genericPrimary ? { label: primary.product } : {}),
    ...(primary.used !== undefined ? { used: primary.used } : {}),
    ...(primary.limit !== undefined ? { limit: primary.limit } : {}),
    ...(primary.unit ? { unit: primary.unit } : {}),
    ...(primary.resetsAt ? { resetsAt: primary.resetsAt } : {}),
    ...(others.length
      ? {
          productUsage: others.map(
            ({ product, periodType, scope, usagePercent, used, limit, unit, resetsAt }) => ({
              product,
              periodType,
              ...(scope ? { scope } : {}),
              usagePercent,
              ...(used !== undefined ? { used } : {}),
              ...(limit !== undefined ? { limit } : {}),
              ...(unit ? { unit } : {}),
              ...(resetsAt ? { resetsAt } : {}),
            }),
          ),
        }
      : {}),
  };
}

function readSeatWindow(
  value: unknown,
  product: string,
  periodType: AccountCreditsSnapshot["periodType"],
  scope?: string,
): ProjectedWindow | null {
  const window = record(value);
  const ratio = finiteNonNegative(window.used);
  if (ratio === null || ratio > 1) return null;
  const resetsAt = validResetAt(window.reset_at);
  return {
    product,
    periodType,
    ...(scope ? { scope: { id: scope, label: scope } } : {}),
    usagePercent: Math.round(ratio * 10_000) / 100,
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/**
 * Project `GET /quota-api/seats` (`object: "key_seats"`) into CodexHost
 * account snapshots. Missing or invalid windows are omitted rather than
 * fabricated; real zero utilization is preserved.
 */
export function projectCustomProviderSeatQuota(
  payload: unknown,
  fallbackLabel?: string,
): HarnessAccountSnapshot[] {
  const data = record(payload);
  if (data.object !== "key_seats" || !Array.isArray(data.seats)) return [];
  const baseLabel = trimmedString(data.name) ?? trimmedString(fallbackLabel);
  const multiSeat = data.seats.length > 1;
  const accounts: HarnessAccountSnapshot[] = [];

  for (const [index, entry] of data.seats.entries()) {
    if (accounts.length >= MAX_CUSTOM_PROVIDER_ACCOUNTS) break;
    const seat = record(entry);
    const windows = [
      readSeatWindow(seat.w5h, "5-hour window", "five_hour"),
      readSeatWindow(seat.w7d, "7-day window", "seven_day"),
      readSeatWindow(seat.opus7d, "Opus · 7-day", "seven_day", "Opus"),
      readSeatWindow(seat.sonnet7d, "Sonnet · 7-day", "seven_day", "Sonnet"),
      readSeatWindow(seat.fable7d, "Fable · 7-day", "seven_day", "Fable"),
    ].filter((window): window is ProjectedWindow => window !== null);
    const credits = creditsFromWindows(windows);
    if (!credits) continue;

    const seatNo =
      typeof seat.no === "number" && Number.isSafeInteger(seat.no) && seat.no > 0
        ? seat.no
        : index + 1;
    const label = multiSeat
      ? baseLabel
        ? `${baseLabel} · #${seatNo}`
        : `#${seatNo}`
      : (baseLabel ?? `#${seatNo}`);
    const plan = trimmedString(seat.tier);
    const parsed = harnessAccountSnapshotSchema.safeParse({
      ...(label ? { label: label.slice(0, 256) } : {}),
      ...(plan ? { plan: plan.slice(0, 128) } : {}),
      credits,
    });
    if (parsed.success) accounts.push(parsed.data);
  }

  return accounts;
}

function readCappedUsdWindow(
  value: unknown,
  product: string,
  periodType: AccountCreditsSnapshot["periodType"],
): ProjectedWindow | null {
  const window = record(value);
  const limit = finitePositive(window.limit);
  const used = finiteNonNegative(window.used);
  if (limit === null || used === null) return null;
  const resetsAt = validResetAt(window.reset_at);
  return {
    product,
    periodType,
    usagePercent: Math.min(100, Math.round((used / limit) * 10_000) / 100),
    used: roundTwoDecimals(used),
    limit: roundTwoDecimals(limit),
    unit: "USD",
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/**
 * Project `GET /v1/me/quota` (`object: "api_key_quota"`) when a custom Provider
 * key has no dedicated seats but enforces explicit USD window or total limits.
 * Unlimited keys (every limit `null`) are omitted.
 */
export function projectCustomProviderKeyQuota(
  payload: unknown,
  fallbackLabel?: string,
): HarnessAccountSnapshot | null {
  const data = record(payload);
  if (data.object !== "api_key_quota") return null;
  const key = record(data.key);
  if (key.expired === true) return null;
  if (typeof key.status === "string" && key.status !== "active") return null;
  const label = trimmedString(key.name) ?? trimmedString(fallbackLabel);

  const windowsMap = record(data.windows);
  const windows = [
    readCappedUsdWindow(windowsMap["5h"], "5-hour window", "five_hour"),
    readCappedUsdWindow(windowsMap["7d"], "7-day window", "seven_day"),
  ].filter((window): window is ProjectedWindow => window !== null);
  const credits = creditsFromWindows(windows);
  if (credits) {
    const parsed = harnessAccountSnapshotSchema.safeParse({
      ...(label ? { label: label.slice(0, 256) } : {}),
      credits,
    });
    return parsed.success ? parsed.data : null;
  }

  const usd = record(data.usd);
  const limit = finitePositive(usd.limit);
  if (limit === null) return null;
  const used = finiteNonNegative(usd.used);
  const remaining =
    finiteNonNegative(usd.remaining) ?? (used !== null ? Math.max(0, limit - used) : null);
  if (remaining === null) return null;
  const parsed = harnessAccountSnapshotSchema.safeParse({
    ...(label ? { label: label.slice(0, 256) } : {}),
    balance: {
      amount: roundTwoDecimals(remaining),
      currency: "USD",
      ...(label ? { label: label.slice(0, 128) } : {}),
    },
  });
  return parsed.success ? parsed.data : null;
}

type FetchJsonResult =
  | { readonly ok: true; readonly payload: unknown }
  | { readonly ok: false; readonly transient: boolean };

function isBigModelProviderHost(hostname: string): boolean {
  return BIGMODEL_HOSTS.has(hostname.toLowerCase().replace(/\.+$/u, ""));
}

/**
 * Project `GET /api/monitor/usage/quota/limit` (`data.limits[]`) into CodexHost
 * account snapshots. `percentage` is the used share of each window; windows are
 * assembled in the fixed order 5-hour → 7-day → monthly tool calls regardless
 * of the API's array order, so the 5-hour window always leads. Raw usage totals
 * exist only for the tool-call limit.
 */
export function projectBigModelQuotaLimits(
  payload: unknown,
  fallbackLabel: string,
): HarnessAccountSnapshot | null {
  const envelope = record(payload);
  if (envelope.success === false) return null;
  const data = record(envelope.data);
  if (!Array.isArray(data.limits)) return null;
  const plan = trimmedString(data.planName) ?? trimmedString(data.level);
  const resetsAtOf = (entry: Record<string, unknown>): string | undefined => {
    const timestamp = finiteNonNegative(entry.nextResetTime);
    if (timestamp === null || timestamp <= 0) return undefined;
    // Outside Date's time-value range getTime() is NaN, so this never throws.
    const date = new Date(timestamp);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  };
  let fiveHour: ProjectedWindow | undefined;
  let sevenDay: ProjectedWindow | undefined;
  let toolCalls: ProjectedWindow | undefined;
  for (const entry of data.limits) {
    const limit = record(entry);
    const percentage = finiteNonNegative(limit.percentage);
    if (percentage === null || percentage > 100) continue;
    const resetsAt = resetsAtOf(limit);
    const tokenWindow =
      limit.type === "TOKENS_LIMIT" || limit.type === "CREDIT_LIMIT" ? limit : undefined;
    if (tokenWindow && limit.unit === 3) {
      fiveHour ??= {
        product: "5-hour window",
        periodType: "five_hour",
        usagePercent: percentage,
        ...(resetsAt ? { resetsAt } : {}),
      };
    } else if (tokenWindow && limit.unit === 6) {
      sevenDay ??= {
        product: "7-day window",
        periodType: "seven_day",
        usagePercent: percentage,
        ...(resetsAt ? { resetsAt } : {}),
      };
    } else if (limit.type === "TIME_LIMIT") {
      const used = finiteNonNegative(limit.currentValue) ?? undefined;
      const limitTotal = finiteNonNegative(limit.usage) ?? undefined;
      toolCalls ??= {
        product: "Monthly tool calls",
        periodType: "monthly",
        scope: {
          id: "tool_calls",
          label: "Tool calls",
          localizations: {
            en: { label: "Tool calls" },
            es: { label: "Llamadas a herramientas" },
            "zh-CN": { label: "工具调用" },
          },
        },
        usagePercent: percentage,
        ...(used !== undefined ? { used } : {}),
        ...(limitTotal !== undefined ? { limit: limitTotal } : {}),
        unit: "calls",
        ...(resetsAt ? { resetsAt } : {}),
      };
    }
  }
  const credits = creditsFromWindows(
    [fiveHour, sevenDay, toolCalls].filter(
      (window): window is ProjectedWindow => window !== undefined,
    ),
  );
  if (!credits) return null;
  const parsed = harnessAccountSnapshotSchema.safeParse({
    ...(fallbackLabel ? { label: fallbackLabel.slice(0, 256) } : {}),
    ...(plan ? { plan: plan.slice(0, 128) } : {}),
    credits,
  });
  return parsed.success ? parsed.data : null;
}

async function fetchJson(
  url: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  authStyle: "bearer" | "raw" = "bearer",
): Promise<FetchJsonResult> {
  const response = await fetchImpl(url, {
    headers: {
      Authorization: authStyle === "raw" ? apiKey : `Bearer ${apiKey}`,
      Accept: "application/json",
    },
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    const transient = response.status === 408 || response.status === 429 || response.status >= 500;
    return { ok: false, transient };
  }
  try {
    return { ok: true, payload: await response.json() };
  } catch (error) {
    // Only JSON parse errors (e.g. HTML or non-JSON 200 bodies on unsupported
    // proxies) are non-transient; dropped streams / socket resets throw non-SyntaxError.
    return { ok: false, transient: signal.aborted || !(error instanceof SyntaxError) };
  }
}

async function withTimeout<T>(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  callerSignal?.throwIfAborted();
  const controller = new AbortController();
  let rejectOnAbort!: (reason?: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = reject;
  });
  const abort = (reason: unknown) => {
    if (!controller.signal.aborted) controller.abort(reason);
    rejectOnAbort(reason);
  };
  const onCallerAbort = () => abort(callerSignal?.reason ?? new Error("Aborted"));
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(
    () => abort(new Error("Custom Provider quota request timed out")),
    timeoutMs,
  );
  timer.unref();
  const pending = Promise.resolve().then(() => task(controller.signal));
  void pending.catch(() => undefined);
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}

/**
 * Probe read-only account quota from a configured non-official Claude
 * Provider's own origin while distinguishing unconfigured providers, confirmed
 * empty responses, and transient failures (timeouts, network errors, 408/429/5xx).
 * Never sends credentials to official Anthropic endpoints or across redirects.
 */
export async function probeClaudeCustomProviderAccounts(
  input: {
    environment?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    fetch?: typeof fetch;
    readConfig?: (signal?: AbortSignal) => Promise<ClaudeCustomProviderConfig | null>;
  } = {},
): Promise<ClaudeCustomProviderAccountsProbeResult> {
  const callerSignal = input.signal;
  if (callerSignal?.aborted) return { status: "transientError", accounts: [] };
  const deadline = Date.now() + REQUEST_TIMEOUT_MS;
  const remainingMs = () => Math.max(0, deadline - Date.now());
  const environment = input.environment ?? process.env;
  let resolution: ClaudeCustomProviderResolution;
  try {
    resolution = await withTimeout(callerSignal, remainingMs(), async (signal) => {
      if (input.readConfig) {
        const config = await input.readConfig(signal);
        return config ? { kind: "configured", config } : { kind: "unconfigured" };
      }
      return resolveClaudeCustomProvider(environment, signal);
    });
  } catch {
    return { status: "transientError", accounts: [] };
  }
  if (callerSignal?.aborted) return { status: "transientError", accounts: [] };
  if (resolution.kind === "unconfigured") return { status: "unconfigured", accounts: [] };
  if (resolution.kind === "customWithoutQuotaConfig") return { status: "empty", accounts: [] };
  const { config } = resolution;

  const providerIdentity = customProviderIdentity(config);
  const fetchImpl = input.fetch ?? fetch;
  let transientFailure = false;

  // Zhipu origins answer the Coding Plan usage endpoint; their seats/key-quota
  // paths would 404, so probe that one instead.
  if (isBigModelProviderHost(config.hostLabel)) {
    const quotaUrl = customProviderEndpoint(config.baseUrl, BIGMODEL_QUOTA_PATH);
    if (!quotaUrl) return { status: "empty", accounts: [], providerIdentity };
    const quotaResult = await withTimeout(callerSignal, remainingMs(), (signal) =>
      fetchJson(quotaUrl, config.apiKey, fetchImpl, signal, "raw"),
    ).catch((): FetchJsonResult => ({ ok: false, transient: true }));
    if (callerSignal?.aborted) {
      return { status: "transientError", accounts: [], providerIdentity };
    }
    if (!quotaResult.ok) {
      return {
        status: quotaResult.transient ? "transientError" : "empty",
        accounts: [],
        providerIdentity,
      };
    }
    const account = projectBigModelQuotaLimits(quotaResult.payload, config.hostLabel);
    return account
      ? { status: "ready", accounts: [account], providerIdentity }
      : { status: "empty", accounts: [], providerIdentity };
  }

  const seatsUrl = customProviderEndpoint(config.baseUrl, SEAT_QUOTA_PATH);
  const seatsBudget = Math.min(SEAT_QUOTA_TIMEOUT_MS, remainingMs());
  if (seatsUrl) {
    if (seatsBudget <= 0) {
      transientFailure = true;
    } else {
      const seatsResult = await withTimeout(callerSignal, seatsBudget, (signal) =>
        fetchJson(seatsUrl, config.apiKey, fetchImpl, signal),
      ).catch((): FetchJsonResult => ({ ok: false, transient: true }));
      if (callerSignal?.aborted) {
        return { status: "transientError", accounts: [], providerIdentity };
      }
      if (seatsResult.ok) {
        const seats = projectCustomProviderSeatQuota(seatsResult.payload, config.hostLabel);
        if (seats.length > 0) return { status: "ready", accounts: seats, providerIdentity };
      } else if (seatsResult.transient) {
        transientFailure = true;
      }
    }
  }

  const quotaUrl = customProviderEndpoint(config.baseUrl, KEY_QUOTA_PATH);
  const quotaBudget = remainingMs();
  if (quotaUrl && !callerSignal?.aborted) {
    if (quotaBudget <= 0) {
      transientFailure = true;
    } else {
      const quotaResult = await withTimeout(callerSignal, quotaBudget, (signal) =>
        fetchJson(quotaUrl, config.apiKey, fetchImpl, signal),
      ).catch((): FetchJsonResult => ({ ok: false, transient: true }));
      if (callerSignal?.aborted) {
        return { status: "transientError", accounts: [], providerIdentity };
      }
      if (quotaResult.ok) {
        const account = projectCustomProviderKeyQuota(quotaResult.payload, config.hostLabel);
        if (account) return { status: "ready", accounts: [account], providerIdentity };
      } else if (quotaResult.transient) {
        transientFailure = true;
      }
    }
  }

  return {
    status: transientFailure ? "transientError" : "empty",
    accounts: [],
    providerIdentity,
  };
}

/**
 * Fetch read-only account quota from a configured non-official Claude Provider's
 * own origin. Never sends credentials to official Anthropic endpoints or across
 * HTTP redirects. Every failure yields an empty list.
 */
export async function fetchClaudeCustomProviderAccounts(
  input: {
    environment?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    fetch?: typeof fetch;
    readConfig?: (signal?: AbortSignal) => Promise<ClaudeCustomProviderConfig | null>;
  } = {},
): Promise<HarnessAccountSnapshot[]> {
  const result = await probeClaudeCustomProviderAccounts(input);
  return [...result.accounts];
}
