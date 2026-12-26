import type { WorkBuddyDistribution } from "./distribution.js";

export interface WorkBuddyBalanceCredential {
  readonly token: string;
  readonly uid: string;
  readonly enterpriseId?: string;
  readonly domain?: string;
}

export interface BillingHttpContext {
  readonly origin: string;
  readonly fetch: typeof fetch;
  readonly requestTimeoutMs: number;
  readonly signal: AbortSignal;
  readonly random: () => number;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now: () => number;
}

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const PAGE_SIZE = 200;
const MAX_PAGES = 10;
const RETRY_ATTEMPTS = 3;

// Native package codes (`k` enum) from WorkBuddy Desktop's billing module.
export const PAID_PACKAGE_CODES = [
  "TCACA_code_002_AkiJS3ZHF5",
  "TCACA_code_005_maRGyrHhw1",
  "TCACA_code_003_FAnt7lcmRT",
  "TCACA_code_023_4xbGhMrE6q",
  "TCACA_code_026_BaESVICNoi",
  "TCACA_code_027_0FCGVA6vSa",
  "TCACA_code_043_6oIkxT7Z0S",
  "TCACA_code_009_0XmEQc2xOf",
  "TCACA_code_038_OhvqZtiPKr",
  "TCACA_code_036_lupO5WgNdG",
] as const;

export const FREE_PACKAGE_CODES = [
  "TCACA_code_001_PqouKr6QWV",
  "TCACA_code_008_cfWoLwvjU4",
  "TCACA_code_035_ArVxJcGDsm",
  "TCACA_code_006_DbXS0lrypC",
  "TCACA_code_039_KRcQj7wUat",
  "TCACA_code_040_mi9rCYg46x",
  "TCACA_code_007_nzdH5h4Nl0",
  "TCACA_code_028_NtpWi0jzXs",
  "TCACA_code_037_WxOD3MpI2o",
  "TCACA_code_029_6wCGEWquYy",
  "TCACA_code_030_BjSt89qTvr",
] as const;

const FREE_PACKAGE_CODE_SET: ReadonlySet<string> = new Set(FREE_PACKAGE_CODES);

/**
 * Carries only an HTTP status and fixed generic message — never response bodies,
 * URLs with query secrets, or headers that could leak `Authorization`.
 */
export class BillingRequestError extends Error {
  readonly status: number | undefined;
  readonly retriable: boolean;

  constructor(message: string, options: { status?: number; retriable: boolean }) {
    super(message);
    this.name = "BillingRequestError";
    this.status = options.status;
    this.retriable = options.retriable;
  }
}

export function isBillingStatus(error: unknown, status: number): boolean {
  return error instanceof BillingRequestError && error.status === status;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

/** Races a promise against signal abort so non-cooperative mocks/sockets cannot hang a flight. */
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal ? abortReason(signal) : undefined);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isRetriableError(error: unknown): boolean {
  if (error instanceof BillingRequestError) return error.retriable;
  // Network failures and per-request timeouts have no HTTP status and are retriable.
  return true;
}

function retryDelayMs(attempt: number, random: () => number): number {
  const base = Math.min(1_000 * 2 ** (attempt - 1), 8_000);
  const jittered = base * (1 + (random() * 2 - 1) * 0.3);
  return Math.max(0, Math.round(jittered));
}

async function withRetry<T>(context: BillingHttpContext, run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (context.signal.aborted || attempt >= RETRY_ATTEMPTS || !isRetriableError(error)) {
        throw error;
      }
      // Sleep outside the inner try so aborts propagate immediately without another retry.
      await context.sleep(retryDelayMs(attempt, context.random), context.signal);
    }
  }
  throw new BillingRequestError("retry exhausted", { retriable: false });
}

async function readBoundedJson(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<unknown> {
  const body = response.body;
  if (!body) throw new Error("missing response body");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const next = await raceWithAbort(reader.read(), signal);
      if (next.done) break;
      totalBytes += next.value.byteLength;
      if (totalBytes > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new Error("response body too large");
      }
      chunks.push(next.value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader already released by stream teardown.
    }
  }
  return JSON.parse(Buffer.concat(chunks, totalBytes).toString("utf8")) as unknown;
}

async function postBillingJson(
  context: BillingHttpContext,
  path: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  requireDataObject: boolean,
): Promise<Record<string, unknown>> {
  context.signal.throwIfAborted();
  const requestSignal = AbortSignal.any([
    context.signal,
    AbortSignal.timeout(context.requestTimeoutMs),
  ]);
  const response = await raceWithAbort(
    context.fetch(`${context.origin}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal: requestSignal,
    }),
    requestSignal,
  );
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    const status = response.status;
    throw new BillingRequestError("billing request failed", {
      status,
      retriable: status === 408 || status === 429 || status >= 500,
    });
  }
  let parsed: unknown;
  try {
    parsed = await readBoundedJson(response, MAX_RESPONSE_BYTES, requestSignal);
  } catch (error) {
    if (requestSignal.aborted) throw error;
    throw new BillingRequestError("invalid billing response", { retriable: true });
  }
  if (!isRecord(parsed)) {
    throw new BillingRequestError("invalid billing envelope", { retriable: true });
  }
  if (typeof parsed.code === "number" && parsed.code !== 0) {
    // Deterministic API-level rejection (auth/parameter/permission): retrying the same
    // request cannot succeed, so only HTTP 408/429/5xx, transport errors and malformed
    // responses below consume retry attempts.
    throw new BillingRequestError("billing api error", { retriable: false });
  }
  if (requireDataObject && (!isRecord(parsed.data) || parsed.data === null)) {
    throw new BillingRequestError("missing billing data", { retriable: true });
  }
  return parsed;
}

function buildHeaders(
  credential: WorkBuddyBalanceCredential,
  distribution: WorkBuddyDistribution,
  withAcceptLanguage: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${credential.token}`,
    "Content-Type": "application/json",
    "X-User-Id": credential.uid,
  };
  if (credential.enterpriseId) {
    headers["X-Enterprise-Id"] = credential.enterpriseId;
    headers["X-Tenant-Id"] = credential.enterpriseId;
  }
  if (credential.domain) headers["X-Domain"] = credential.domain;
  if (withAcceptLanguage) headers["Accept-Language"] = distribution === "cn" ? "zh" : "en";
  return headers;
}

function formatLocalDateTime(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function buildSlicePeriodRange(nowMs: number): {
  SlicePeriodStartTime: string;
  SlicePeriodEndTime: string;
} {
  const start = new Date(nowMs);
  start.setHours(0, 0, 0, 0);
  const end = new Date(nowMs);
  end.setHours(23, 59, 59, 0);
  return {
    SlicePeriodStartTime: formatLocalDateTime(start),
    SlicePeriodEndTime: formatLocalDateTime(end),
  };
}

function toPositiveCount(value: unknown): number {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

interface ResourceSummary {
  readonly packages: readonly { packageCode: string; cycleRemain: number }[];
  readonly subscriptionPackageCode: string;
  readonly isPaidUser: boolean;
}

function parseResourceSummary(data: Record<string, unknown>): ResourceSummary {
  // Native parseResourceSummary also maps `(Packages ?? [])`: missing/null means an empty list.
  const rawPackages = data.Packages ?? [];
  if (!Array.isArray(rawPackages)) {
    throw new BillingRequestError("invalid summary packages", { retriable: true });
  }
  return {
    packages: rawPackages.map((entry) => {
      const item = isRecord(entry) ? entry : {};
      return {
        packageCode: typeof item.PackageCode === "string" ? item.PackageCode : "",
        cycleRemain: toPositiveCount(item.CycleRemainCapacity),
      };
    }),
    subscriptionPackageCode:
      typeof data.SubscriptionPackageCode === "string" ? data.SubscriptionPackageCode : "",
    isPaidUser: Boolean(data.IsPaidUser),
  };
}

function isFreeOnlySummary(summary: ResourceSummary): boolean {
  if (
    summary.isPaidUser ||
    summary.packages.length === 0 ||
    (summary.subscriptionPackageCode && !FREE_PACKAGE_CODE_SET.has(summary.subscriptionPackageCode))
  ) {
    return false;
  }
  return summary.packages.every((item) => FREE_PACKAGE_CODE_SET.has(item.packageCode));
}

async function fetchAllPackagePages(
  fetchPage: (page: number) => Promise<{ accounts: unknown[]; totalCount: number }>,
): Promise<unknown[]> {
  // Mirrors native fetchAllPages: stop after 10 pages or a short page. The projected
  // balance only reads summary capacity, so paid/free truncation cannot change the amount.
  const accumulated: unknown[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = await fetchPage(page);
    accumulated.push(...result.accounts);
    if (result.accounts.length < PAGE_SIZE || accumulated.length >= result.totalCount) {
      break;
    }
  }
  return accumulated;
}

export type WorkBuddyBalanceUsageResult =
  { readonly kind: "balance"; readonly amount: number } | { readonly kind: "unlimited" };

/**
 * Reads the native read-only billing endpoints. Mirrors Desktop `getPersonalUsage`
 * (3-source completeness + `sumSummaryCapacity.left`) and `getEnterpriseUsage`
 * (`/v2` enterprise meter, `limitNum === -1` unlimited). Throws on any incomplete
 * read; callers keep stale cached balances rather than reporting partial sums.
 */
export async function fetchWorkBuddyBalanceUsage(input: {
  context: BillingHttpContext;
  credential: WorkBuddyBalanceCredential;
  distribution: WorkBuddyDistribution;
  force: boolean;
}): Promise<WorkBuddyBalanceUsageResult> {
  const { context, credential, distribution, force } = input;

  if (credential.enterpriseId) {
    // Native getEnterpriseUsage posts once without retry; HTTP 401 still reaches the
    // caller's single credential re-read, and non-zero business codes fail fast.
    const raw = await postBillingJson(
      context,
      "/v2/billing/meter/get-enterprise-user-usage",
      buildHeaders(credential, distribution, false),
      {},
      false,
    );
    const bodyData = isRecord(raw.data) ? raw.data : undefined;
    const inner =
      (bodyData && isRecord(bodyData.data) ? bodyData.data : undefined) ?? bodyData ?? raw;
    const limitNum = isRecord(inner) ? inner.limitNum : undefined;
    if (
      typeof limitNum !== "number" ||
      !Number.isFinite(limitNum) ||
      (limitNum < 0 && limitNum !== -1)
    ) {
      throw new BillingRequestError("invalid enterprise usage", { retriable: false });
    }
    if (limitNum === -1) return { kind: "unlimited" };
    const creditValue = isRecord(inner) ? inner.credit : undefined;
    const credit =
      typeof creditValue === "number" && Number.isFinite(creditValue) ? creditValue : 0;
    const remaining = Math.max(0, limitNum - credit);
    const amount = Math.round(remaining * 100) / 100;
    if (!Number.isFinite(amount) || amount < 0) {
      throw new BillingRequestError("invalid enterprise balance", { retriable: false });
    }
    return { kind: "balance", amount: amount === 0 ? 0 : amount };
  }

  const headers = buildHeaders(credential, distribution, true);
  const skipPaidForFreeUser = distribution === "cn" && !force;

  const fetchSummary = () =>
    withRetry(context, async () => {
      const raw = await postBillingJson(
        context,
        "/billing/meter/get-user-resource-summary",
        headers,
        {},
        true,
      );
      return parseResourceSummary(raw.data as Record<string, unknown>);
    });

  const fetchPaid = () =>
    withRetry(context, () =>
      fetchAllPackagePages(async (page) => {
        const raw = await postBillingJson(
          context,
          "/billing/meter/get-user-resource-paid-packages",
          headers,
          {
            PageNumber: page,
            PageSize: PAGE_SIZE,
            PackageCodes: [...PAID_PACKAGE_CODES],
            Status: [0, 3],
            NeedRenewInfo: true,
          },
          true,
        );
        const data = raw.data as Record<string, unknown>;
        return {
          accounts: Array.isArray(data.Accounts) ? data.Accounts : [],
          totalCount: Number(data.TotalCount) || 0,
        };
      }),
    );

  const fetchFree = () =>
    withRetry(context, () =>
      fetchAllPackagePages(async (page) => {
        const raw = await postBillingJson(
          context,
          "/billing/meter/get-user-resource-free-packages",
          headers,
          {
            PageNumber: page,
            PageSize: PAGE_SIZE,
            PackageCodes: [...FREE_PACKAGE_CODES],
            Status: [0, 3],
            ...buildSlicePeriodRange(context.now()),
          },
          true,
        );
        const data = raw.data as Record<string, unknown>;
        return {
          accounts: Array.isArray(data.Accounts) ? data.Accounts : [],
          totalCount: Number(data.TotalCount) || 0,
        };
      }),
    );

  const summaryPromise = fetchSummary();
  const paidPromise = skipPaidForFreeUser
    ? summaryPromise.then(
        (summary) => (isFreeOnlySummary(summary) ? [] : fetchPaid()),
        () => fetchPaid(),
      )
    : fetchPaid();
  const freePromise = fetchFree();

  // Paid/free package contents are intentionally not summed into `left` (native
  // `sumSummaryCapacity(summary).left` only reads summary packages). They are still
  // fetched, paginated and checked for failures to mirror native `fetchUserResources`:
  // Desktop refuses to report credits unless all three sources succeed, so skipping
  // them here would publish a balance where Desktop reports an incomplete read.
  const [summaryResult, paidResult, freeResult] = await Promise.allSettled([
    summaryPromise,
    paidPromise,
    freePromise,
  ]);

  if (
    summaryResult.status === "rejected" ||
    paidResult.status === "rejected" ||
    freeResult.status === "rejected"
  ) {
    // Prefer a 401 from any source so the caller performs its single credential re-read.
    for (const result of [summaryResult, paidResult, freeResult]) {
      if (result.status === "rejected" && isBillingStatus(result.reason, 401)) {
        throw result.reason;
      }
    }
    for (const result of [summaryResult, paidResult, freeResult]) {
      if (result.status === "rejected") throw result.reason;
    }
    throw new BillingRequestError("incomplete personal usage", { retriable: false });
  }

  const summary = summaryResult.value;
  let left = 0;
  for (const item of summary.packages) {
    if (Number.isFinite(item.cycleRemain) && item.cycleRemain > 0) left += item.cycleRemain;
  }
  const amount = Math.round(left * 100) / 100;
  if (!Number.isFinite(amount) || amount < 0) {
    throw new BillingRequestError("invalid personal balance", { retriable: false });
  }
  return { kind: "balance", amount: amount === 0 ? 0 : amount };
}
