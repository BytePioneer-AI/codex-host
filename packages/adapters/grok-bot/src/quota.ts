// SPDX-License-Identifier: LGPL-3.0-only

import { isDeepStrictEqual } from "node:util";

import type { InspectHarnessAccountInput } from "@codexhost/harness-adapter";
import {
  harnessAccountSnapshotSchema,
  type AccountBalanceSnapshot,
  type AccountCreditsSnapshot,
  type AccountResetCredits,
  type HarnessAccountSnapshot,
  type HarnessLocalizations,
} from "@codexhost/shared-contracts";

import { REFRESH_MARGIN_MS, tokenExpiresAtMs } from "./auth-tokens.js";
import type { GrokActiveSlotSummary, GrokBotAuthManager } from "./auth.js";
import { DEFAULT_DASHBOARD_TIMEOUT_MS, GrokConnectClient } from "./connect-client.js";
import { isGrokAuthError } from "./errors.js";

export const DEFAULT_QUOTA_COOLDOWN_MS = 60_000;
const ON_DEMAND_UNLIMITED_SENTINEL_CENTS = 1_000_000_000;
const MAX_RESET_CREDIT_EXPIRIES = 32;

export interface GrokBotUsageMappingInput {
  readonly usageStatus: unknown;
  readonly currentPeriodUsage?: unknown;
  readonly me?: unknown;
  readonly bankedResets?: unknown;
  readonly enterpriseSpendLimit?: unknown;
  readonly slot?: {
    readonly email?: string | undefined;
    readonly label?: string | undefined;
  };
  readonly nowMs?: number | undefined;
}

export interface GrokBotQuotaControllerOptions {
  readonly auth: GrokBotAuthManager;
  readonly apiBaseUrl: string;
  readonly fetchImpl: typeof fetch;
  readonly timeZone?: string | undefined;
  readonly now?: (() => Date) | undefined;
  readonly cooldownMs?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly isClosed: () => boolean;
  readonly onQuotaUpdated?: (
    slotId: string,
    snapshot: HarnessAccountSnapshot,
    observedAt: string,
    changed: boolean,
  ) => Promise<void> | void;
}

type ProductUsageEntry = NonNullable<AccountCreditsSnapshot["productUsage"]>[number];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pickField(
  record: Record<string, unknown> | undefined,
  ...keys: readonly string[]
): unknown {
  if (!record) return undefined;
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null) return record[key];
  }
  return undefined;
}

function asNonEmptyString(value: unknown, maxLength?: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/u.test(trimmed)) return undefined;
  return maxLength !== undefined ? trimmed.slice(0, maxLength) : trimmed;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function toEpochMs(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;

  const num = asFiniteNumber(value);
  if (num !== undefined) {
    if (num <= 0) return undefined;
    const ms = num < 1e11 ? num * 1000 : num;
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }

  const rec = asRecord(value);
  if (rec) {
    const seconds = asFiniteNumber(pickField(rec, "seconds"));
    if (seconds !== undefined && seconds > 0) {
      const nanos = asFiniteNumber(pickField(rec, "nanos")) ?? 0;
      const ms = seconds * 1000 + Math.floor(nanos / 1_000_000);
      return Number.isFinite(ms) && ms > 0 ? ms : undefined;
    }
  }

  return undefined;
}

function toIsoTimestamp(value: unknown): string | undefined {
  const ms = toEpochMs(value);
  if (ms === undefined) return undefined;
  try {
    return new Date(ms).toISOString();
  } catch {
    return undefined;
  }
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function centsToUsd(cents: number): number {
  return Number((Math.max(0, cents) / 100).toFixed(4));
}

function makeLocalizations(enLabel: string, zhLabel: string): HarnessLocalizations {
  return {
    en: { label: enLabel },
    "zh-CN": { label: zhLabel },
  };
}

function parsePositiveTeamId(value: unknown): number | undefined {
  const num = asFiniteNumber(value);
  if (num === undefined || !Number.isSafeInteger(num) || num <= 0) return undefined;
  return num;
}

function extractMeEmail(me: unknown): string | undefined {
  const rec = asRecord(me);
  if (!rec) return undefined;
  const userRec = asRecord(pickField(rec, "user", "profile", "account"));
  const candidate = asNonEmptyString(
    pickField(rec, "email", "primaryEmail", "primary_email") ??
      pickField(userRec, "email", "primaryEmail", "primary_email"),
    320,
  );
  return candidate && candidate.includes("@") ? candidate : undefined;
}

function extractBankedResetExpiries(bankedResets: unknown): string[] {
  const rec = asRecord(bankedResets);
  const rawList = Array.isArray(bankedResets)
    ? bankedResets
    : Array.isArray(rec?.["resets"])
      ? (rec["resets"] as unknown[])
      : Array.isArray(rec?.["bankedResets"])
        ? (rec["bankedResets"] as unknown[])
        : Array.isArray(rec?.["banked_resets"])
          ? (rec["banked_resets"] as unknown[])
          : Array.isArray(rec?.["items"])
            ? (rec["items"] as unknown[])
            : [];

  const timestamps: number[] = [];
  for (const item of rawList) {
    const itemRec = asRecord(item);
    const ms = itemRec
      ? toEpochMs(
          pickField(
            itemRec,
            "expiresAt",
            "expires_at",
            "expiresAtMs",
            "expires_at_ms",
            "redeemAt",
            "redeem_at",
          ),
        )
      : toEpochMs(item);
    if (ms !== undefined) timestamps.push(ms);
  }

  timestamps.sort((a, b) => a - b);
  return timestamps.slice(0, MAX_RESET_CREDIT_EXPIRIES).map((ms) => new Date(ms).toISOString());
}

function isAdditionalUsageLimitedState(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toUpperCase();
  return normalized === "LIMITED" || normalized === "ADDITIONAL_USAGE_LIMIT_STATE_LIMITED";
}

function resolvePlan(status: Record<string, unknown>, nowMs: number): string | undefined {
  const sandTrialExpiresAtMs = toEpochMs(
    pickField(status, "sandTrialExpiresAt", "sand_trial_expires_at"),
  );
  if (sandTrialExpiresAtMs !== undefined && sandTrialExpiresAtMs > nowMs) {
    return "Trial";
  }

  const isUnified = asBoolean(pickField(status, "isUnified", "is_unified")) === true;
  const cursorPlanName = asNonEmptyString(
    pickField(status, "cursorPlanName", "cursor_plan_name"),
    128,
  );
  const grokPlanLabel = asNonEmptyString(
    pickField(status, "grokPlanLabel", "grok_plan_label"),
    128,
  );
  const includedUsageSuperGrokPlan = asNonEmptyString(
    pickField(status, "includedUsageSuperGrokPlan", "included_usage_super_grok_plan"),
    128,
  );

  if (isUnified) {
    const unifiedPlan = cursorPlanName ?? grokPlanLabel;
    if (unifiedPlan) return unifiedPlan;
  } else {
    const standardPlan = grokPlanLabel ?? includedUsageSuperGrokPlan ?? cursorPlanName;
    if (standardPlan) return standardPlan;
  }

  const freeTierRaw = pickField(status, "freeTier", "free_tier");
  const hasFreeTier = freeTierRaw === true || asRecord(freeTierRaw) !== undefined;
  const isTeamSeat = asBoolean(pickField(status, "isTeamSeat", "is_team_seat")) === true;
  if (hasFreeTier && !isTeamSeat) {
    return "Free";
  }
  return undefined;
}

function buildEnterprisePoolWindow(
  enterpriseSpendLimit: unknown,
  fallbackResetIso?: string,
): AccountCreditsSnapshot | undefined {
  const root = asRecord(enterpriseSpendLimit);
  if (!root) return undefined;
  const container =
    asRecord(
      pickField(
        root,
        "spendLimit",
        "spend_limit",
        "enterpriseSpendLimit",
        "enterprise_spend_limit",
      ),
    ) ?? root;

  const limitCents = asFiniteNumber(
    pickField(container, "limitCents", "limit_cents", "monthlyLimitCents", "monthly_limit_cents"),
  );
  if (limitCents === undefined || limitCents <= 0) return undefined;

  const rawSpentCents = asFiniteNumber(
    pickField(container, "spentCents", "spent_cents", "usedCents", "used_cents"),
  );
  const rawRemainingCents = asFiniteNumber(
    pickField(container, "remainingCents", "remaining_cents"),
  );
  const spentCents =
    rawSpentCents !== undefined
      ? Math.max(0, rawSpentCents)
      : rawRemainingCents !== undefined
        ? Math.max(0, limitCents - rawRemainingCents)
        : 0;

  const resetsAt =
    toIsoTimestamp(
      pickField(
        container,
        "periodEndMs",
        "period_end_ms",
        "resetsAt",
        "resets_at",
        "billingCycleEnd",
        "billing_cycle_end",
      ),
    ) ?? fallbackResetIso;

  return {
    used: centsToUsd(spentCents),
    limit: centsToUsd(limitCents),
    unit: "USD",
    label: "Enterprise Pool",
    scope: {
      id: "enterprise-pool",
      label: "Enterprise Pool",
      localizations: makeLocalizations("Enterprise Pool", "企业共享池"),
    },
    localizations: makeLocalizations("Enterprise Pool", "企业共享池"),
    usedPercent: clampPercent((spentCents / limitCents) * 100),
    ...(resetsAt ? { resetsAt } : {}),
    periodType: "monthly",
  };
}

function buildTrialCreditsWindow(
  status: Record<string, unknown>,
): AccountCreditsSnapshot | undefined {
  const trial = asRecord(pickField(status, "sandTrialCredits", "sand_trial_credits"));
  if (!trial) return undefined;

  const totalCents = asFiniteNumber(pickField(trial, "totalCents", "total_cents"));
  if (totalCents === undefined || totalCents <= 0) return undefined;

  const remainingCents = asFiniteNumber(pickField(trial, "remainingCents", "remaining_cents"));
  const usedCents =
    remainingCents !== undefined ? Math.max(0, totalCents - remainingCents) : totalCents;

  const resetsAt = toIsoTimestamp(
    pickField(trial, "expiresAt", "expires_at") ??
      pickField(status, "sandTrialExpiresAt", "sand_trial_expires_at"),
  );

  return {
    used: centsToUsd(usedCents),
    limit: centsToUsd(totalCents),
    unit: "USD",
    label: "Trial Credits",
    localizations: makeLocalizations("Trial Credits", "试用额度"),
    usedPercent: clampPercent((usedCents / totalCents) * 100),
    ...(resetsAt ? { resetsAt } : {}),
    periodType: "unknown",
  };
}

function buildProductUsage(
  status: Record<string, unknown>,
  currentPeriodUsage: unknown,
  isUnified: boolean,
): ProductUsageEntry[] {
  const entries: ProductUsageEntry[] = [];

  const additional = asRecord(pickField(status, "additionalUsageLimit", "additional_usage_limit"));
  if (additional && isAdditionalUsageLimitedState(pickField(additional, "state"))) {
    const limitCents = asFiniteNumber(pickField(additional, "limitCents", "limit_cents"));
    if (limitCents !== undefined && limitCents > 0) {
      const spentCents = Math.max(
        0,
        asFiniteNumber(pickField(additional, "spentCents", "spent_cents")) ?? 0,
      );
      const resetsAt = toIsoTimestamp(pickField(additional, "resetsAt", "resets_at"));
      entries.push({
        product: "additional-usage",
        periodType: "monthly",
        scope: {
          id: "additional-usage",
          label: "Additional Usage",
          localizations: makeLocalizations("Additional Usage", "额外用量上限"),
        },
        localizations: makeLocalizations("Additional Usage", "额外用量上限"),
        used: centsToUsd(spentCents),
        limit: centsToUsd(limitCents),
        unit: "USD",
        usagePercent: clampPercent((spentCents / limitCents) * 100),
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
  }

  const periodRec = asRecord(currentPeriodUsage);
  const billingCycleEnd = toIsoTimestamp(
    pickField(periodRec, "billingCycleEnd", "billing_cycle_end"),
  );
  const spendLimit = asRecord(pickField(periodRec, "spendLimitUsage", "spend_limit_usage"));
  if (spendLimit) {
    if (!isUnified) {
      const individualLimit = asFiniteNumber(
        pickField(spendLimit, "individualLimit", "individual_limit"),
      );
      if (
        individualLimit !== undefined &&
        individualLimit > 0 &&
        individualLimit < ON_DEMAND_UNLIMITED_SENTINEL_CENTS
      ) {
        const individualUsed = Math.max(
          0,
          asFiniteNumber(pickField(spendLimit, "individualUsed", "individual_used")) ?? 0,
        );
        entries.push({
          product: "on-demand",
          periodType: "monthly",
          scope: {
            id: "on-demand",
            label: "On-Demand",
            localizations: makeLocalizations("On-Demand", "按量限额"),
          },
          localizations: makeLocalizations("On-Demand", "按量限额"),
          used: centsToUsd(individualUsed),
          limit: centsToUsd(individualLimit),
          unit: "USD",
          usagePercent: clampPercent((individualUsed / individualLimit) * 100),
          ...(billingCycleEnd ? { resetsAt: billingCycleEnd } : {}),
        });
      }
    }

    const pooledLimit = asFiniteNumber(pickField(spendLimit, "pooledLimit", "pooled_limit"));
    if (pooledLimit !== undefined && pooledLimit > 0) {
      const rawPooledUsed = asFiniteNumber(pickField(spendLimit, "pooledUsed", "pooled_used"));
      const rawPooledRemaining = asFiniteNumber(
        pickField(spendLimit, "pooledRemaining", "pooled_remaining"),
      );
      const pooledUsed =
        rawPooledUsed !== undefined
          ? Math.max(0, rawPooledUsed)
          : rawPooledRemaining !== undefined
            ? Math.max(0, pooledLimit - rawPooledRemaining)
            : 0;
      entries.push({
        product: "team-pool",
        periodType: "monthly",
        scope: {
          id: "team-pool",
          label: "Team Pool",
          localizations: makeLocalizations("Team Pool", "团队共享池"),
        },
        localizations: makeLocalizations("Team Pool", "团队共享池"),
        used: centsToUsd(pooledUsed),
        limit: centsToUsd(pooledLimit),
        unit: "USD",
        usagePercent: clampPercent((pooledUsed / pooledLimit) * 100),
        ...(billingCycleEnd ? { resetsAt: billingCycleEnd } : {}),
      });
    }
  }

  return entries;
}

function buildResetCredits(
  status: Record<string, unknown>,
  bankedResets: unknown,
  isUnified: boolean,
): AccountResetCredits | undefined {
  if (!isUnified) return undefined;
  const rawCount = asFiniteNumber(
    pickField(status, "availableBankedResetCount", "available_banked_reset_count"),
  );
  if (rawCount === undefined || !Number.isSafeInteger(rawCount) || rawCount <= 0) {
    return undefined;
  }

  const expiresAt = extractBankedResetExpiries(bankedResets);
  const nextExpiresAt =
    expiresAt[0] ??
    toIsoTimestamp(pickField(status, "nextBankedResetRedeemAt", "next_banked_reset_redeem_at"));

  return {
    availableCount: rawCount,
    ...(nextExpiresAt ? { nextExpiresAt } : {}),
    ...(expiresAt.length > 0 ? { expiresAt } : {}),
  };
}

function buildPrepaidBalance(status: Record<string, unknown>): AccountBalanceSnapshot | undefined {
  const prepaidBalanceUnknown =
    asBoolean(pickField(status, "prepaidBalanceUnknown", "prepaid_balance_unknown")) === true;
  if (prepaidBalanceUnknown) return undefined;
  const prepaidAvailableCents = asFiniteNumber(
    pickField(status, "prepaidAvailableCents", "prepaid_available_cents"),
  );
  if (prepaidAvailableCents === undefined || prepaidAvailableCents < 0) return undefined;
  return {
    amount: centsToUsd(prepaidAvailableCents),
    currency: "USD",
  };
}

/** Maps DashboardService usage payloads into a strict HarnessAccountSnapshot without fabrication. */
export function mapGrokBotUsageToAccountSnapshot(
  input: GrokBotUsageMappingInput,
): HarnessAccountSnapshot | null {
  const status = asRecord(input.usageStatus);
  if (!status) return null;

  const nowMs = input.nowMs ?? Date.now();
  const isUnified = asBoolean(pickField(status, "isUnified", "is_unified")) === true;
  const usesPooledEnterpriseAllowance =
    asBoolean(
      pickField(status, "usesPooledEnterpriseAllowance", "uses_pooled_enterprise_allowance"),
    ) === true;
  const includedLimitZero =
    asBoolean(pickField(status, "includedLimitZero", "included_limit_zero")) === true;
  const hasNonZeroIncludedLimit = asBoolean(
    pickField(status, "hasNonZeroIncludedLimit", "has_non_zero_included_limit"),
  );

  const rawUsagePercent = asFiniteNumber(pickField(status, "usagePercent", "usage_percent"));
  const nextResetIso = toIsoTimestamp(
    pickField(status, "nextResetTimestampUtc", "next_reset_timestamp_utc"),
  );
  const periodRec = asRecord(input.currentPeriodUsage);
  const billingCycleEnd = toIsoTimestamp(
    pickField(periodRec, "billingCycleEnd", "billing_cycle_end"),
  );

  let credits: AccountCreditsSnapshot | undefined;
  if (usesPooledEnterpriseAllowance) {
    credits = buildEnterprisePoolWindow(
      input.enterpriseSpendLimit,
      billingCycleEnd ?? nextResetIso,
    );
  } else if (
    rawUsagePercent !== undefined &&
    !(includedLimitZero && hasNonZeroIncludedLimit !== true)
  ) {
    credits = {
      usedPercent: clampPercent(rawUsagePercent),
      ...(nextResetIso ? { resetsAt: nextResetIso } : {}),
      periodType: "weekly",
    };
  } else {
    credits = buildTrialCreditsWindow(status);
  }

  if (credits) {
    const productUsage = buildProductUsage(status, input.currentPeriodUsage, isUnified);
    const resetCredits = buildResetCredits(status, input.bankedResets, isUnified);
    credits = {
      ...credits,
      ...(productUsage.length > 0 ? { productUsage } : {}),
      ...(resetCredits ? { resetCredits } : {}),
    };
  }

  const balance = buildPrepaidBalance(status);
  if (!credits && !balance) return null;

  const email = asNonEmptyString(input.slot?.email, 320) ?? extractMeEmail(input.me);
  const label = asNonEmptyString(input.slot?.label, 256);
  const plan = resolvePlan(status, nowMs);

  const parsed = harnessAccountSnapshotSchema.safeParse({
    ...(email ? { email } : {}),
    ...(label ? { label } : {}),
    ...(plan ? { plan } : {}),
    ...(credits ? { credits } : {}),
    ...(balance ? { balance } : {}),
  });
  return parsed.success ? parsed.data : null;
}

interface CachedQuotaEntry {
  readonly slotId: string;
  readonly revision: number;
  readonly fetchedAtMs: number;
  readonly snapshot: HarnessAccountSnapshot;
}

/** Coordinates read-only DashboardService quota inspection, caching, cooldown, and invalidation. */
export class GrokBotQuotaController {
  readonly #options: GrokBotQuotaControllerOptions;
  readonly #now: () => Date;
  readonly #cooldownMs: number;
  readonly #requestTimeoutMs: number;
  readonly #meEmailBySlot = new Map<string, string>();

  #abortController = new AbortController();
  #generation = 0;
  #cache: CachedQuotaEntry | null = null;
  #inFlightAllowRefresh: Promise<HarnessAccountSnapshot | null> | null = null;
  #inFlightNoRefresh: Promise<HarnessAccountSnapshot | null> | null = null;

  constructor(options: GrokBotQuotaControllerOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
    this.#cooldownMs = options.cooldownMs ?? DEFAULT_QUOTA_COOLDOWN_MS;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_DASHBOARD_TIMEOUT_MS;
  }

  accountCacheVersion(): string | null {
    if (this.#options.isClosed()) return null;
    const slotId = this.#options.auth.getActiveSlotIdSync();
    if (!slotId) return null;
    return `${slotId}:${this.#options.auth.credentialRevision}`;
  }

  invalidate(): void {
    this.#generation += 1;
    this.#cache = null;
    this.#meEmailBySlot.clear();
    this.#inFlightAllowRefresh = null;
    this.#inFlightNoRefresh = null;
    this.#abortController.abort();
    this.#abortController = new AbortController();
  }

  close(): void {
    this.invalidate();
  }

  #readValidCacheSync(): CachedQuotaEntry | null {
    if (this.#options.isClosed() || !this.#cache) return null;
    const revision = this.#options.auth.credentialRevision;
    const slotId = this.#options.auth.getActiveSlotIdSync();
    if (!slotId || this.#cache.revision !== revision || this.#cache.slotId !== slotId) {
      return null;
    }
    return this.#cache;
  }

  credits(): AccountCreditsSnapshot | null {
    return this.#readValidCacheSync()?.snapshot.credits ?? null;
  }

  balance(): AccountBalanceSnapshot | null {
    return this.#readValidCacheSync()?.snapshot.balance ?? null;
  }

  async inspectAccount(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot | null> {
    if (this.#options.isClosed()) return null;
    const allowCredentialRefresh = input?.allowCredentialRefresh !== false;
    const bypassCooldown = input?.refresh === true;
    return this.#fetchOrReadCache({ allowCredentialRefresh, bypassCooldown });
  }

  async refreshCredits(): Promise<AccountCreditsSnapshot | null> {
    const snapshot = await this.#fetchOrReadCache({
      allowCredentialRefresh: true,
      bypassCooldown: false,
    });
    return snapshot?.credits ?? null;
  }

  async refreshBalance(): Promise<AccountBalanceSnapshot | null> {
    const snapshot = await this.#fetchOrReadCache({
      allowCredentialRefresh: true,
      bypassCooldown: false,
    });
    return snapshot?.balance ?? null;
  }

  schedulePassiveRefresh(): void {
    if (this.#options.isClosed()) return;
    void this.#fetchOrReadCache({
      allowCredentialRefresh: true,
      bypassCooldown: false,
    }).catch(() => undefined);
  }

  async #fetchOrReadCache(params: {
    allowCredentialRefresh: boolean;
    bypassCooldown: boolean;
  }): Promise<HarnessAccountSnapshot | null> {
    if (this.#options.isClosed()) return null;

    if (!params.bypassCooldown) {
      const cached = this.#readValidCacheSync();
      if (cached && this.#now().getTime() - cached.fetchedAtMs < this.#cooldownMs) {
        return cached.snapshot;
      }
    }

    const existing = params.allowCredentialRefresh
      ? this.#inFlightAllowRefresh
      : this.#inFlightNoRefresh;
    if (existing) return existing;

    const generation = this.#generation;
    const signal = this.#abortController.signal;
    const task = this.#runFetch(params.allowCredentialRefresh, generation, signal).finally(() => {
      if (params.allowCredentialRefresh) {
        if (this.#inFlightAllowRefresh === task) this.#inFlightAllowRefresh = null;
      } else {
        if (this.#inFlightNoRefresh === task) this.#inFlightNoRefresh = null;
      }
    });

    if (params.allowCredentialRefresh) {
      this.#inFlightAllowRefresh = task;
    } else {
      this.#inFlightNoRefresh = task;
    }
    return task;
  }

  #createClient(slot: GrokActiveSlotSummary): GrokConnectClient {
    return new GrokConnectClient({
      baseUrl: this.#options.apiBaseUrl,
      auth: {
        accessToken: slot.tokens.accessToken,
        teamId: slot.tokens.selectedTeamId,
        machineId: slot.machineId,
      },
      fetchImpl: this.#options.fetchImpl,
      timeZone: this.#options.timeZone,
      requestTimeoutMs: this.#requestTimeoutMs,
    });
  }

  async #resolveSlotForQuota(
    allowCredentialRefresh: boolean,
  ): Promise<GrokActiveSlotSummary | null> {
    // Strictly read already-saved slot metadata/credentials; never trigger local desktop Keychain discovery.
    const slot = await this.#options.auth.readActiveSlotSummary();
    if (!slot) return null;

    const nowMs = this.#now().getTime();
    const expMs = tokenExpiresAtMs(slot.tokens.accessToken, slot.tokens.expiresAtMs);
    const isExpired = expMs !== null && expMs <= nowMs;
    const needsProactiveRefresh = expMs !== null && expMs - nowMs < REFRESH_MARGIN_MS;

    if (!allowCredentialRefresh) {
      return isExpired ? null : slot;
    }

    if (needsProactiveRefresh && slot.tokens.refreshToken) {
      const refreshed = await this.#options.auth.forceRefresh(
        slot.tokens.accessToken,
        slot.revision,
      );
      if (refreshed) {
        return {
          ...slot,
          tokens: refreshed.tokens,
          machineId: refreshed.machineId,
          revision: refreshed.revision,
        };
      }
      if (isExpired) return null;
    }

    return slot;
  }

  async #fetchWithSlot(
    slot: GrokActiveSlotSummary,
    generation: number,
    signal: AbortSignal,
  ): Promise<{
    usageStatus: Record<string, unknown>;
    currentPeriodUsage: unknown;
    me: unknown;
    bankedResets: unknown;
    enterpriseSpendLimit: unknown;
  }> {
    const client = this.#createClient(slot);
    const rpcOptions = { timeoutMs: this.#requestTimeoutMs, maxAttempts: 1 };
    const cachedEmail = slot.email ?? this.#meEmailBySlot.get(slot.slotId);

    const [usageStatus, currentPeriodUsage, me] = await Promise.all([
      client.getSandUsageStatus(signal, rpcOptions),
      client.getCurrentPeriodUsage({}, signal, rpcOptions).catch(() => undefined),
      cachedEmail
        ? Promise.resolve(undefined)
        : client.getMe(signal, rpcOptions).catch(() => undefined),
    ]);

    const meEmail = extractMeEmail(me);
    if (meEmail && !signal.aborted && generation === this.#generation) {
      this.#meEmailBySlot.set(slot.slotId, meEmail);
    }

    const isUnified = asBoolean(pickField(usageStatus, "isUnified", "is_unified")) === true;
    const availableBankedResetCount =
      asFiniteNumber(
        pickField(usageStatus, "availableBankedResetCount", "available_banked_reset_count"),
      ) ?? 0;
    const usesPooledEnterpriseAllowance =
      asBoolean(
        pickField(usageStatus, "usesPooledEnterpriseAllowance", "uses_pooled_enterprise_allowance"),
      ) === true;
    const teamId =
      parsePositiveTeamId(slot.tokens.selectedTeamId) ??
      parsePositiveTeamId(pickField(usageStatus, "teamId", "team_id"));

    const [bankedResets, enterpriseSpendLimit] = await Promise.all([
      isUnified && availableBankedResetCount > 0
        ? client.listSandBankedResets(signal, rpcOptions).catch(() => undefined)
        : Promise.resolve(undefined),
      usesPooledEnterpriseAllowance && teamId !== undefined
        ? client.getSandEnterpriseSpendLimit(teamId, signal, rpcOptions).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);

    return { usageStatus, currentPeriodUsage, me, bankedResets, enterpriseSpendLimit };
  }

  async #runFetch(
    allowCredentialRefresh: boolean,
    generation: number,
    signal: AbortSignal,
  ): Promise<HarnessAccountSnapshot | null> {
    if (this.#options.isClosed() || generation !== this.#generation || signal.aborted) {
      return null;
    }

    let slot = await this.#resolveSlotForQuota(allowCredentialRefresh);
    if (!slot || this.#options.isClosed() || generation !== this.#generation || signal.aborted) {
      return null;
    }

    let payload:
      | {
          usageStatus: Record<string, unknown>;
          currentPeriodUsage: unknown;
          me: unknown;
          bankedResets: unknown;
          enterpriseSpendLimit: unknown;
        }
      | undefined;

    try {
      payload = await this.#fetchWithSlot(slot, generation, signal);
    } catch (error) {
      if (
        !allowCredentialRefresh ||
        !isGrokAuthError(error) ||
        this.#options.isClosed() ||
        generation !== this.#generation ||
        signal.aborted
      ) {
        return null;
      }
      const refreshed = await this.#options.auth.forceRefresh(
        slot.tokens.accessToken,
        slot.revision,
      );
      if (
        !refreshed ||
        this.#options.isClosed() ||
        generation !== this.#generation ||
        signal.aborted
      ) {
        return null;
      }
      slot = {
        ...slot,
        tokens: refreshed.tokens,
        machineId: refreshed.machineId,
        revision: refreshed.revision,
      };
      try {
        payload = await this.#fetchWithSlot(slot, generation, signal);
      } catch {
        return null;
      }
    }

    if (this.#options.isClosed() || generation !== this.#generation || signal.aborted) {
      return null;
    }

    const nowDate = this.#now();
    const nowMs = nowDate.getTime();
    const effectiveEmail = slot.email ?? this.#meEmailBySlot.get(slot.slotId);
    const snapshot = mapGrokBotUsageToAccountSnapshot({
      usageStatus: payload.usageStatus,
      currentPeriodUsage: payload.currentPeriodUsage,
      me: payload.me,
      bankedResets: payload.bankedResets,
      enterpriseSpendLimit: payload.enterpriseSpendLimit,
      slot: {
        email: effectiveEmail,
        label: slot.label,
      },
      nowMs,
    });
    if (!snapshot) return null;

    if (
      this.#options.isClosed() ||
      generation !== this.#generation ||
      slot.revision !== this.#options.auth.credentialRevision
    ) {
      return null;
    }

    const previous = this.#cache?.slotId === slot.slotId ? this.#cache.snapshot : null;
    const changed =
      !isDeepStrictEqual(previous?.credits ?? null, snapshot.credits ?? null) ||
      !isDeepStrictEqual(previous?.balance ?? null, snapshot.balance ?? null);

    this.#cache = {
      slotId: slot.slotId,
      revision: slot.revision,
      fetchedAtMs: nowMs,
      snapshot,
    };

    try {
      await this.#options.onQuotaUpdated?.(slot.slotId, snapshot, nowDate.toISOString(), changed);
    } catch {
      // Slot cache writeback / session notification failures must never drop a valid snapshot.
    }

    return snapshot;
  }
}
