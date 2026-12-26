import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { plaintextCredential, readCredentials, ZcodeCredentialError } from "./credentials.js";
import {
  harnessAccountSnapshotSchema,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";
import { readLoginChannel, readOAuthUserId, type CredentialReader } from "./oauth-account.js";
import { ZcodeError } from "./errors.js";
import type { ZcodeInstallation } from "./installation.js";
import { ProjectToken, readProjectCredential, type ProjectCredential } from "./project-token.js";

/** Total budget for one quota lookup, including any project-token exchange. */
export const PERSONAL_CODING_PLAN_QUOTA_TIMEOUT_MS = 10_000;

const familySchema = z.enum(["zai", "bigmodel"]);
type Family = z.infer<typeof familySchema>;
const recordSchema = z.record(z.string(), z.unknown());
const CONNECT =
  "Connect Personal Coding Plan in ZCode Desktop, then re-detect ZCode and reopen the Thread";

type AccountContext = {
  identity: string;
  account: string;
  current: boolean;
} & ({ project: ProjectCredential; apiKey?: never } | { project?: never; apiKey: string });

const linkedBigModelSchema = z.object({
  userId: z.string(),
  customerId: z.string().trim().min(1),
  accessToken: z.string().trim().min(1),
});
function parseBigModelLink(raw: string) {
  try {
    return linkedBigModelSchema.safeParse(JSON.parse(raw)).data;
  } catch {
    // An invalid link does not invalidate the primary ZCode login.
    return undefined;
  }
}
interface AccountState {
  availability: "available" | "unavailable" | "unknown";
  entitled: boolean;
  current: boolean;
  connectionKey?: string;
  unavailableReason?: "not-connected" | "credential-failed" | "not-entitled";
}
type Entitlement = "available" | "unavailable" | "unknown" | "credential-failed";

/** Same business origins and explicit environment overrides as ZCode Desktop, not ZCODE_BASE_URL. */
export function personalCodingPlanOrigin(family: Family, environment: NodeJS.ProcessEnv): string {
  const test = environment.ZCODE_ENV?.trim().toLowerCase() === "test";
  const prefix = family === "zai" ? "ZAI" : "BIGMODEL";
  const suffix = family === "zai" ? "BUSINESS_BASE_URL" : "API_BASE_URL";
  const origin =
    environment[`${prefix}_${suffix}`]?.trim() ||
    environment[`${prefix}_${test ? "TEST" : "PRODUCTION"}_${suffix}`]?.trim() ||
    (family === "zai"
      ? test
        ? "https://api.chatglm.site"
        : "https://api.z.ai"
      : test
        ? "https://dev.bigmodel.cn"
        : "https://bigmodel.cn");
  const url = new URL(origin);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("Invalid ZCode business origin");
  return url.origin;
}

/** Desktop settings have a different home override from the credentials/data directory. */
async function readSelection(environment: NodeJS.ProcessEnv, family: Family) {
  const home =
    environment.ZCODE_DESKTOP_HOME_DIR?.trim() ||
    environment.HOME?.trim() ||
    environment.USERPROFILE?.trim() ||
    homedir();
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path.join(home, ".zcode", "v2", "setting.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new ZcodeError("configurationRequired", CONNECT);
  }
  const settings = recordSchema.parse(raw);
  if (settings.providerFamilyDomain !== family) return false;
  if (Object.hasOwn(settings, "providerFamilyConnectionSelections")) {
    const selections = recordSchema.parse(settings.providerFamilyConnectionSelections);
    return z.object({ kind: z.literal("individual-coding-plan") }).safeParse(selections[family])
      .success;
  }
  // Read-only compatibility with Desktop's legacy personal selection. Never infer a Team scope.
  const modes = recordSchema.safeParse(settings.modelProviderFamilyModes).data;
  const keys = recordSchema.safeParse(settings.modelProviderFamilySelectedKeys).data;
  return (
    modes?.[family] !== "apiKey" && keys?.[family] === `coding-plan:builtin:${family}-coding-plan`
  );
}

const envelopeSchema = z.object({
  success: z.boolean().optional(),
  code: z.number().optional(),
  data: z.array(z.unknown()),
});
const subscriptionSchema = z.object({
  productId: z.string().optional(),
  productName: z.string().optional(),
  status: z.string(),
  inCurrentPeriod: z.boolean(),
});
function codingProduct(value: unknown) {
  const entry = recordSchema.safeParse(value).data;
  return [entry?.productId, entry?.productName].some(
    (field) => typeof field === "string" && field.toLowerCase().includes("coding"),
  );
}
async function queryEntitlement(
  family: Family,
  apiKey: string,
  environment: NodeJS.ProcessEnv,
): Promise<Entitlement> {
  try {
    const response = await fetch(
      `${personalCodingPlanOrigin(family, environment)}/api/biz/subscription/list`,
      {
        method: "GET",
        // Desktop checks the model credential: a personal API Key or a project token.
        headers: {
          Authorization: apiKey
            .trim()
            .replace(/^Bearer\s+/i, "")
            .trim(),
        },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (response.status === 401 || response.status === 403) return "credential-failed";
    if (!response.ok) return "unknown";
    const parsed = envelopeSchema.safeParse(await response.json());
    if (!parsed.success) return "unknown";
    const payload = parsed.data;
    if (
      payload.success === false ||
      (payload.code !== undefined && ![0, 200].includes(payload.code))
    )
      return "unknown";
    let malformed = false;
    for (const item of payload.data) {
      if (!codingProduct(item)) continue;
      const subscription = subscriptionSchema.safeParse(item);
      if (!subscription.success) malformed = true;
      else if (subscription.data.status === "VALID" && subscription.data.inCurrentPeriod)
        return "available";
    }
    return malformed ? "unknown" : "unavailable";
  } catch {
    return "unknown";
  }
}

const asRecord = (value: unknown): Record<string, unknown> =>
  recordSchema.safeParse(value).data ?? {};

const quotaAmount = (value: unknown): number | null => {
  const amount =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
};

/**
 * Project `GET /api/monitor/usage/quota/limit` (`data.limits[]`) for the selected
 * Personal Coding Plan. `percentage` is the used share of each window; windows are
 * assembled 5-hour → 7-day → monthly tool calls regardless of array order. A window
 * is only recognised by its native type/unit/number triple, as ZCode Desktop does.
 */
export function projectPersonalCodingPlanQuota(
  payload: unknown,
  label: string,
): HarnessAccountSnapshot | null {
  const accountLabel = label.trim().slice(0, 128);
  if (!accountLabel) return null;
  const envelope = asRecord(payload);
  if (envelope.success === false) return null;
  const data = asRecord(envelope.data);
  if (!Array.isArray(data.limits)) return null;
  const plan =
    typeof data.planName === "string" && data.planName.trim()
      ? data.planName.trim()
      : typeof data.level === "string" && data.level.trim()
        ? data.level.trim()
        : undefined;
  const resetsAtOf = (entry: Record<string, unknown>): string | undefined => {
    const timestamp = quotaAmount(entry.nextResetTime);
    if (timestamp === null || timestamp <= 0) return undefined;
    const date = new Date(timestamp);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  };
  interface QuotaWindow {
    product: string;
    periodType: "five_hour" | "seven_day" | "monthly";
    usagePercent: number;
    scope?: { id: string; label: string; localizations: Record<string, { label: string }> };
    used?: number;
    limit?: number;
    unit?: string;
    resetsAt?: string;
  }
  let fiveHour: QuotaWindow | undefined;
  let sevenDay: QuotaWindow | undefined;
  let toolCalls: QuotaWindow | undefined;
  for (const entry of data.limits) {
    const limit = asRecord(entry);
    const percentage = quotaAmount(limit.percentage);
    if (percentage === null || percentage > 100) continue;
    const number = quotaAmount(limit.number);
    const resetsAt = resetsAtOf(limit);
    const tokenWindow =
      limit.type === "TOKENS_LIMIT" || limit.type === "CREDIT_LIMIT" ? limit : undefined;
    if (tokenWindow && limit.unit === 3 && (number === null || number === 5)) {
      fiveHour ??= {
        product: "5-hour window",
        periodType: "five_hour",
        usagePercent: percentage,
        ...(resetsAt ? { resetsAt } : {}),
      };
    } else if (tokenWindow && limit.unit === 6 && (number === null || number === 1)) {
      sevenDay ??= {
        product: "7-day window",
        periodType: "seven_day",
        usagePercent: percentage,
        ...(resetsAt ? { resetsAt } : {}),
      };
    } else if (
      limit.type === "TIME_LIMIT" &&
      limit.unit === 5 &&
      (number === null || number === 1)
    ) {
      const used = quotaAmount(limit.currentValue);
      const limitTotal = quotaAmount(limit.usage);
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
        ...(used !== null ? { used } : {}),
        ...(limitTotal !== null ? { limit: limitTotal } : {}),
        unit: "calls",
        ...(resetsAt ? { resetsAt } : {}),
      };
    }
  }
  const [primary, ...others] = [fiveHour, sevenDay, toolCalls].filter(
    (window): window is QuotaWindow => window !== undefined,
  );
  if (!primary) return null;
  const parsed = harnessAccountSnapshotSchema.safeParse({
    label: accountLabel,
    ...(plan ? { plan: plan.slice(0, 128) } : {}),
    credits: {
      usedPercent: primary.usagePercent,
      periodType: primary.periodType,
      ...(primary.scope ? { scope: primary.scope } : {}),
      ...(primary.used !== undefined ? { used: primary.used } : {}),
      ...(primary.limit !== undefined ? { limit: primary.limit } : {}),
      ...(primary.unit ? { unit: primary.unit } : {}),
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
    },
  });
  return parsed.success ? parsed.data : null;
}

export interface PersonalCodingPlanQuotaOutcome {
  snapshot: HarnessAccountSnapshot | null;
  /** True only when exchanging a project credential was forbidden; see `quotaSnapshotOutcome`. */
  skippedForCredentialRefresh: boolean;
}

/** Per-transport account scope. Keys stay in local reads and are never part of the CLI overlay. */
export class PersonalCodingPlanAccount {
  #authorized = new Map<string, { family: Family; account: string }>();
  #projectToken = new ProjectToken();
  issue: string | undefined;
  credentialIssue: string | undefined;
  credentialAccessRequired = false;
  constructor(
    private readonly installation: ZcodeInstallation,
    private readonly environment: NodeJS.ProcessEnv,
  ) {}

  async #context(
    providerId: string,
    family: Family,
    existingCredential?: CredentialReader,
  ): Promise<AccountContext | undefined> {
    const [credential, current] = await Promise.all([
      existingCredential ?? readCredentials(this.installation, this.environment),
      readSelection(this.environment, family),
    ]);
    const channel = await readLoginChannel(credential);
    if (!channel || (channel !== family && !(channel === "zai_cn" && family === "bigmodel")))
      return;
    const userId = await readOAuthUserId(credential, channel);
    if (!userId) return;
    let identity = userId.trim();
    let linkedAccessToken: string | undefined;
    if (channel === "zai_cn") {
      // The CN token proves a login, but is not a BigModel business credential.
      if (!(await credential("oauth:zai_cn:access_token"))) return;
      const link = parseBigModelLink(await credential("oauth:linked_bigmodel"));
      if (link?.userId !== userId) return;
      identity = link.customerId;
      linkedAccessToken = plaintextCredential(link.accessToken);
    }
    const sessionRevision = await credential("oauth:session_revision");
    const account = JSON.stringify([channel, userId, identity, sessionRevision]);
    const project = await readProjectCredential(
      credential,
      family,
      identity,
      personalCodingPlanOrigin(family, this.environment),
      { userId, sessionRevision, linkedAccessToken },
    );
    const base = { identity, account, current };
    if (project) return { ...base, project };
    const key = `account-provider:coding-plan:${providerId}:account:${encodeURIComponent(identity)}:api-key`;
    return { ...base, apiKey: (await credential(key)).trim() };
  }

  async inspect(
    providerId: string,
    accountType: string,
    existingCredential?: CredentialReader,
  ): Promise<AccountState> {
    const family = familySchema.parse(accountType);
    this.#authorized.delete(providerId);
    this.issue = undefined;
    this.credentialIssue = undefined;
    this.credentialAccessRequired = false;
    let current = false;
    try {
      const context = await this.#context(providerId, family, existingCredential);
      if (!context)
        return {
          availability: "unavailable",
          entitled: false,
          current,
          unavailableReason: "not-connected",
        };
      current = context.current;
      const connectionKey = createHash("sha256")
        .update(JSON.stringify([family, context.identity, "individual-coding-plan"]))
        .digest("hex");
      const base = { current, connectionKey };
      if (!context.project && !context.apiKey) {
        if (current)
          this.issue =
            "ZCode is signed in, but its Personal Coding Plan credentials are not initialized. Open the personal plan in ZCode Desktop, then re-detect ZCode. This does not mean the subscription is inactive.";
        return {
          ...base,
          availability: "unavailable",
          entitled: false,
          unavailableReason: "credential-failed",
        };
      }
      const apiKey = context.project
        ? await this.#projectToken.resolve(
            context.project,
            this.installation.version,
            new AbortController().signal,
          )
        : context.apiKey;
      const entitlement = await queryEntitlement(family, apiKey, this.environment);
      // A query may cross a Desktop account/selection/key change. Never publish mixed identities.
      const after = await this.#context(providerId, family);
      if (
        !after ||
        after.account !== context.account ||
        after.current !== current ||
        after.apiKey !== context.apiKey ||
        JSON.stringify(after.project) !== JSON.stringify(context.project)
      )
        return { availability: "unknown", entitled: false, current: false };
      if (entitlement === "available") {
        if (current) this.#authorized.set(providerId, { family, account: context.account });
        return { ...base, availability: "available", entitled: true };
      }
      if (current)
        this.issue =
          entitlement === "unavailable"
            ? "ZCode Personal Coding Plan subscription check found no active subscription. Check the selected account in ZCode Desktop, then re-detect ZCode."
            : "ZCode Personal Coding Plan credentials or subscription could not be verified. Open the personal plan in ZCode Desktop, then re-detect ZCode; subscription status is unknown.";
      return {
        ...base,
        availability: entitlement === "unknown" ? "unknown" : "unavailable",
        entitled: false,
        ...(entitlement === "unknown"
          ? {}
          : {
              unavailableReason:
                entitlement === "unavailable"
                  ? ("not-entitled" as const)
                  : ("credential-failed" as const),
            }),
      };
    } catch (error) {
      // Credential/profile reads can fail before #context returns its selection snapshot.
      current = await readSelection(this.environment, family).catch(() => false);
      if (current) {
        if (error instanceof ZcodeCredentialError) {
          this.credentialIssue = `${error.message} Personal Coding Plan subscription status is unknown.`;
          this.credentialAccessRequired = error.code === "credentialAccessRequired";
        }
        this.issue =
          this.credentialIssue ??
          "ZCode Personal Coding Plan credentials could not be read or verified. Open the personal plan in ZCode Desktop, then re-detect ZCode; subscription status is unknown.";
      }
      // An unreadable personal key/profile/settings must not break Start or personal Providers.
      return { availability: "unknown", entitled: false, current };
    }
  }

  async quotaSnapshot(
    providerId: string,
    accountType: string,
    existingCredential?: CredentialReader,
    options: {
      fetch?: typeof fetch;
      signal?: AbortSignal;
      allowCredentialRefresh?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<HarnessAccountSnapshot | null> {
    return (await this.quotaSnapshotOutcome(providerId, accountType, existingCredential, options))
      .snapshot;
  }

  /**
   * Read-only quota for the currently selected Personal Coding Plan. The key is sent
   * only to this family's own business origin, never follows a redirect, and is
   * rechecked against the account after the response so a Desktop account switch
   * cannot surface the previous account's quota. Returns null when the plan is not
   * the current selection or the endpoint reports no usable windows.
   * `skippedForCredentialRefresh` is true only when the plan is current and
   * credentialed but a project-token exchange was forbidden; every other null
   * (not selected, missing credential, failed or rejected query) invalidates a
   * cached snapshot held by the caller.
   */
  async quotaSnapshotOutcome(
    providerId: string,
    accountType: string,
    existingCredential?: CredentialReader,
    options: {
      fetch?: typeof fetch;
      signal?: AbortSignal;
      allowCredentialRefresh?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<PersonalCodingPlanQuotaOutcome> {
    const skipped = (skippedForCredentialRefresh: boolean): PersonalCodingPlanQuotaOutcome => ({
      snapshot: null,
      skippedForCredentialRefresh,
    });
    try {
      const family = familySchema.parse(accountType);
      const context = await this.#context(providerId, family, existingCredential);
      if (!context?.current || (!context.project && !context.apiKey)) return skipped(false);
      if (context.project && options.allowCredentialRefresh === false) return skipped(true);
      // One deadline covers the token exchange and the quota GET together, so the
      // pair cannot outlive the Host-side inspection budget.
      const timeoutMs =
        options.timeoutMs !== undefined &&
        Number.isFinite(options.timeoutMs) &&
        options.timeoutMs > 0
          ? options.timeoutMs
          : PERSONAL_CODING_PLAN_QUOTA_TIMEOUT_MS;
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      signal.throwIfAborted();
      const apiKey = context.project
        ? await this.#projectToken.resolve(context.project, this.installation.version, signal)
        : context.apiKey;
      const response = await (options.fetch ?? fetch)(
        `${personalCodingPlanOrigin(family, this.environment)}/api/monitor/usage/quota/limit`,
        {
          method: "GET",
          headers: {
            Authorization: apiKey
              .trim()
              .replace(/^Bearer\s+/i, "")
              .trim(),
            Accept: "application/json",
          },
          redirect: "error",
          signal,
        },
      );
      if (context.project && response.status === 401) this.#projectToken.invalidate(apiKey);
      if (!response.ok) return skipped(false);
      const payload: unknown = await response.json();
      const after = await this.#context(providerId, family);
      if (
        !after ||
        !after.current ||
        after.account !== context.account ||
        after.apiKey !== context.apiKey ||
        JSON.stringify(after.project) !== JSON.stringify(context.project)
      )
        return skipped(false);
      return {
        snapshot: projectPersonalCodingPlanQuota(payload, family === "zai" ? "Z.AI" : "BigModel"),
        skippedForCredentialRefresh: false,
      };
    } catch {
      return skipped(false);
    }
  }

  async requestAuth(request: Record<string, unknown>, signal: AbortSignal) {
    const parsed = z
      .object({
        providerId: z.string(),
        modelSelection: z.object({ providerId: z.string() }),
        accountAccess: z.object({
          type: z.literal("zhipu-account"),
          mode: z.literal("individual-coding-plan"),
          accountType: familySchema,
        }),
        expectedAccountScope: z.string().optional(),
        rejectedProjectTokenFingerprint: z.string().optional(),
      })
      .safeParse(request);
    if (!parsed.success) throw new ZcodeError("authenticationRequired", CONNECT);
    const { providerId, modelSelection, accountAccess } = parsed.data;
    const authorized = this.#authorized.get(providerId);
    if (
      !authorized ||
      authorized.family !== accountAccess.accountType ||
      modelSelection.providerId !== providerId
    )
      throw new ZcodeError("authenticationRequired", CONNECT);
    signal.throwIfAborted();
    const context = await this.#context(providerId, authorized.family);
    signal.throwIfAborted();
    if (!context?.current || context.account !== authorized.account)
      throw new ZcodeError("authenticationRequired", CONNECT);
    if (context.project) {
      const { expectedAccountScope, rejectedProjectTokenFingerprint } = parsed.data;
      if (
        (expectedAccountScope !== undefined &&
          expectedAccountScope !== context.project.accountScope) ||
        (rejectedProjectTokenFingerprint && !expectedAccountScope)
      )
        throw new ZcodeError("authenticationRequired", CONNECT);
      const apiKey = await this.#projectToken.resolve(
        context.project,
        this.installation.version,
        signal,
        rejectedProjectTokenFingerprint,
      );
      const after = await this.#context(providerId, authorized.family);
      signal.throwIfAborted();
      if (
        !after?.current ||
        after.account !== context.account ||
        JSON.stringify(after.project) !== JSON.stringify(context.project)
      )
        throw new ZcodeError("authenticationRequired", CONNECT);
      return {
        apiKey,
        apiKeyId: context.project.location.apiKeyId,
        accountScope: context.project.accountScope,
      };
    }
    if (
      !context.apiKey ||
      parsed.data.expectedAccountScope !== undefined ||
      parsed.data.rejectedProjectTokenFingerprint
    )
      throw new ZcodeError("authenticationRequired", CONNECT);
    return { apiKey: context.apiKey };
  }
}
