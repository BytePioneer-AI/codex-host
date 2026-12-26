import { createHash } from "node:crypto";
import {
  harnessAccountSnapshotSchema,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";

import { devinCredentials, type DevinCredentials } from "./credentials.js";
import { DEVIN_CLIENT_INFO } from "./transport.js";

const DEFAULT_API_SERVER_URL = "https://server.codeium.com";
/** The Connect RPC Devin CLI itself calls for plan and quota state. */
const USER_STATUS_PATH = "/exa.seat_management_pb.SeatManagementService/GetUserStatus";
const REQUEST_TIMEOUT_MS = 10_000;
/** Minimum interval between background refreshes for the same credential. */
export const DEVIN_CREDITS_REFRESH_COOLDOWN_MS = 60_000;

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
/** proto3 JSON encodes int64 as a decimal string and int32 as a number. */
const integer = (value: unknown): number | undefined => {
  const parsed = typeof value === "string" && /^-?\d+$/u.test(value) ? Number(value) : value;
  return typeof parsed === "number" && Number.isSafeInteger(parsed) ? parsed : undefined;
};
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

interface DevinQuotaWindow {
  usedPercent: number;
  resetsAt?: string;
}

/**
 * proto3 JSON omits zero values, so an exhausted window arrives with its reset
 * time but no remaining percentage. Without either field the window is unknown.
 */
function quotaWindow(remainingValue: unknown, resetValue: unknown): DevinQuotaWindow | undefined {
  const reset = integer(resetValue);
  const resetsAt =
    reset !== undefined && reset > 0 ? new Date(reset * 1000).toISOString() : undefined;
  const remaining = integer(remainingValue) ?? (resetsAt ? 0 : undefined);
  if (remaining === undefined || remaining < 0 || remaining > 100) return undefined;
  return { usedPercent: 100 - remaining, ...(resetsAt ? { resetsAt } : {}) };
}

/**
 * Projects `GetUserStatusResponse` (Connect JSON). Only quota billing reports
 * daily/weekly percentages; credits and ACU plans, and windows the plan hides
 * (`hideDailyQuota` / `hideWeeklyQuota`), are not shown.
 */
export function projectDevinUserStatus(response: unknown): HarnessAccountSnapshot | null {
  const userStatus = record(record(response).userStatus);
  const planStatus = record(userStatus.planStatus);
  const planInfo = record(planStatus.planInfo);
  if (planInfo.billingStrategy !== "BILLING_STRATEGY_QUOTA") return null;
  const daily =
    planInfo.hideDailyQuota === true
      ? undefined
      : quotaWindow(planStatus.dailyQuotaRemainingPercent, planStatus.dailyQuotaResetAtUnix);
  const weekly =
    planInfo.hideWeeklyQuota === true
      ? undefined
      : quotaWindow(planStatus.weeklyQuotaRemainingPercent, planStatus.weeklyQuotaResetAtUnix);
  const credits: AccountCreditsSnapshot | undefined = daily
    ? {
        ...daily,
        label: "Daily limit",
        localizations: { es: { label: "Cuota diaria" }, "zh-CN": { label: "日额度" } },
        periodType: "daily",
        ...(weekly
          ? {
              productUsage: [
                {
                  product: "Weekly limit",
                  periodType: "weekly" as const,
                  usagePercent: weekly.usedPercent,
                  ...(weekly.resetsAt ? { resetsAt: weekly.resetsAt } : {}),
                },
              ],
            }
          : {}),
      }
    : weekly
      ? { ...weekly, periodType: "weekly" }
      : undefined;
  if (!credits) return null;
  const email = text(userStatus.email);
  const plan = text(planInfo.planName);
  const result = harnessAccountSnapshotSchema.safeParse({
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
    credits,
  });
  return result.success ? result.data : null;
}

/** The CLI's own server, HTTPS only; the key is never sent anywhere else. */
function userStatusUrl(apiServerUrl: string | undefined): string | undefined {
  try {
    const server = new URL(apiServerUrl ?? DEFAULT_API_SERVER_URL);
    if (server.protocol !== "https:" || server.username || server.password) return undefined;
    return `${server.origin}${server.pathname.replace(/\/+$/u, "")}${USER_STATUS_PATH}`;
  } catch {
    return undefined;
  }
}

/**
 * Reads plan status with the stored CLI login. Resolves null when the account
 * has no reportable quota or the server rejects the request (an invalid key is
 * a 400); throws on transient failures (network, timeout, 429, 5xx, malformed
 * body) so callers can keep a known value.
 */
export async function fetchDevinAccount(
  credentials: Pick<DevinCredentials, "apiKey" | "apiServerUrl">,
  input: { signal?: AbortSignal; fetch?: typeof fetch } = {},
): Promise<HarnessAccountSnapshot | null> {
  const url = userStatusUrl(credentials.apiServerUrl);
  if (!url) return null;
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await (input.fetch ?? fetch)(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1" },
    // The server rejects metadata without the client identity fields.
    body: JSON.stringify({
      metadata: {
        apiKey: credentials.apiKey,
        ideName: DEVIN_CLIENT_INFO.name,
        ideVersion: DEVIN_CLIENT_INFO.version,
        extensionName: DEVIN_CLIENT_INFO.name,
        extensionVersion: DEVIN_CLIENT_INFO.version,
        locale: "en",
      },
    }),
    redirect: "error",
    signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
  });
  if (response.status === 429 || response.status >= 500)
    throw new Error(`Devin user status failed with HTTP ${response.status}`);
  if (!response.ok) return null;
  return projectDevinUserStatus(await response.json());
}

export interface DevinAccountQuotaOptions {
  environment: NodeJS.ProcessEnv;
  resolveEnvironment?: () => Promise<NodeJS.ProcessEnv>;
  readCredentials?: (environment: NodeJS.ProcessEnv) => Promise<DevinCredentials | undefined>;
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * Owns the account credits cache. `inspect()` always queries; `refresh()` is
 * coalesced and rate limited per credential, and a changed or removed key
 * drops the previous account's value before anything else is returned.
 * Environment key overrides (including the CLI's own `WINDSURF_API_KEY`) may
 * bill a different account than the stored login, so they report nothing.
 */
export class DevinAccountQuota {
  readonly #options: DevinAccountQuotaOptions;
  readonly #abort = new AbortController();
  #credits: AccountCreditsSnapshot | null = null;
  #keyFingerprint: string | undefined;
  #fetchedAt = Number.NEGATIVE_INFINITY;
  #refresh: Promise<AccountCreditsSnapshot | null> | undefined;
  #generation = 0;

  constructor(options: DevinAccountQuotaOptions) {
    this.#options = options;
  }

  invalidate(): void {
    this.#generation += 1;
    this.#credits = null;
    this.#keyFingerprint = undefined;
    this.#fetchedAt = Number.NEGATIVE_INFINITY;
    this.#refresh = undefined;
  }

  credits(): AccountCreditsSnapshot | null {
    return this.#credits;
  }

  async inspect(): Promise<HarnessAccountSnapshot | null> {
    try {
      return await this.#load(true);
    } catch {
      return null;
    }
  }

  refresh(): Promise<AccountCreditsSnapshot | null> {
    const generation = this.#generation;
    this.#refresh ??= this.#load(false)
      .then(() => this.#credits)
      .catch(() => this.#credits)
      .finally(() => {
        if (this.#generation === generation) {
          this.#refresh = undefined;
        }
      });
    return this.#refresh;
  }

  close(): void {
    this.#generation += 1;
    this.#abort.abort();
    this.#credits = null;
  }

  async #storedLogin(): Promise<DevinCredentials | undefined> {
    const environment = this.#options.resolveEnvironment
      ? await this.#options.resolveEnvironment()
      : this.#options.environment;
    if (environment.WINDSURF_API_KEY?.trim()) return undefined;
    const credentials = await (this.#options.readCredentials ?? devinCredentials)(environment);
    return credentials?.source === "file" ? credentials : undefined;
  }

  async #load(force: boolean): Promise<HarnessAccountSnapshot | null> {
    if (this.#abort.signal.aborted) return null;
    const generation = this.#generation;
    const credentials = await this.#storedLogin();
    if (this.#abort.signal.aborted || generation !== this.#generation) return null;
    const fingerprint = credentials
      ? createHash("sha256")
          .update(`${credentials.apiServerUrl ?? ""}\n${credentials.apiKey}`)
          .digest("hex")
      : undefined;
    if (fingerprint !== this.#keyFingerprint) {
      this.#keyFingerprint = fingerprint;
      this.#credits = null;
      this.#fetchedAt = Number.NEGATIVE_INFINITY;
    }
    if (!credentials) return null;
    const now = this.#options.now ?? Date.now;
    if (!force && now() - this.#fetchedAt < DEVIN_CREDITS_REFRESH_COOLDOWN_MS) return null;
    // Stamped before the request so a failing server is also rate limited.
    this.#fetchedAt = now();
    const account = await fetchDevinAccount(credentials, {
      signal: this.#abort.signal,
      ...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
    });
    // A slower response for a key that has since changed must not overwrite the new account.
    if (
      this.#abort.signal.aborted ||
      generation !== this.#generation ||
      fingerprint !== this.#keyFingerprint
    ) {
      return null;
    }
    this.#credits = account?.credits ?? null;
    return account;
  }
}
