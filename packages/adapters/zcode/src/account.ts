import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  harnessAccountSnapshotSchema,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";
import { builtinProviderConfigSchema } from "./builtin-provider-config.js";
import { ZcodeError } from "./errors.js";
import type { ZcodeInstallation } from "./installation.js";
import type { ZcodeVerifier } from "./verification/index.js";
import { readCredentials, ZcodeCredentialError } from "./credentials.js";
import type { ReadSystemKeyOptions } from "./credential-keyring.js";
import {
  readLoginChannel,
  readOAuthUserId,
  type CredentialReader,
  type LoginChannel,
} from "./oauth-account.js";
import { PersonalCodingPlanAccount } from "./personal-coding-plan.js";

// Account configuration and request auth are read-only projections of ZCode Desktop state.
const SIGN_IN = "Sign in to ZCode Desktop with a Start Plan account, then try again";

// Start Plan entitlement, as ZCode Desktop decides it: the account's balance names the active plans
// and, per balance, the Models the plan allows. An account without such a plan must not be offered
// Start Plan Models: the CLI falls back to the first selectable Model when a Session has none, so
// an unentitled Start Plan Model would be used and rejected by the server.

/** ZCode's own endpoint override; Desktop gives `ZCODE_BASE_URL` the highest precedence. */
export function resolveEndpointOrigin(environment: NodeJS.ProcessEnv): string {
  return environment.ZCODE_BASE_URL?.trim() || "https://zcode.z.ai";
}

/** The device id Desktop sends as `X-Device-Mid`; the balance endpoint answers 400 without it. */
async function readDeviceMid(installation: ZcodeInstallation): Promise<string> {
  try {
    const file = path.join(installation.dataRoot, "telemetry-state.json");
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return typeof parsed?.deviceMid === "string" ? parsed.deviceMid.trim() : "";
  } catch {
    return "";
  }
}

const balanceResponseSchema = z.object({
  success: z.boolean().nullish(),
  code: z.number().nullish(),
  data: z
    .object({
      server_time: z.number().nullish(),
      plans: z
        .array(
          z.object({
            plan_id: z.string().nullish(),
            user_plan_id: z.string().nullish(),
            name: z.string().nullish(),
            status: z.string().nullish(),
            ends_at: z.union([z.number(), z.string()]).nullish(),
          }),
        )
        .nullish(),
      balances: z
        .array(
          z.object({
            user_plan_id: z.string().nullish(),
            plan_id: z.string().nullish(),
            plan_name: z.string().nullish(),
            entitlement_id: z.string().nullish(),
            meter: z.string().nullish(),
            unit_type: z.string().nullish(),
            capabilities: z.array(z.string()).nullish(),
            show_name: z.string().nullish(),
            total_units: z.number().nullish(),
            used_units: z.number().nullish(),
            remaining_units: z.number().nullish(),
            available_units: z.number().nullish(),
            expires_at: z.union([z.number(), z.string()]).nullish(),
            period_end: z.union([z.number(), z.string()]).nullish(),
          }),
        )
        .nullish(),
    })
    .nullish(),
});
type BalanceData = z.infer<typeof balanceResponseSchema>["data"];

type BalancePlan = NonNullable<BalanceData>["plans"] extends (infer Plan)[] | null | undefined
  ? NonNullable<Plan>
  : never;
type BalanceRow = NonNullable<BalanceData>["balances"] extends (infer Row)[] | null | undefined
  ? NonNullable<Row>
  : never;

/** Active, unexpired Start Plans in a balance payload. Empty means not entitled. */
function validStartPlans(data?: BalanceData): BalancePlan[] {
  if (!data?.plans) return [];
  const nowSec = data.server_time ?? Date.now() / 1000;
  return data.plans.filter((plan) => {
    if (plan.status?.trim().toLowerCase() !== "active") return false;
    const id = plan.plan_id?.trim().toLowerCase();
    const name = plan.name?.trim().toLowerCase();
    const isStart =
      (!id && !name) ||
      id?.includes("start-plan") ||
      id?.includes("start plan") ||
      name?.includes("start-plan") ||
      name?.includes("start plan");
    if (!isStart) return false;
    const ends = Number(plan.ends_at);
    return !(Number.isFinite(ends) && ends > 0 && ends <= nowSec);
  });
}

function balanceBelongsToPlan(balance: BalanceRow, plan: BalancePlan): boolean {
  if (balance.user_plan_id && plan.user_plan_id) return plan.user_plan_id === balance.user_plan_id;
  if (balance.plan_id) return plan.plan_id === balance.plan_id;
  return !balance.user_plan_id;
}

const nonNegativeAmount = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/**
 * Project the Start Plan balance into a read-only account snapshot. Each balance is a
 * per-entitlement token grant; the tightest grant leads and the rest follow as extra
 * windows. Grants are one-time, so their deadline is not reported as a reset time.
 */
export function projectStartPlanBalance(
  data: BalanceData,
  label: string,
): HarnessAccountSnapshot | null {
  const accountLabel = label.trim().slice(0, 128);
  if (!accountLabel || !data?.balances) return null;
  const plans = validStartPlans(data);
  if (!plans.length) return null;
  interface StartPlanWindow {
    planName: string;
    scopeId: string;
    scopeLabel: string;
    used: number;
    limit: number;
    unit: string;
    usagePercent: number;
  }
  const windows: StartPlanWindow[] = [];
  for (const balance of data.balances) {
    const plan = plans.find((candidate) => balanceBelongsToPlan(balance, candidate));
    if (!plan) continue;
    const limit = nonNegativeAmount(balance.total_units);
    if (limit === null || limit <= 0) continue;
    const remaining =
      nonNegativeAmount(balance.remaining_units) ?? nonNegativeAmount(balance.available_units);
    const used =
      nonNegativeAmount(balance.used_units) ??
      (remaining !== null ? Math.max(0, limit - remaining) : null);
    if (used === null) continue;
    const capabilityModel = (balance.capabilities ?? [])
      .map((capability) => capability.trim())
      .find((capability) => capability.toLowerCase().startsWith("model:"))
      ?.slice(6)
      .trim();
    const scopeLabel = balance.show_name?.trim() || capabilityModel || "Grant";
    const unitText = balance.unit_type?.trim().toLowerCase() ?? "";
    windows.push({
      planName: plan.name?.trim() || balance.plan_name?.trim() || "Start Plan",
      scopeId: (
        balance.entitlement_id?.trim() ||
        `${plan.plan_id?.trim() || plan.name?.trim() || "start-plan"}:${balance.meter?.trim() || scopeLabel}`
      ).slice(0, 256),
      scopeLabel: scopeLabel.slice(0, 256),
      used,
      limit,
      unit: /^[a-z][a-z_ -]{0,31}$/u.test(unitText) ? unitText : "tokens",
      usagePercent: Math.min(100, Math.max(0, (used / limit) * 100)),
    });
  }
  if (!windows.length) return null;
  const primaryIndex = windows.reduce(
    (tightest, window, index) =>
      window.usagePercent > (windows[tightest]?.usagePercent ?? -1) ? index : tightest,
    0,
  );
  const primary = windows[primaryIndex];
  if (!primary) return null;
  const others = windows.filter((_, index) => index !== primaryIndex);
  const parsed = harnessAccountSnapshotSchema.safeParse({
    label: accountLabel,
    plan: primary.planName.slice(0, 128),
    credits: {
      label: `${primary.planName} · ${primary.scopeLabel}`.slice(0, 256),
      used: primary.used,
      limit: primary.limit,
      unit: primary.unit,
      scope: { id: primary.scopeId, label: primary.scopeLabel },
      usedPercent: primary.usagePercent,
      periodType: "unknown",
      ...(others.length
        ? {
            productUsage: others.map((window) => ({
              product: `${window.planName} · ${window.scopeLabel}`.slice(0, 256),
              periodType: "unknown" as const,
              scope: { id: window.scopeId, label: window.scopeLabel },
              used: window.used,
              limit: window.limit,
              unit: window.unit,
              usagePercent: window.usagePercent,
            })),
          }
        : {}),
    },
  });
  return parsed.success ? parsed.data : null;
}

/**
 * The Models of the account's active, unexpired Start Plans, named as the installed App's
 * `builtinModelIds` spell them. Empty means the account is not entitled.
 */
function resolveStartPlanModels(data?: BalanceData, builtinModelIds?: string[]): string[] {
  if (!data?.plans || !data.balances) return [];
  const validPlans = validStartPlans(data);
  if (!validPlans.length) return [];

  const seen = new Set<string>();
  const models: string[] = [];
  for (const balance of data.balances) {
    const belongs = validPlans.some((plan) => balanceBelongsToPlan(balance, plan));
    if (!belongs) continue;
    const caps = (balance.capabilities ?? [])
      .map((c) => c.trim())
      .filter((c) => c.toLowerCase().startsWith("model:"))
      .map((c) => c.slice(6).trim())
      .filter(Boolean);
    const candidates = caps.length > 0 ? caps : [balance.show_name?.trim() ?? ""];
    for (const raw of candidates) {
      if (!raw) continue;
      const normalized =
        builtinModelIds?.find((id) => id.toLowerCase() === raw.toLowerCase()) ?? raw;
      const key = normalized.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        models.push(normalized);
      }
    }
  }
  return models;
}

// ZCode 3.18.2 maps the CN login to BigModel Start, even without a BigModel link.
const startFamily = (channel: LoginChannel) => (channel === "zai_cn" ? "bigmodel" : channel);

async function readStartJwt(credential: CredentialReader, channel: LoginChannel) {
  if (
    channel === "zai_cn" &&
    !(
      (await readOAuthUserId(credential, channel)) &&
      (await credential("oauth:zai_cn:access_token"))
    )
  )
    return "";
  return credential("zcodejwttoken");
}

async function queryStartPlanBalance(
  origin: string,
  appVersion: string,
  jwt: string,
  deviceMid: string,
  options: { fetch?: typeof fetch; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<BalanceData | undefined> {
  try {
    const url = new URL(`${origin}/api/v1/zcode-plan/billing/balance`);
    url.searchParams.set("app_version", appVersion);
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 15_000);
    const response = await (options.fetch ?? fetch)(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${jwt}`,
        "X-Device-Mid": deviceMid,
      },
      redirect: "error",
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
    if (!response.ok) return undefined;
    const parsed = balanceResponseSchema.safeParse(await response.json());
    if (!parsed.success) return undefined;
    const payload = parsed.data;
    if (
      payload.success === false ||
      (payload.code != null && payload.code !== 0 && payload.code !== 200)
    ) {
      return undefined;
    }
    return payload.data;
  } catch {
    return undefined;
  }
}

/**
 * Read-only Start Plan usage for the account quota surfaces. Uses the same balance
 * request as entitlement resolution, with a shorter bound so a slow gateway cannot
 * hold the account query open. Returns null without a JWT, device id, or valid grant.
 */
export async function fetchStartPlanAccountSnapshot(
  installation: ZcodeInstallation,
  environment: NodeJS.ProcessEnv,
  credential: CredentialReader,
  channel: LoginChannel,
  label: string,
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<HarnessAccountSnapshot | null> {
  try {
    const jwt = await readStartJwt(credential, channel);
    const deviceMid = await readDeviceMid(installation);
    if (!jwt || !deviceMid) return null;
    const data = await queryStartPlanBalance(
      resolveEndpointOrigin(environment),
      installation.version,
      jwt,
      deviceMid,
      { timeoutMs: 10_000, ...options },
    );
    return data ? projectStartPlanBalance(data, label) : null;
  } catch {
    return null;
  }
}

/** `provider/updateAccountConfig`: Start and Personal Coding Plan overlays; no credentials. */
export async function accountConfig(
  installation: ZcodeInstallation,
  environment: NodeJS.ProcessEnv,
  readSystemKeyOptions?: ReadSystemKeyOptions,
): Promise<{
  params: {
    revision: string;
    basedOnZCodeBuiltinRevision: string;
    providers: Record<string, unknown>;
    states: Record<string, unknown>;
  };
  startPlan: boolean;
  /** Whether ZCode Desktop has an active Zhipu account sign-in, entitled or not. */
  signedIn: boolean;
  /**
   * Whether the Start Plan entitlement is known. False when signed in but the balance request
   * failed, so an empty Start Plan means "could not check", not "no plan".
   */
  startPlanChecked: boolean;
  credentialIssue?: string;
  credentialAccessRequired: boolean;
  codingPlan: PersonalCodingPlanAccount;
}> {
  const file = installation.builtinProviderConfig;
  const builtin = builtinProviderConfigSchema.parse(JSON.parse(await readFile(file, "utf8")));
  // The CLI keeps its previous registry unless this matches its own Built-in layer revision.
  const basedOnZCodeBuiltinRevision = `zcode-builtin:${builtin.revision}:${createHash("sha256")
    .update(path.resolve(file))
    .digest("hex")}`;
  let channel: LoginChannel | undefined;
  let credentialIssue: string | undefined;
  let credentialAccessRequired = false;
  let balanceData: BalanceData | undefined;
  let credential: CredentialReader | undefined;
  try {
    credential = await readCredentials(installation, environment, undefined, readSystemKeyOptions);
    channel = await readLoginChannel(credential);
    if (channel) {
      const jwt = await readStartJwt(credential, channel);
      const deviceMid = await readDeviceMid(installation);
      if (jwt && deviceMid) {
        const origin = resolveEndpointOrigin(environment);
        balanceData = await queryStartPlanBalance(origin, installation.version, jwt, deviceMid);
      }
    }
  } catch (error) {
    if (!(error instanceof ZcodeCredentialError)) throw error;
    // Leave the independent Provider catalog usable even without account credentials.
    credentialAccessRequired = error.code === "credentialAccessRequired";
    credentialIssue = channel
      ? error.message
      : `${error.message} Personal Coding Plan subscription status is unknown.`;
  }
  let startPlan = false;
  const codingPlan = new PersonalCodingPlanAccount(installation, environment);
  const providers: Record<string, unknown> = {};
  const states: Record<string, unknown> = {};
  for (const rule of builtin.config.providerConfigRules.providerRules) {
    const access = rule.config.access;
    if (!channel || access?.accountType !== startFamily(channel)) continue;
    if (access.mode === "individual-coding-plan") {
      const state = await codingPlan.inspect(rule.providerId, access.accountType, credential);
      providers[rule.providerId] = {
        access: { type: "zhipu-account", entitled: state.entitled },
      };
      states[rule.providerId] = state;
      continue;
    }
    if (access.mode !== "start-plan") continue;
    const allowedModels = resolveStartPlanModels(balanceData, rule.config.builtinModelIds);
    if (allowedModels.length > 0) {
      startPlan = true;
      providers[rule.providerId] = {
        builtinModelIds: allowedModels,
        access: { type: "zhipu-account", entitled: true },
      };
      states[rule.providerId] = { availability: "available", entitled: true, current: true };
    } else {
      providers[rule.providerId] = {
        access: { type: "zhipu-account", entitled: false },
      };
      states[rule.providerId] = {
        availability: "unavailable",
        entitled: false,
        unavailableReason: "not-entitled",
        current: true,
      };
    }
  }
  const overlayDigest = createHash("sha256")
    .update(JSON.stringify([providers, states]))
    .digest("hex")
    .slice(0, 16);
  return {
    params: {
      revision: `codexhost:${channel ?? (credentialIssue ? "credentials-unavailable" : "signed-out")}:${builtin.revision}:${overlayDigest}`,
      basedOnZCodeBuiltinRevision,
      providers,
      states,
    },
    startPlan,
    signedIn: Boolean(channel),
    startPlanChecked: !credentialIssue && (!channel || balanceData !== undefined),
    ...(credentialIssue ? { credentialIssue } : {}),
    credentialAccessRequired,
    codingPlan,
  };
}

/** Answers `interaction/requestProviderRuntimeHeaders`; failures are reported, never thrown. */
export async function providerRuntimeHeaders(
  request: Record<string, unknown>,
  signal: AbortSignal,
  installation: ZcodeInstallation,
  environment: NodeJS.ProcessEnv,
  verifier: () => ZcodeVerifier,
  codingPlan: PersonalCodingPlanAccount,
) {
  const access = z
    .object({ mode: z.string(), accountType: z.string().optional() })
    .safeParse(request.accountAccess).data;
  const mode = access?.mode;
  try {
    signal.throwIfAborted();
    if (mode === "individual-coding-plan")
      return { headersApplied: true, requestAuth: await codingPlan.requestAuth(request, signal) };
    if (mode !== "start-plan")
      return {
        headersApplied: false,
        errorMessage:
          "codexhost supports ZCode Start Plan and Personal Coding Plan; Team Coding Plan is not supported",
      };
    const credential = await readCredentials(installation, environment);
    const channel = await readLoginChannel(credential);
    if (
      !channel ||
      (access?.accountType !== undefined && access.accountType !== startFamily(channel))
    )
      return { headersApplied: false, errorMessage: SIGN_IN };
    const apiKey = await readStartJwt(credential, channel);
    if (!apiKey) return { headersApplied: false, errorMessage: SIGN_IN };
    const headers = await verifier().verify(signal);
    return { headersApplied: true, requestAuth: { apiKey, headers } };
  } catch (error) {
    if (signal.aborted) return { headersApplied: false };
    return {
      headersApplied: false,
      errorMessage:
        error instanceof ZcodeError ? error.message : "ZCode account authentication failed",
    };
  }
}
