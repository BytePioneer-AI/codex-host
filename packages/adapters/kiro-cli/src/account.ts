import {
  harnessAccountSnapshotSchema,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";
import type { InspectHarnessAccountInput } from "@codexhost/harness-adapter";

import { KiroTransportError } from "./acp-transport.js";

const DEFAULT_COOLDOWN_MS = 60_000;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function normalizeResetAt(value: unknown): string | undefined {
  const raw = nonEmptyString(value);
  if (!raw) return undefined;
  if (DATE_ONLY_PATTERN.test(raw)) return `${raw}T00:00:00.000Z`;
  return raw;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function breakdownPercent(entry: Record<string, unknown>): number | undefined {
  if (typeof entry.percentage === "number" && Number.isFinite(entry.percentage)) {
    return clampPercent(entry.percentage);
  }
  const used = nonNegativeNumber(entry.used);
  const limit = nonNegativeNumber(entry.limit);
  if (used !== undefined && limit !== undefined && limit > 0) {
    return clampPercent(Math.round((used / limit) * 1000) / 10);
  }
  return undefined;
}

function breakdownUnit(entry: Record<string, unknown>): string | undefined {
  const resourceType = nonEmptyString(entry.resourceType)?.toLowerCase();
  if (resourceType === "credit" || resourceType === "credits") return "credits";
  const displayName = nonEmptyString(entry.displayName);
  if (displayName && displayName.length <= 32) return displayName.toLowerCase();
  return resourceType && resourceType.length <= 32 ? resourceType : undefined;
}

/**
 * Projects a `_kiro/account/getUsage` response into the public
 * `HarnessAccountSnapshot` contract. Returns `null` when the payload lacks a
 * reportable percentage quota.
 */
export function projectKiroAccountUsage(
  response: unknown,
  profile?: { email?: string | undefined },
): HarnessAccountSnapshot | null {
  if (!isRecord(response) || response.success === false) return null;
  const data = isRecord(response.data) ? response.data : response;
  if (!Array.isArray(data.usageBreakdowns)) return null;

  const breakdowns = data.usageBreakdowns.filter(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && entry.hasLimit !== false && breakdownPercent(entry) !== undefined,
  );
  if (breakdowns.length === 0) return null;

  const primary =
    breakdowns.find((entry) => nonEmptyString(entry.resourceType)?.toUpperCase() === "CREDIT") ??
    breakdowns[0]!;

  const primaryPercent = breakdownPercent(primary);
  if (primaryPercent === undefined) return null;

  const resetsAt = normalizeResetAt(data.billingCycleReset);
  const periodType: AccountCreditsSnapshot["periodType"] = resetsAt ? "monthly" : "unknown";
  const primaryLabel =
    nonEmptyString(primary.displayName) ?? nonEmptyString(primary.resourceType) ?? "Credits";
  const primaryUsed = nonNegativeNumber(primary.used);
  const primaryLimit = nonNegativeNumber(primary.limit);
  const primaryUnit = breakdownUnit(primary);

  const others = breakdowns
    .filter((entry) => entry !== primary)
    .flatMap((entry) => {
      const usagePercent = breakdownPercent(entry);
      if (usagePercent === undefined) return [];
      const product =
        nonEmptyString(entry.displayName) ?? nonEmptyString(entry.resourceType) ?? "Usage";
      const used = nonNegativeNumber(entry.used);
      const limit = nonNegativeNumber(entry.limit);
      const unit = breakdownUnit(entry);
      return [
        {
          product,
          periodType,
          ...(used !== undefined ? { used } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(unit ? { unit } : {}),
          usagePercent,
          ...(resetsAt ? { resetsAt } : {}),
        },
      ];
    });

  const isCreditPrimary = nonEmptyString(primary.resourceType)?.toUpperCase() === "CREDIT";
  const credits: AccountCreditsSnapshot = {
    ...(primaryUsed !== undefined ? { used: primaryUsed } : {}),
    ...(primaryLimit !== undefined ? { limit: primaryLimit } : {}),
    ...(primaryUnit ? { unit: primaryUnit } : {}),
    label: primaryLabel,
    ...(isCreditPrimary
      ? { localizations: { es: { label: "Créditos" }, "zh-CN": { label: "积分" } } }
      : {}),
    usedPercent: primaryPercent,
    periodType,
    ...(resetsAt ? { resetsAt } : {}),
    ...(others.length > 0 ? { productUsage: others } : {}),
  };

  const plan = nonEmptyString(data.planName);
  const email = nonEmptyString(profile?.email);
  const parsed = harnessAccountSnapshotSchema.safeParse({
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
    credits,
  });
  return parsed.success ? parsed.data : null;
}

export interface KiroAccountQuotaOptions {
  queryUsage: () => Promise<unknown>;
  readProfile?: (() => Promise<{ email?: string | undefined }>) | undefined;
  now?: (() => number) | undefined;
  cooldownMs?: number | undefined;
}

/**
 * Owns cached account credits and session-free `_kiro/account/getUsage`
 * telemetry for one KiroAdapter instance.
 */
export class KiroAccountQuota {
  readonly #options: KiroAccountQuotaOptions;
  readonly #now: () => number;
  readonly #cooldownMs: number;
  #snapshot: HarnessAccountSnapshot | null = null;
  #fetchedAt = Number.NEGATIVE_INFINITY;
  #inFlight: Promise<HarnessAccountSnapshot | null> | undefined;
  readonly #inFlightTasks = new Set<Promise<unknown>>();
  #generation = 0;
  #closed = false;

  constructor(options: KiroAccountQuotaOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  }

  invalidate(): void {
    this.#generation += 1;
    this.#snapshot = null;
    this.#fetchedAt = Number.NEGATIVE_INFINITY;
    this.#inFlight = undefined;
  }

  credits(): AccountCreditsSnapshot | null {
    if (this.#closed || !this.#snapshot?.credits) return null;
    return structuredClone(this.#snapshot.credits);
  }

  async inspect(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot | null> {
    if (this.#closed) return null;
    const force = input?.refresh === true;
    if (!force && this.#snapshot && this.#now() - this.#fetchedAt < this.#cooldownMs) {
      return structuredClone(this.#snapshot);
    }
    if (!force && this.#inFlight) {
      return this.#inFlight.then((value) => (value ? structuredClone(value) : null));
    }
    if (force) {
      this.#generation += 1;
    }
    const generation = this.#generation;
    const flight = this.#fetch(generation, force).finally(() => {
      this.#inFlightTasks.delete(flight);
      if (this.#inFlight === flight) {
        this.#inFlight = undefined;
      }
    });
    this.#inFlight = flight;
    this.#inFlightTasks.add(flight);
    const result = await flight;
    return result ? structuredClone(result) : null;
  }

  async refreshCredits(): Promise<AccountCreditsSnapshot | null> {
    if (this.#closed) return null;
    try {
      await this.inspect({ refresh: false });
      return this.credits();
    } catch {
      return this.credits();
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#generation += 1;
    this.#snapshot = null;
    this.#fetchedAt = Number.NEGATIVE_INFINITY;
    this.#inFlight = undefined;
    const pending = [...this.#inFlightTasks];
    this.#inFlightTasks.clear();
    await Promise.allSettled(pending);
  }

  async #fetch(generation: number, force: boolean): Promise<HarnessAccountSnapshot | null> {
    if (this.#closed || generation !== this.#generation) return null;
    this.#fetchedAt = this.#now();
    try {
      const [usageResult, profileResult] = await Promise.allSettled([
        this.#options.queryUsage(),
        this.#options.readProfile?.().catch(() => ({})) ?? Promise.resolve({}),
      ]);
      if (this.#closed || generation !== this.#generation) return null;
      if (usageResult.status === "rejected") {
        throw usageResult.reason;
      }
      const rawUsage = usageResult.value;
      const profile = profileResult.status === "fulfilled" ? profileResult.value : {};
      const snapshot = projectKiroAccountUsage(rawUsage, profile);
      if (snapshot) {
        this.#snapshot = snapshot;
        return snapshot;
      }
      if (force) this.#snapshot = null;
      return force ? null : this.#snapshot;
    } catch (error) {
      if (this.#closed || generation !== this.#generation) return null;
      if (
        force ||
        (error instanceof KiroTransportError &&
          (error.kind === "authenticationRequired" || error.kind === "notInstalled"))
      ) {
        this.#snapshot = null;
        return null;
      }
      return this.#snapshot;
    }
  }
}
