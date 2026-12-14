import {
  harnessAccountSnapshotSchema,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";
import type { QoderNativeAuthInfo } from "./qoder-auth.js";

import { MAX_REASONABLE_RESET_TIMESTAMP_MS } from "./qoder-usage.js";

type AccountProductUsageEntry = NonNullable<AccountCreditsSnapshot["productUsage"]>[number];

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const nonnegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

function normalizedUnit(unit: unknown): string {
  const trimmed = nonEmptyString(unit);
  return trimmed ? trimmed.slice(0, 32) : "credits";
}

function normalizeResetAt(value: unknown): string | undefined {
  let ms: number | undefined;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    ms = value > 1e11 ? value : value * 1_000;
  } else if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) ms = parsed;
  }
  if (ms === undefined || ms >= MAX_REASONABLE_RESET_TIMESTAMP_MS) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function creditAmount(
  used: unknown,
  limit: unknown,
  unit: unknown,
): { used: number; limit: number; unit: string } | undefined {
  if (!nonnegative(used) || !nonnegative(limit)) return undefined;
  return {
    used,
    limit,
    unit: normalizedUnit(unit),
  };
}

function bucketPercent(percentage: unknown, used: unknown, limit: unknown): number | undefined {
  if (nonnegative(percentage)) return Math.min(100, percentage);
  if (nonnegative(used) && nonnegative(limit) && limit > 0) {
    return Math.min(100, (used / limit) * 100);
  }
  return undefined;
}

function projectProductUsage(data: Record<string, unknown>): AccountProductUsageEntry[] {
  const entries: AccountProductUsageEntry[] = [];

  const shared = record(data.orgResourcePackage);
  const sharedLimit = shared.cap ?? shared.total;
  const sharedPercent = bucketPercent(shared.percentage, shared.used, sharedLimit);
  if (
    shared.available === true &&
    sharedPercent !== undefined &&
    nonnegative(shared.used) &&
    nonnegative(sharedLimit) &&
    sharedLimit > 0
  ) {
    const resetsAt = normalizeResetAt(shared.expiresAt ?? shared.resetsAt);
    entries.push({
      product: "Shared resource credits",
      usagePercent: sharedPercent,
      used: shared.used,
      limit: sharedLimit,
      unit: normalizedUnit(shared.unit),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }

  const addOn = record(data.addOnQuota);
  const addOnHasQuota =
    (nonnegative(addOn.total) && addOn.total > 0) || (nonnegative(addOn.used) && addOn.used > 0);
  const addOnPercent = bucketPercent(addOn.percentage, addOn.used, addOn.total);
  if (addOnHasQuota && addOnPercent !== undefined) {
    const resetsAt = normalizeResetAt(addOn.expiresAt ?? addOn.resetsAt);
    entries.push({
      product: "Add-on credits",
      usagePercent: addOnPercent,
      ...creditAmount(addOn.used, addOn.total, addOn.unit),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }

  if (Array.isArray(data.dedicatedResourcePackages)) {
    for (const rawPackage of data.dedicatedResourcePackages) {
      const pkg = record(rawPackage);
      if (pkg.available === false) continue;
      const limit = pkg.total ?? pkg.cap;
      const hasQuota = (nonnegative(limit) && limit > 0) || (nonnegative(pkg.used) && pkg.used > 0);
      const usagePercent = bucketPercent(pkg.percentage, pkg.used, limit);
      if (!hasQuota || usagePercent === undefined) continue;
      const product =
        nonEmptyString(pkg.name) ??
        nonEmptyString(pkg.description) ??
        nonEmptyString(pkg.id) ??
        "Dedicated resource package";
      const resetsAt = normalizeResetAt(pkg.expiresAt ?? pkg.resetsAt);
      entries.push({
        product,
        usagePercent,
        ...creditAmount(pkg.used, limit, pkg.unit),
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
  }

  return entries;
}

export function projectQoderAccount(
  usage: unknown,
  identity: unknown,
): HarnessAccountSnapshot | null {
  const data = record(usage);
  const account = record(identity);
  const quota = record(data.userQuota);
  const nativePercent = quota.percentage ?? data.totalUsagePercentage;
  const usedPercent = bucketPercent(nativePercent, quota.used, quota.total);
  if (usedPercent === undefined) return null;
  const resetsAt = normalizeResetAt(data.expiresAt ?? quota.resetsAt);
  const productUsage = projectProductUsage(data);
  const result = harnessAccountSnapshotSchema.safeParse({
    ...(typeof account.email === "string" && account.email ? { email: account.email } : {}),
    ...(typeof account.subscriptionType === "string" && account.subscriptionType
      ? { plan: account.subscriptionType }
      : typeof data.userType === "string"
        ? { plan: data.userType }
        : {}),
    credits: {
      usedPercent,
      periodType: "unknown",
      label: "Plan credits",
      ...(resetsAt ? { resetsAt } : {}),
      ...(productUsage.length > 0 ? { productUsage } : {}),
      ...creditAmount(quota.used, quota.total, quota.unit),
    },
  });
  return result.success ? result.data : null;
}

export function extractQoderNativeAuth(
  usage: unknown,
  identity: unknown,
): QoderNativeAuthInfo | null {
  const data = record(usage);
  const account = record(identity);
  const email = nonEmptyString(account.email);
  const plan = nonEmptyString(account.subscriptionType) ?? nonEmptyString(data.userType);
  const hasIdentity = Boolean(
    email ||
    nonEmptyString(account.userId) ||
    nonEmptyString(account.name) ||
    nonEmptyString(account.subscriptionType),
  );
  const hasQuota = projectQoderAccount(usage, identity) !== null;
  if (!hasIdentity && !hasQuota) return null;
  return {
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
  };
}
