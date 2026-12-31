import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import {
  harnessAccountSnapshotSchema,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";

/**
 * Pi authenticates each provider separately. DeepSeek publishes a prepaid
 * balance. A custom Provider with an API key is asked for a sub2api wallet
 * balance at that Provider's own origin; the key is not sent anywhere else.
 */
const DEEPSEEK_BALANCE_ENDPOINT = "https://api.deepseek.com/user/balance";
const SUB2API_USAGE_PATH = "/v1/usage";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PI_ACCOUNTS = 8;

function agentDirectory(environment: NodeJS.ProcessEnv): string {
  const configured = environment.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  return path.join(environment.HOME ?? environment.USERPROFILE ?? homedir(), ".pi", "agent");
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

async function deepSeekApiKey(environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  const auth = record(
    JSON.parse(await readFile(path.join(agentDirectory(environment), "auth.json"), "utf8")),
  );
  const deepseek = record(auth.deepseek);
  if (deepseek.type !== "api_key") return undefined;
  return typeof deepseek.key === "string" && deepseek.key.trim() ? deepseek.key : undefined;
}

/** sub2api `GET /v1/usage` wallet or key quota. Unlimited subscriptions are omitted. */
export function projectSub2ApiUsage(
  payload: unknown,
  providerId: string,
): HarnessAccountSnapshot | null {
  const data = record(payload);
  if (data.isValid === false) return null;
  if (data.mode !== "unrestricted" && data.mode !== "quota_limited") return null;
  const currency = typeof data.unit === "string" ? data.unit.trim() : "";
  if (!/^[A-Z]{3}$/u.test(currency)) return null;
  const wallet = finiteAmount(data.balance);
  const remaining = finiteAmount(data.remaining);
  const quotaRemaining = finiteAmount(record(data.quota).remaining);
  const amount = wallet ?? remaining ?? quotaRemaining;
  if (amount === null) return null;
  const planName = typeof data.planName === "string" ? data.planName.trim() : "";
  const label = providerId.trim();
  if (!label || label.length > 128) return null;
  const parsed = harnessAccountSnapshotSchema.safeParse({
    label,
    ...(planName ? { plan: planName.slice(0, 128) } : {}),
    balance: { amount, currency, label: planName || label },
  });
  return parsed.success ? parsed.data : null;
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function finiteAmount(value: unknown): number | null {
  const amount =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

/** DeepSeek reports one entry per currency. Only the first is projected. */
export function projectDeepSeekBalance(payload: unknown): HarnessAccountSnapshot | null {
  const data = record(payload);
  if (!Array.isArray(data.balance_infos)) return null;
  const first = record(data.balance_infos[0]);
  const amount = finiteAmount(first.total_balance);
  const currency = typeof first.currency === "string" ? first.currency.trim() : "";
  if (amount === null || !currency) return null;
  const parsed = harnessAccountSnapshotSchema.safeParse({
    label: "DeepSeek",
    balance: { amount, currency, label: "DeepSeek API" },
  });
  return parsed.success ? parsed.data : null;
}

interface Sub2ApiProviderKey {
  readonly id: string;
  readonly apiKey: string;
  readonly baseUrl: string;
}

/** Zhipu origins expose a Coding Plan usage endpoint instead of sub2api wallets. */
const BIGMODEL_QUOTA_PATH = "/api/monitor/usage/quota/limit";
const BIGMODEL_HOSTS = new Set(["open.bigmodel.cn", "api.z.ai"]);

function endpointAt(baseUrl: string, pathname: string): string | null {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname) return null;
  url.username = "";
  url.password = "";
  url.pathname = pathname;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function usageEndpoint(baseUrl: string): string | null {
  return endpointAt(baseUrl, SUB2API_USAGE_PATH);
}

function isBigModelProviderHost(baseUrl: string): boolean {
  const url = new URL(baseUrl);
  return BIGMODEL_HOSTS.has(url.hostname.toLowerCase().replace(/\.+$/u, ""));
}

async function configuredSub2ApiProviders(
  environment: NodeJS.ProcessEnv,
): Promise<Sub2ApiProviderKey[]> {
  try {
    const models = record(
      JSON.parse(await readFile(path.join(agentDirectory(environment), "models.json"), "utf8")),
    );
    const providers = record(models.providers);
    const found: Sub2ApiProviderKey[] = [];
    for (const [id, definition] of Object.entries(providers)) {
      const provider = record(definition);
      const apiKey = typeof provider.apiKey === "string" ? provider.apiKey.trim() : "";
      const baseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl.trim() : "";
      if (!id.trim() || id.length > 128 || !apiKey || !endpointAt(baseUrl, "/")) continue;
      found.push({ id, apiKey, baseUrl });
    }
    return found.sort((left, right) => left.id.localeCompare(right.id));
  } catch {
    return [];
  }
}

/**
 * Project `GET /api/monitor/usage/quota/limit` (`data.limits[]`) for one Zhipu
 * Provider. `percentage` is the used share of each window; windows are
 * assembled in the fixed order 5-hour → 7-day → monthly tool calls regardless
 * of the API's array order, so the 5-hour window always leads. Raw usage
 * totals exist only for the tool-call limit.
 */
export function projectBigModelQuota(
  payload: unknown,
  providerId: string,
): HarnessAccountSnapshot | null {
  const envelope = record(payload);
  if (envelope.success === false) return null;
  const data = record(envelope.data);
  if (!Array.isArray(data.limits)) return null;
  const label = providerId.trim();
  if (!label || label.length > 128) return null;
  const plan = trimmedString(data.planName) ?? trimmedString(data.level);
  const resetsAtOf = (entry: Record<string, unknown>): string | undefined => {
    const timestamp = finiteAmount(entry.nextResetTime);
    if (timestamp === null || timestamp <= 0) return undefined;
    // Outside Date's time-value range getTime() is NaN, so this never throws.
    const date = new Date(timestamp);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  };
  interface BigModelWindow {
    product: string;
    periodType: "five_hour" | "seven_day" | "monthly";
    usagePercent: number;
    scope?: { id: string; label: string; localizations: Record<string, { label: string }> };
    used?: number;
    limit?: number;
    unit?: string;
    resetsAt?: string;
  }
  let fiveHour: BigModelWindow | undefined;
  let sevenDay: BigModelWindow | undefined;
  let toolCalls: BigModelWindow | undefined;
  for (const entry of data.limits) {
    const limit = record(entry);
    const percentage = finiteAmount(limit.percentage);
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
      const used = finiteAmount(limit.currentValue);
      const limitTotal = finiteAmount(limit.usage);
      toolCalls ??= {
        product: "Monthly tool calls",
        periodType: "monthly",
        scope: {
          id: "tool_calls",
          label: "Tool calls",
          localizations: { en: { label: "Tool calls" }, "zh-CN": { label: "工具调用" } },
        },
        usagePercent: percentage,
        ...(used !== null ? { used } : {}),
        ...(limitTotal !== null ? { limit: limitTotal } : {}),
        unit: "calls",
        ...(resetsAt ? { resetsAt } : {}),
      };
    }
  }
  const [primary, ...others] = [fiveHour, sevenDay, toolCalls].filter(
    (window): window is BigModelWindow => window !== undefined,
  );
  if (!primary) return null;
  const credits = {
    usedPercent: primary.usagePercent,
    periodType: primary.periodType,
    ...(primary.scope ? { scope: primary.scope } : {}),
    ...("used" in primary && primary.used !== undefined ? { used: primary.used } : {}),
    ...("limit" in primary && primary.limit !== undefined ? { limit: primary.limit } : {}),
    ...("unit" in primary && primary.unit ? { unit: primary.unit } : {}),
    ...(primary.resetsAt ? { resetsAt: primary.resetsAt } : {}),
    ...(others.length
      ? {
          productUsage: others.map((window) => ({
            product: window.product,
            periodType: window.periodType,
            ...(window.scope ? { scope: window.scope } : {}),
            ...(window.used !== undefined ? { used: window.used } : {}),
            ...(window.limit !== undefined ? { limit: window.limit } : {}),
            ...(window.unit ? { unit: window.unit } : {}),
            usagePercent: window.usagePercent,
            ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
          })),
        }
      : {}),
  };
  const parsed = harnessAccountSnapshotSchema.safeParse({
    label,
    ...(plan ? { plan: plan.slice(0, 128) } : {}),
    credits,
  });
  return parsed.success ? parsed.data : null;
}

async function fetchBigModelQuota(
  provider: Sub2ApiProviderKey,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<HarnessAccountSnapshot | null> {
  const endpoint = endpointAt(provider.baseUrl, BIGMODEL_QUOTA_PATH);
  if (!endpoint) return null;
  const response = await fetchImpl(endpoint, {
    headers: { Authorization: provider.apiKey, Accept: "application/json" },
    redirect: "error",
    signal,
  });
  if (!response.ok) return null;
  return projectBigModelQuota(await response.json(), provider.id);
}

async function fetchSub2ApiBalance(
  provider: Sub2ApiProviderKey,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<HarnessAccountSnapshot | null> {
  const endpoint = usageEndpoint(provider.baseUrl);
  if (!endpoint) return null;
  const response = await fetchImpl(endpoint, {
    headers: { Authorization: `Bearer ${provider.apiKey}`, Accept: "application/json" },
    redirect: "error",
    signal,
  });
  if (!response.ok) return null;
  return projectSub2ApiUsage(await response.json(), provider.id);
}

/** Every configured prepaid balance Pi can read. Failures omit that source only. */
export async function fetchPiAccounts(
  input: {
    environment?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    fetch?: typeof fetch;
    readApiKey?: () => Promise<string | undefined>;
    readProviders?: () => Promise<readonly Sub2ApiProviderKey[]>;
    billingSourceId?: string | undefined;
  } = {},
): Promise<HarnessAccountSnapshot[]> {
  try {
    const environment = input.environment ?? process.env;
    const fetchImpl = input.fetch ?? fetch;
    const signal = input.signal
      ? AbortSignal.any([input.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
      : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const target = input.billingSourceId;
    const nativeId = "native:deepseek";
    const loadProviders = input.readProviders ?? (() => configuredSub2ApiProviders(environment));
    const [providers, deepseek] = await Promise.all([
      target === nativeId ? [] : loadProviders(),
      target === undefined || target === nativeId
        ? fetchPiAccountBalance({
            ...input,
            environment,
            fetch: fetchImpl,
            signal,
            verifyCurrent: target === nativeId,
          })
        : null,
    ]);
    const wallets = await Promise.all(
      providers
        .filter((provider) => target === undefined || target === `provider:${provider.id}`)
        .filter((provider) => provider.apiKey.trim() && endpointAt(provider.baseUrl, "/"))
        .map(async (provider): Promise<HarnessAccountSnapshot | null> => {
          const result = await (
            isBigModelProviderHost(provider.baseUrl)
              ? fetchBigModelQuota(provider, fetchImpl, signal)
              : fetchSub2ApiBalance(provider, fetchImpl, signal)
          ).catch(() => null);
          if (!result) return null;
          if (target) {
            // The Provider can be removed or signed into a different account during HTTP.
            const current = (await loadProviders()).find((entry) => entry.id === provider.id);
            if (current?.baseUrl !== provider.baseUrl || current.apiKey !== provider.apiKey)
              return null;
          }
          return { ...result, billingSourceId: `provider:${provider.id}` };
        }),
    );
    if (deepseek) wallets.push({ ...deepseek, billingSourceId: nativeId });
    return wallets
      .filter((account): account is HarnessAccountSnapshot => account !== null)
      .slice(0, MAX_PI_ACCOUNTS);
  } catch {
    return [];
  }
}

async function fetchPiAccountBalance(input: {
  environment: NodeJS.ProcessEnv;
  signal: AbortSignal;
  fetch: typeof fetch;
  readApiKey?: () => Promise<string | undefined>;
  verifyCurrent: boolean;
}): Promise<HarnessAccountSnapshot | null> {
  try {
    const readKey = input.readApiKey ?? (() => deepSeekApiKey(input.environment));
    const key = await readKey();
    if (!key) return null;
    const response = await input.fetch(DEEPSEEK_BALANCE_ENDPOINT, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: input.signal,
    });
    if (!response.ok) return null;
    const snapshot = projectDeepSeekBalance(await response.json());
    if (input.verifyCurrent && key !== (await readKey())) return null;
    return snapshot;
  } catch {
    return null;
  }
}
