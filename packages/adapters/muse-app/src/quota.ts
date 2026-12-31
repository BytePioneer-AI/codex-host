// SPDX-License-Identifier: LGPL-3.0-or-later
// Read-only Meta Muse (muse.ai) subscription quota client, React Flight decoder, and cache controller.

import { isDeepStrictEqual } from "node:util";

import type { InspectHarnessAccountInput } from "@codexhost/harness-adapter";
import {
  harnessAccountSnapshotSchema,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";

import { DEFAULT_MUSE_ORIGIN, type MuseFetch } from "./control-plane.js";
import type { MuseRiskGuard } from "./errors.js";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

export const DEFAULT_MUSE_QUOTA_COOLDOWN_MS = 300_000;
export const DEFAULT_MUSE_QUOTA_BACKOFF_MS: readonly number[] = [60_000, 300_000, 900_000];
export const DEFAULT_MUSE_QUOTA_TOTAL_TIMEOUT_MS = 9_500;
export const DEFAULT_MUSE_QUOTA_REQUEST_TIMEOUT_MS = 4_000;
export const DEFAULT_MUSE_QUOTA_DISCOVERY_BUDGET_MS = 6_000;
export const DEFAULT_MUSE_QUOTA_CHUNK_TIMEOUT_MS = 2_500;
export const MAX_MUSE_DISCOVERY_CHUNKS = 80;
export const MAX_MUSE_ACTION_CANDIDATES = 4;
const DISCOVERY_CHUNK_CONCURRENCY = 6;

const PLAN_USAGE_LOCALIZATIONS = {
  en: { label: "Plan usage" },
  "zh-CN": { label: "套餐额度" },
} as const;

const ADDITIONAL_TOKENS_LOCALIZATIONS = {
  en: { label: "Additional tokens" },
  "zh-CN": { label: "额外用量" },
} as const;

interface CachedActionEntry {
  readonly actionId: string;
  readonly deploymentId?: string | undefined;
}

/** Process-wide Next.js Server Action ID cache keyed by origin and deploymentId. */
const sharedActionIdCache = new Map<string, CachedActionEntry>();

function actionCacheKey(origin: string, deploymentId?: string): string {
  return `${origin}|${deploymentId ?? ""}`;
}

export function clearMuseActionIdCache(): void {
  sharedActionIdCache.clear();
}

export interface MuseSubscriptionTier {
  readonly tierId?: string | undefined;
  readonly name?: string | undefined;
  readonly tierCode?: string | undefined;
  readonly isPaid?: boolean | undefined;
  readonly rank?: number | undefined;
}

export interface MuseSubscriptionUsage {
  readonly state?: string | undefined;
  readonly percentUsed?: number | undefined;
  readonly resetsAt?: string | number | undefined;
  readonly quotaStatus?: string | undefined;
}

export interface MuseSubscriptionData {
  readonly tier?: MuseSubscriptionTier | undefined;
  readonly usage?: MuseSubscriptionUsage | undefined;
  readonly statusSubtitle?: string | undefined;
  readonly usageRowLabel?: string | undefined;
  readonly topupBalance?: number | undefined;
  readonly topupTotal?: number | undefined;
}

export interface MuseQuotaSlotSummary {
  readonly slotId: string;
  readonly email?: string | undefined;
  readonly label?: string | undefined;
  readonly cookieHeader: string;
}

export interface MuseQuotaTimingOptions {
  readonly cooldownMs?: number | undefined;
  readonly backoffMs?: readonly number[] | undefined;
  readonly totalTimeoutMs?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly discoveryBudgetMs?: number | undefined;
  readonly chunkTimeoutMs?: number | undefined;
  readonly maxDiscoveryChunks?: number | undefined;
  readonly maxCandidateProbes?: number | undefined;
  readonly initialActionId?: string | undefined;
}

export interface MuseQuotaControllerOptions extends MuseQuotaTimingOptions {
  readonly origin?: string | undefined;
  readonly fetch?: MuseFetch | undefined;
  readonly userAgent?: string | undefined;
  readonly riskGuard: MuseRiskGuard;
  readonly getActiveSlotSummary: () => Promise<MuseQuotaSlotSummary | null>;
  readonly tryDiscoverPassiveCredential?: (() => Promise<unknown>) | undefined;
  readonly recordActiveSlotCredits?:
    | ((
        slotId: string,
        data: { credits: AccountCreditsSnapshot; plan?: string | undefined; observedAt?: string },
      ) => Promise<void>)
    | undefined;
  readonly notifyCreditsChanged?: (() => void) | undefined;
  readonly now?: (() => Date) | undefined;
}

// ---------------------------------------------------------------------------
// React Flight / RSC decoder & subscription extractor (pure functions)
// ---------------------------------------------------------------------------

/** Extracts and concatenates all `self.__next_f.push([1, "..."])` payloads from HTML. */
export function extractNextFlightPayloadsFromHtml(html: string): string {
  const chunks: string[] = [];
  const marker = "self.__next_f.push(";
  let searchFrom = 0;

  while (searchFrom < html.length) {
    const start = html.indexOf(marker, searchFrom);
    if (start < 0) break;
    let cursor = start + marker.length;
    while (cursor < html.length && /\s/u.test(html[cursor]!)) cursor += 1;
    if (html[cursor] !== "[") {
      searchFrom = cursor + 1;
      continue;
    }
    cursor += 1;
    while (cursor < html.length && /\s/u.test(html[cursor]!)) cursor += 1;
    // Expect numeric channel tag followed by comma, then JSON string literal.
    let digitEnd = cursor;
    while (digitEnd < html.length && /[0-9]/u.test(html[digitEnd]!)) digitEnd += 1;
    if (digitEnd === cursor) {
      searchFrom = cursor + 1;
      continue;
    }
    cursor = digitEnd;
    while (cursor < html.length && /\s/u.test(html[cursor]!)) cursor += 1;
    if (html[cursor] !== ",") {
      searchFrom = cursor + 1;
      continue;
    }
    cursor += 1;
    while (cursor < html.length && /\s/u.test(html[cursor]!)) cursor += 1;
    if (html[cursor] !== '"') {
      searchFrom = cursor + 1;
      continue;
    }
    // Scan JSON string literal respecting backslash escapes.
    const strStart = cursor;
    cursor += 1;
    let escaped = false;
    while (cursor < html.length) {
      const ch = html[cursor]!;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        break;
      }
      cursor += 1;
    }
    if (cursor < html.length && html[cursor] === '"') {
      const rawLiteral = html.slice(strStart, cursor + 1);
      try {
        const decoded = JSON.parse(rawLiteral);
        if (typeof decoded === "string") chunks.push(decoded);
      } catch {
        // Skip malformed inline script string literals.
      }
      searchFrom = cursor + 1;
    } else {
      break;
    }
  }

  return chunks.join("");
}

/** Parses React Flight rows (`<hexId>:<json>` and `<hexId>:T<hexLen>,<utf8>`) and resolves `$n`, `$D`, `$@<id>`, `$<id>` values. */
export function decodeReactFlight(raw: string): Map<string, unknown> {
  const rawRows = parseRawFlightRows(raw);
  const resolved = new Map<string, unknown>();
  const visiting = new Set<string>();

  const resolveRow = (id: string): unknown => {
    if (resolved.has(id)) return resolved.get(id);
    if (!rawRows.has(id) || visiting.has(id)) return undefined;
    visiting.add(id);
    const value = resolveValue(rawRows.get(id));
    visiting.delete(id);
    resolved.set(id, value);
    return value;
  };

  const resolveRefPath = (refBody: string): unknown => {
    const colonIdx = refBody.indexOf(":");
    const rowId = colonIdx >= 0 ? refBody.slice(0, colonIdx) : refBody;
    if (!/^[0-9a-f]+$/iu.test(rowId) || !rawRows.has(rowId)) return undefined;
    let current = resolveRow(rowId);
    if (colonIdx < 0) return current;
    const segments = refBody.slice(colonIdx + 1).split(":");
    for (const segment of segments) {
      if (current === null || current === undefined || typeof current !== "object") {
        return undefined;
      }
      current = (current as Record<string, unknown>)[segment];
    }
    return current;
  };

  const resolveValue = (value: unknown): unknown => {
    if (typeof value === "string") {
      return decodeFlightString(value, resolveRefPath);
    }
    if (Array.isArray(value)) {
      return value.map((item) => resolveValue(item));
    }
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        out[key] = resolveValue(entry);
      }
      return out;
    }
    return value;
  };

  for (const id of rawRows.keys()) {
    resolveRow(id);
  }
  return resolved;
}

function parseRawFlightRows(raw: string): Map<string, unknown> {
  const rows = new Map<string, unknown>();
  const buf = Buffer.from(raw, "utf8");
  let offset = 0;

  while (offset < buf.length) {
    while (offset < buf.length && (buf[offset] === 0x0a || buf[offset] === 0x0d)) {
      offset += 1;
    }
    if (offset >= buf.length) break;

    let lineEnd = buf.indexOf(0x0a, offset);
    if (lineEnd < 0) lineEnd = buf.length;
    const colonIdx = buf.indexOf(0x3a, offset);
    if (colonIdx < 0 || colonIdx > lineEnd) {
      offset = lineEnd + 1;
      continue;
    }

    const id = buf.subarray(offset, colonIdx).toString("utf8").trim();
    if (!/^[0-9a-f]+$/iu.test(id)) {
      offset = lineEnd + 1;
      continue;
    }

    const valStart = colonIdx + 1;
    if (valStart < buf.length && buf[valStart] === 0x54) {
      // Text chunk row: `<id>:T<hexByteLength>,<utf8 bytes>`
      const commaIdx = buf.indexOf(0x2c, valStart + 1);
      if (commaIdx > valStart + 1 && commaIdx <= lineEnd) {
        const lenHex = buf.subarray(valStart + 1, commaIdx).toString("utf8");
        if (/^[0-9a-f]+$/iu.test(lenHex)) {
          const byteLen = Number.parseInt(lenHex, 16);
          const textStart = commaIdx + 1;
          if (Number.isSafeInteger(byteLen) && byteLen >= 0 && textStart + byteLen <= buf.length) {
            rows.set(id, buf.subarray(textStart, textStart + byteLen).toString("utf8"));
            offset = textStart + byteLen;
            continue;
          }
        }
      }
    }

    const trimmedEnd = lineEnd > valStart && buf[lineEnd - 1] === 0x0d ? lineEnd - 1 : lineEnd;
    const payload = buf.subarray(valStart, trimmedEnd).toString("utf8");
    offset = lineEnd + 1;

    if (!payload) continue;
    const firstChar = payload[0]!;
    if (
      firstChar === "{" ||
      firstChar === "[" ||
      firstChar === '"' ||
      firstChar === "-" ||
      (firstChar >= "0" && firstChar <= "9") ||
      payload === "true" ||
      payload === "false" ||
      payload === "null"
    ) {
      try {
        rows.set(id, JSON.parse(payload));
      } catch {
        // Ignore non-JSON or truncated lines.
      }
    }
  }

  return rows;
}

function decodeFlightString(value: string, resolveRefPath: (refBody: string) => unknown): unknown {
  if (!value.startsWith("$") || value.length < 2) return value;
  if (value.startsWith("$$")) return value.slice(1);
  if (value === "$undefined") return undefined;
  if (value === "$NaN") return Number.NaN;
  if (value === "$Infinity") return Number.POSITIVE_INFINITY;
  if (value === "$-Infinity") return Number.NEGATIVE_INFINITY;
  if (value === "$-0") return -0;

  const tag = value[1]!;
  // BigInt encoding: `$n12345` or `$n-42`
  if (tag === "n") {
    const digits = value.slice(2);
    if (/^-?\d+$/u.test(digits)) {
      const asNum = Number(digits);
      if (Number.isFinite(asNum)) return asNum;
      return digits;
    }
    return value;
  }

  // Date encoding: `$D2026-12-31T00:00:00.000Z`
  if (tag === "D") {
    const datePart = value.slice(2);
    if (datePart.length > 0 && !Number.isNaN(Date.parse(datePart))) {
      return new Date(Date.parse(datePart)).toISOString();
    }
    return datePart || value;
  }

  // Promise or lazy chunk reference: `$@<hexId>` or `$L<hexId>`
  if (tag === "@" || tag === "L") {
    const refBody = value.slice(2);
    const resolved = resolveRefPath(refBody);
    return resolved !== undefined ? resolved : value;
  }

  // Direct chunk reference: `$<hexId>` or `$<hexId>:<path>`
  const directBody = value.slice(1);
  const directResolved = resolveRefPath(directBody);
  if (directResolved !== undefined) return directResolved;

  return value;
}

/** Extracts a Meta Muse `subscription` payload from a React Flight response, RSC stream, HTML page, or plain JSON. */
export function extractMuseSubscriptionFromFlight(raw: string): MuseSubscriptionData | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Try direct JSON first for simple payloads.
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      const found = findSubscriptionObject(parsed);
      if (found) return found;
    } catch {
      // Not plain JSON; proceed with Flight parsing.
    }
  }

  const flightInput = trimmed.includes("self.__next_f.push(")
    ? extractNextFlightPayloadsFromHtml(trimmed)
    : trimmed;
  if (!flightInput.trim()) return null;

  const rows = decodeReactFlight(flightInput);
  if (rows.size === 0) return null;

  // Search row "0" first since Next.js Server Action return values anchor at row 0.
  if (rows.has("0")) {
    const fromRoot = findSubscriptionObject(rows.get("0"));
    if (fromRoot) return fromRoot;
  }
  for (const [id, value] of rows) {
    if (id === "0") continue;
    const found = findSubscriptionObject(value);
    if (found) return found;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const normalized = trimmed.startsWith("$n") ? trimmed.slice(2) : trimmed;
    if (/^-?\d+(?:\.\d+)?$/u.test(normalized)) {
      const num = Number(normalized);
      if (Number.isFinite(num)) return num;
    }
  }
  return undefined;
}

function parseNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseSubscriptionRecord(candidate: unknown): MuseSubscriptionData | null {
  const record = asRecord(candidate);
  if (!record) return null;

  const tierRec = asRecord(record.tier);
  const usageRec = asRecord(record.usage);
  const topupBalance = parseFiniteNumber(record.topupBalance);
  const topupTotal = parseFiniteNumber(record.topupTotal);
  const statusSubtitle = parseNonEmptyString(record.statusSubtitle);
  const usageRowLabel = parseNonEmptyString(record.usageRowLabel);

  const hasTier = Boolean(
    tierRec &&
    (parseNonEmptyString(tierRec.tierId) ||
      parseNonEmptyString(tierRec.name) ||
      parseNonEmptyString(tierRec.tierCode)),
  );
  const hasUsage = Boolean(
    usageRec &&
    (parseNonEmptyString(usageRec.state) ||
      parseFiniteNumber(usageRec.percentUsed) !== undefined ||
      parseNonEmptyString(usageRec.quotaStatus)),
  );
  const hasTopup = topupTotal !== undefined || topupBalance !== undefined;

  if (!hasTier && !hasUsage && !hasTopup) return null;

  const tier: MuseSubscriptionTier | undefined = tierRec
    ? {
        ...(parseNonEmptyString(tierRec.tierId)
          ? { tierId: parseNonEmptyString(tierRec.tierId) }
          : {}),
        ...(parseNonEmptyString(tierRec.name) ? { name: parseNonEmptyString(tierRec.name) } : {}),
        ...(parseNonEmptyString(tierRec.tierCode)
          ? { tierCode: parseNonEmptyString(tierRec.tierCode) }
          : {}),
        ...(typeof tierRec.isPaid === "boolean" ? { isPaid: tierRec.isPaid } : {}),
        ...(parseFiniteNumber(tierRec.rank) !== undefined
          ? { rank: parseFiniteNumber(tierRec.rank) }
          : {}),
      }
    : undefined;

  const resetsAtRaw = usageRec?.resetsAt;
  const resetsAt =
    typeof resetsAtRaw === "number" && Number.isFinite(resetsAtRaw)
      ? resetsAtRaw
      : parseNonEmptyString(resetsAtRaw);

  const usage: MuseSubscriptionUsage | undefined = usageRec
    ? {
        ...(parseNonEmptyString(usageRec.state)
          ? { state: parseNonEmptyString(usageRec.state) }
          : {}),
        ...(parseFiniteNumber(usageRec.percentUsed) !== undefined
          ? { percentUsed: parseFiniteNumber(usageRec.percentUsed) }
          : {}),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(parseNonEmptyString(usageRec.quotaStatus)
          ? { quotaStatus: parseNonEmptyString(usageRec.quotaStatus) }
          : {}),
      }
    : undefined;

  return {
    ...(tier ? { tier } : {}),
    ...(usage ? { usage } : {}),
    ...(statusSubtitle ? { statusSubtitle } : {}),
    ...(usageRowLabel ? { usageRowLabel } : {}),
    ...(topupBalance !== undefined ? { topupBalance } : {}),
    ...(topupTotal !== undefined ? { topupTotal } : {}),
  };
}

function findSubscriptionObject(root: unknown): MuseSubscriptionData | null {
  const queue: unknown[] = [root];
  const seen = new Set<unknown>();
  let fallbackCandidate: MuseSubscriptionData | null = null;
  let steps = 0;

  while (queue.length > 0 && steps < 4_000) {
    steps += 1;
    const current = queue.shift();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);

    if (Array.isArray(current)) {
      for (const item of current) queue.push(item);
      continue;
    }

    const record = current as Record<string, unknown>;
    if ("subscription" in record) {
      const parsed = parseSubscriptionRecord(record.subscription);
      if (parsed) return parsed;
    }

    if (!fallbackCandidate && ("usage" in record || ("tier" in record && "topupTotal" in record))) {
      const parsed = parseSubscriptionRecord(record);
      if (parsed && (parsed.usage || parsed.topupTotal !== undefined)) {
        fallbackCandidate = parsed;
      }
    }

    for (const value of Object.values(record)) {
      if (value && typeof value === "object") queue.push(value);
    }
  }

  return fallbackCandidate;
}

// ---------------------------------------------------------------------------
// HTML / chunk discovery helpers (pure functions)
// ---------------------------------------------------------------------------

/** Extracts Vercel/Next deployment ID from HTML markup or asset query strings. */
export function extractMuseDeploymentIdFromHtml(html: string): string | undefined {
  const attrMatch = /data-dpl-id=["']([a-zA-Z0-9._-]{4,128})["']/iu.exec(html);
  if (attrMatch?.[1]) return attrMatch[1];
  const queryMatch = /\/_next\/static\/[^"'\s<>]*[?&]dpl=([a-zA-Z0-9._-]{4,128})/iu.exec(html);
  if (queryMatch?.[1]) return queryMatch[1];
  const jsonMatch = /"deploymentId"\s*:\s*"([a-zA-Z0-9._-]{4,128})"/u.exec(html);
  if (jsonMatch?.[1]) return jsonMatch[1];
  return undefined;
}

/** Extracts prioritized same-origin `/_next/static/...js` chunk URLs from HTML. */
export function extractMuseChunkUrlsFromHtml(
  html: string,
  origin: string,
  maxChunks = MAX_MUSE_DISCOVERY_CHUNKS,
): string[] {
  let normalizedOrigin: string;
  try {
    normalizedOrigin = new URL(origin).origin;
  } catch {
    return [];
  }

  const unescaped = html.replaceAll("\\/", "/");
  const pattern =
    /(?:https?:\/\/[^"'\s<>)]+)?(\/_next\/static\/[a-zA-Z0-9_./~%-]+\.js(?:\?[a-zA-Z0-9_=&.%-]*)?)/gu;
  const seen = new Set<string>();
  const highPriority: string[] = [];
  const mediumPriority: string[] = [];
  const lowPriority: string[] = [];

  for (const match of unescaped.matchAll(pattern)) {
    const rawUrl = match[0]!;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, normalizedOrigin);
    } catch {
      continue;
    }
    if (parsed.origin !== normalizedOrigin) continue;
    const href = parsed.toString();
    if (seen.has(href)) continue;
    seen.add(href);

    const lowerPath = parsed.pathname.toLowerCase();
    if (/(?:settings|usage|subscription|billing|account|plan)/u.test(lowerPath)) {
      highPriority.push(href);
    } else if (/(?:\/app\/|layout|page|main-app|webpack)/u.test(lowerPath)) {
      mediumPriority.push(href);
    } else {
      lowPriority.push(href);
    }
  }

  return [...highPriority, ...mediumPriority, ...lowPriority].slice(0, Math.max(0, maxChunks));
}

/** Extracts 40-42 hex Next.js Server Action IDs bound to `fetchSubscriptionAction` in a JS chunk. */
export function extractMuseActionCandidatesFromChunk(chunkSource: string): string[] {
  if (!chunkSource.includes("fetchSubscriptionAction")) return [];
  const candidates: string[] = [];
  const seen = new Set<string>();
  const pattern =
    /(?:createServerReference|registerServerReference)\)?\s*\(\s*(?:[^()]{0,120},\s*)?["']([0-9a-f]{40,42})["']\s*,[^()]{0,240}["']fetchSubscriptionAction["']\s*\)/giu;

  for (const match of chunkSource.matchAll(pattern)) {
    const id = match[1]?.toLowerCase();
    if (id && !seen.has(id)) {
      seen.add(id);
      candidates.push(id);
    }
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// Lossless subscription -> HarnessAccountSnapshot mapping (pure functions)
// ---------------------------------------------------------------------------

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.min(100, Math.max(0, value));
  return Math.round(clamped * 10) / 10;
}

function normalizeTierPlan(tier?: MuseSubscriptionTier): string | undefined {
  const direct = parseNonEmptyString(tier?.name);
  if (direct) return direct.slice(0, 128);
  const code = parseNonEmptyString(tier?.tierCode);
  if (!code) return undefined;
  const stripped = code.replace(/^(?:HATCH|MUSE)[_-]+/iu, "").trim();
  if (!stripped) return undefined;
  return stripped
    .split(/[\s_-]+/u)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1).toLowerCase())
    .join(" ")
    .slice(0, 128);
}

function normalizeResetsAt(raw: string | number | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return undefined;
    const ms = Math.abs(raw) < 1e12 ? raw * 1_000 : raw;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const stripped = trimmed.startsWith("$D")
    ? trimmed.slice(2)
    : trimmed.startsWith("$n")
      ? trimmed.slice(2)
      : trimmed;
  if (/^\d+(?:\.\d+)?$/u.test(stripped)) {
    return normalizeResetsAt(Number(stripped));
  }
  const parsed = Date.parse(stripped);
  if (Number.isNaN(parsed)) return undefined;
  return new Date(parsed).toISOString();
}

function inferPeriodType(statusSubtitle?: string): AccountCreditsSnapshot["periodType"] {
  if (!statusSubtitle) return "unknown";
  if (/\bweekly\b|每周/iu.test(statusSubtitle)) return "weekly";
  if (/\bmonthly\b|每月/iu.test(statusSubtitle)) return "monthly";
  if (/\bdaily\b|每日/iu.test(statusSubtitle)) return "daily";
  return "unknown";
}

function buildTopupProductUsage(
  subscription: MuseSubscriptionData,
): NonNullable<AccountCreditsSnapshot["productUsage"]>[number] | null {
  const total = subscription.topupTotal;
  const balance = subscription.topupBalance;
  if (
    typeof total !== "number" ||
    !Number.isFinite(total) ||
    total <= 0 ||
    typeof balance !== "number" ||
    !Number.isFinite(balance)
  ) {
    return null;
  }
  const remaining = Math.min(total, Math.max(0, balance));
  const usagePercent = clampPercent(((total - remaining) / total) * 100);
  // Dimensionless percentage only; never emit raw internal used/limit/unit numbers.
  return {
    product: "additional-tokens",
    periodType: "unknown",
    usagePercent,
    localizations: { ...ADDITIONAL_TOKENS_LOCALIZATIONS },
  };
}

/**
 * Projects a Meta Muse subscription response onto `HarnessAccountSnapshot` without
 * fabricating percentages, currency balances, or unverified period types.
 */
export function mapMuseSubscriptionToAccountSnapshot(
  subscription: MuseSubscriptionData,
  identity?: { email?: string | undefined; label?: string | undefined },
): HarnessAccountSnapshot | null {
  const state = subscription.usage?.state?.trim().toUpperCase();
  const periodType = inferPeriodType(subscription.statusSubtitle);
  const resetsAt = normalizeResetsAt(subscription.usage?.resetsAt);
  const topupEntry = buildTopupProductUsage(subscription);

  let credits: AccountCreditsSnapshot | null = null;

  if (state === "METERED") {
    const percentUsed = subscription.usage?.percentUsed;
    if (typeof percentUsed === "number" && Number.isFinite(percentUsed)) {
      credits = {
        periodType,
        usedPercent: clampPercent(percentUsed),
        ...(resetsAt ? { resetsAt } : {}),
        localizations: { ...PLAN_USAGE_LOCALIZATIONS },
        ...(topupEntry ? { productUsage: [topupEntry] } : {}),
      };
    }
  } else if (state === "UNLIMITED") {
    credits = {
      periodType,
      creditBalance: { unlimited: true },
      localizations: { ...PLAN_USAGE_LOCALIZATIONS },
      ...(topupEntry ? { productUsage: [topupEntry] } : {}),
    };
  } else if (topupEntry) {
    // Primary plan state is UNKNOWN, but a valid top-up pool exists; surface its
    // dimensionless usage without forging a plan percentage.
    credits = {
      periodType: "unknown",
      usedPercent: topupEntry.usagePercent,
      localizations: { ...ADDITIONAL_TOKENS_LOCALIZATIONS },
    };
  }

  if (!credits) return null;

  const email = parseNonEmptyString(identity?.email)?.slice(0, 320);
  const label = parseNonEmptyString(identity?.label)?.slice(0, 256);
  const plan = normalizeTierPlan(subscription.tier);

  const parsed = harnessAccountSnapshotSchema.safeParse({
    ...(email ? { email } : {}),
    ...(label ? { label } : {}),
    ...(plan ? { plan } : {}),
    credits,
  });
  return parsed.success ? parsed.data : null;
}

// ---------------------------------------------------------------------------
// Quota HTTP probing & controller
// ---------------------------------------------------------------------------

type ProbeOutcome =
  | { readonly kind: "ok"; readonly subscription: MuseSubscriptionData }
  | { readonly kind: "signed_out" }
  | { readonly kind: "rate_limited" }
  | { readonly kind: "unavailable" };

function isLoggedOutResponse(response: Response): boolean {
  if (response.status === 401) return true;
  const location = response.headers.get("location") ?? "";
  const nextRedirect = response.headers.get("x-nextjs-redirect") ?? "";
  const matchedPath = response.headers.get("x-matched-path") ?? "";
  const url = response.url ?? "";
  return (
    /\/oidc\/logged-out/iu.test(url) ||
    /\/oidc\/logged-out/iu.test(location) ||
    /\/oidc\/logged-out/iu.test(nextRedirect) ||
    /\/oidc\/logged-out/iu.test(matchedPath)
  );
}

function isActionNotFoundResponse(response: Response): boolean {
  if (response.status === 404) return true;
  return response.headers.has("x-nextjs-action-not-found");
}

function createDeadlineSignal(
  parentSignal: AbortSignal,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
    return { signal: controller.signal, cleanup: () => undefined };
  }
  parentSignal.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new Error("Meta Muse quota request timed out"));
  }, timeoutMs);
  timer.unref();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}

/** Coordinates read-only Meta Muse quota fetches, single-flight deduplication, cooldown/backoff, and risk isolation. */
export class MuseQuotaController {
  readonly #origin: string;
  readonly #fetch: MuseFetch;
  readonly #userAgent: string;
  readonly #riskGuard: MuseRiskGuard;
  readonly #getActiveSlotSummary: () => Promise<MuseQuotaSlotSummary | null>;
  readonly #tryDiscoverPassiveCredential?: (() => Promise<unknown>) | undefined;
  readonly #recordActiveSlotCredits?:
    | ((
        slotId: string,
        data: { credits: AccountCreditsSnapshot; plan?: string | undefined; observedAt?: string },
      ) => Promise<void>)
    | undefined;
  readonly #notifyCreditsChanged?: (() => void) | undefined;
  readonly #now: () => Date;
  readonly #cooldownMs: number;
  readonly #backoffMs: readonly number[];
  readonly #totalTimeoutMs: number;
  readonly #requestTimeoutMs: number;
  readonly #discoveryBudgetMs: number;
  readonly #chunkTimeoutMs: number;
  readonly #maxDiscoveryChunks: number;
  readonly #maxCandidateProbes: number;
  readonly #initialActionId?: string | undefined;

  readonly #closeAbort = new AbortController();
  readonly #activeFlightAborts = new Set<AbortController>();
  readonly #flights = new Map<string, Promise<HarnessAccountSnapshot | null>>();

  #cachedSnapshot: HarnessAccountSnapshot | null = null;
  #cachedSlotId: string | null = null;
  #cooldownUntil = 0;
  #backoffUntil = 0;
  #consecutiveFailures = 0;
  #generation = 0;
  #cacheVersion = 0;
  #closed = false;

  constructor(options: MuseQuotaControllerOptions) {
    this.#origin = (options.origin ?? DEFAULT_MUSE_ORIGIN).replace(/\/+$/u, "");
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.#riskGuard = options.riskGuard;
    this.#getActiveSlotSummary = options.getActiveSlotSummary;
    this.#tryDiscoverPassiveCredential = options.tryDiscoverPassiveCredential;
    this.#recordActiveSlotCredits = options.recordActiveSlotCredits;
    this.#notifyCreditsChanged = options.notifyCreditsChanged;
    this.#now = options.now ?? (() => new Date());
    this.#cooldownMs = options.cooldownMs ?? DEFAULT_MUSE_QUOTA_COOLDOWN_MS;
    this.#backoffMs = options.backoffMs?.length ? options.backoffMs : DEFAULT_MUSE_QUOTA_BACKOFF_MS;
    this.#totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_MUSE_QUOTA_TOTAL_TIMEOUT_MS;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_MUSE_QUOTA_REQUEST_TIMEOUT_MS;
    this.#discoveryBudgetMs = options.discoveryBudgetMs ?? DEFAULT_MUSE_QUOTA_DISCOVERY_BUDGET_MS;
    this.#chunkTimeoutMs = options.chunkTimeoutMs ?? DEFAULT_MUSE_QUOTA_CHUNK_TIMEOUT_MS;
    this.#maxDiscoveryChunks = options.maxDiscoveryChunks ?? MAX_MUSE_DISCOVERY_CHUNKS;
    this.#maxCandidateProbes = options.maxCandidateProbes ?? MAX_MUSE_ACTION_CANDIDATES;
    this.#initialActionId = options.initialActionId?.trim().toLowerCase() || undefined;
  }

  get cacheVersion(): number {
    return this.#cacheVersion;
  }

  /** Synchronous, I/O-free read of the active slot's cached credits snapshot. */
  credits(): AccountCreditsSnapshot | null {
    if (this.#closed || this.#riskGuard.riskState) return null;
    return this.#cachedSnapshot?.credits ?? null;
  }

  /** Drops in-memory quota state, aborts in-flight probes, and bumps the cache version. */
  invalidate(): void {
    this.#cachedSnapshot = null;
    this.#cachedSlotId = null;
    this.#cooldownUntil = 0;
    this.#backoffUntil = 0;
    this.#consecutiveFailures = 0;
    this.#generation += 1;
    this.#cacheVersion += 1;
    this.#flights.clear();
    for (const abort of this.#activeFlightAborts) {
      abort.abort(new Error("Meta Muse quota cache invalidated"));
    }
    this.#activeFlightAborts.clear();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#closeAbort.abort(new Error("Meta Muse adapter closed"));
    this.invalidate();
  }

  async inspectAccount(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot | null> {
    if (this.#closed || this.#riskGuard.riskState) return null;
    const forceRefresh = input?.refresh === true;
    const allowCredentialRefresh = input?.allowCredentialRefresh !== false;
    return this.#runQuery({ forceRefresh, allowCredentialRefresh });
  }

  async refreshCredits(): Promise<AccountCreditsSnapshot | null> {
    if (this.#closed || this.#riskGuard.riskState) return null;
    const snapshot = await this.#runQuery({
      forceRefresh: false,
      allowCredentialRefresh: false,
    });
    return snapshot?.credits ?? null;
  }

  #runQuery(options: {
    forceRefresh: boolean;
    allowCredentialRefresh: boolean;
  }): Promise<HarnessAccountSnapshot | null> {
    const flightKey = `${options.allowCredentialRefresh ? "cred" : "readonly"}:${options.forceRefresh ? "force" : "passive"}`;
    const existing = this.#flights.get(flightKey);
    if (existing) return existing;

    if (!options.forceRefresh) {
      const forceFlight = this.#flights.get(
        `${options.allowCredentialRefresh ? "cred" : "readonly"}:force`,
      );
      if (forceFlight) return forceFlight;
    }

    const task = this.#executeQuery(options).finally(() => {
      if (this.#flights.get(flightKey) === task) {
        this.#flights.delete(flightKey);
      }
    });
    this.#flights.set(flightKey, task);
    return task;
  }

  async #executeQuery(options: {
    forceRefresh: boolean;
    allowCredentialRefresh: boolean;
  }): Promise<HarnessAccountSnapshot | null> {
    if (this.#closed || this.#riskGuard.riskState) return null;
    const generation = this.#generation;

    let slot = await this.#getActiveSlotSummary();
    if (!slot && options.allowCredentialRefresh && this.#tryDiscoverPassiveCredential) {
      const discovered = await this.#tryDiscoverPassiveCredential().catch(() => undefined);
      if (this.#closed || this.#riskGuard.riskState) {
        return null;
      }
      if (generation !== this.#generation) {
        if (!discovered) return null;
        return this.#runQuery({
          forceRefresh: options.forceRefresh,
          allowCredentialRefresh: false,
        });
      }
      slot = await this.#getActiveSlotSummary();
    }
    if (!slot) {
      this.#clearMemoryCacheIfPresent();
      return null;
    }

    const nowMs = this.#now().getTime();
    const sameSlotCached = this.#cachedSlotId === slot.slotId ? this.#cachedSnapshot : null;
    if (!options.forceRefresh) {
      if (sameSlotCached && nowMs < this.#cooldownUntil) {
        return sameSlotCached;
      }
      if (nowMs < this.#backoffUntil) {
        return sameSlotCached;
      }
    }

    const flightAbort = new AbortController();
    this.#activeFlightAborts.add(flightAbort);
    const totalBudget = createDeadlineSignal(this.#closeAbort.signal, this.#totalTimeoutMs);
    const onFlightAbort = () => flightAbort.abort(totalBudget.signal.reason);
    totalBudget.signal.addEventListener("abort", onFlightAbort, { once: true });

    try {
      const outcome = await this.#probeSubscription(slot.cookieHeader, flightAbort.signal);
      if (this.#closed || generation !== this.#generation || this.#riskGuard.riskState) {
        return null;
      }

      if (outcome.kind === "signed_out") {
        this.#clearMemoryCacheIfPresent();
        this.#recordBackoff(this.#now().getTime());
        this.#cacheVersion += 1;
        return null;
      }

      if (outcome.kind === "ok") {
        const snapshot = mapMuseSubscriptionToAccountSnapshot(outcome.subscription, {
          email: slot.email,
          label: slot.label,
        });
        const completedAt = this.#now();

        if (!snapshot) {
          this.#clearMemoryCacheIfPresent();
          this.#consecutiveFailures = 0;
          this.#backoffUntil = completedAt.getTime() + this.#cooldownMs;
          return null;
        }

        this.#consecutiveFailures = 0;
        this.#backoffUntil = 0;
        this.#cooldownUntil = completedAt.getTime() + this.#cooldownMs;

        const previousCredits =
          this.#cachedSlotId === slot.slotId ? this.#cachedSnapshot?.credits : null;
        const changed = !isDeepStrictEqual(previousCredits ?? null, snapshot.credits ?? null);
        this.#cachedSnapshot = snapshot;
        this.#cachedSlotId = slot.slotId;

        if (snapshot.credits && this.#recordActiveSlotCredits) {
          await this.#recordActiveSlotCredits(slot.slotId, {
            credits: snapshot.credits,
            ...(snapshot.plan ? { plan: snapshot.plan } : {}),
            observedAt: completedAt.toISOString(),
          }).catch(() => undefined);
        }
        if (changed && generation === this.#generation && !this.#closed) {
          this.#notifyCreditsChanged?.();
        }
        return snapshot;
      }

      // Transient error or rate limit: apply exponential backoff without tripping riskGuard.
      this.#recordBackoff(this.#now().getTime());
      return sameSlotCached;
    } catch {
      if (!this.#closed && generation === this.#generation) {
        this.#recordBackoff(this.#now().getTime());
      }
      return sameSlotCached;
    } finally {
      totalBudget.cleanup();
      totalBudget.signal.removeEventListener("abort", onFlightAbort);
      this.#activeFlightAborts.delete(flightAbort);
    }
  }

  #clearMemoryCacheIfPresent(): void {
    const hadCredits = Boolean(this.#cachedSnapshot?.credits);
    this.#cachedSnapshot = null;
    this.#cachedSlotId = null;
    this.#cooldownUntil = 0;
    if (hadCredits && !this.#closed) {
      this.#notifyCreditsChanged?.();
    }
  }

  #recordBackoff(nowMs: number): void {
    const idx = Math.min(this.#consecutiveFailures, this.#backoffMs.length - 1);
    const waitMs = this.#backoffMs[idx] ?? 60_000;
    this.#consecutiveFailures += 1;
    this.#backoffUntil = nowMs + waitMs;
  }

  async #probeSubscription(cookieHeader: string, signal: AbortSignal): Promise<ProbeOutcome> {
    const triedActionIds = new Set<string>();

    // Fast path: reuse cached Action ID (or configured initial Action ID) in 1 POST.
    const cached = sharedActionIdCache.get(actionCacheKey(this.#origin));
    const fastActionId = cached?.actionId ?? this.#initialActionId;
    const fastDeploymentId = cached?.deploymentId;

    if (fastActionId) {
      triedActionIds.add(fastActionId);
      const fastResult = await this.#invokeFetchSubscriptionAction(
        cookieHeader,
        fastActionId,
        fastDeploymentId,
        signal,
      );
      if (
        fastResult.kind === "ok" ||
        fastResult.kind === "signed_out" ||
        fastResult.kind === "rate_limited"
      ) {
        if (fastResult.kind === "ok") {
          this.#storeCachedAction(fastActionId, fastDeploymentId);
        }
        return fastResult;
      }
      // Cache miss / 404 / non-subscription body -> evict stale cache immediately.
      this.#evictCachedAction(fastDeploymentId);
    }

    // Bounded dynamic discovery: fetch HTML with cookies -> scan JS chunks ANONYMOUSLY.
    const discovered = await this.#discoverActionCandidates(cookieHeader, signal);
    if (discovered.kind === "signed_out" || discovered.kind === "rate_limited") {
      return discovered;
    }

    // If deploymentId revealed an already-cached Action ID we haven't tried, test it first.
    const candidateQueue: string[] = [];
    if (discovered.deploymentId) {
      const byDeploy = sharedActionIdCache.get(
        actionCacheKey(this.#origin, discovered.deploymentId),
      );
      if (byDeploy?.actionId && !triedActionIds.has(byDeploy.actionId)) {
        candidateQueue.push(byDeploy.actionId);
      }
    }
    for (const id of discovered.candidates) {
      if (!triedActionIds.has(id) && !candidateQueue.includes(id)) {
        candidateQueue.push(id);
      }
    }

    const toProbe = candidateQueue.slice(0, this.#maxCandidateProbes);
    for (const actionId of toProbe) {
      if (signal.aborted) return { kind: "unavailable" };
      triedActionIds.add(actionId);
      const probe = await this.#invokeFetchSubscriptionAction(
        cookieHeader,
        actionId,
        discovered.deploymentId,
        signal,
      );
      if (probe.kind === "ok") {
        this.#storeCachedAction(actionId, discovered.deploymentId);
        return probe;
      }
      if (probe.kind === "signed_out" || probe.kind === "rate_limited") {
        return probe;
      }
    }

    // Secondary fallback: single authenticated RSC GET to `/settings`.
    const rscResult = await this.#fetchSettingsRscFallback(cookieHeader, signal);
    if (
      rscResult.kind === "ok" ||
      rscResult.kind === "signed_out" ||
      rscResult.kind === "rate_limited"
    ) {
      return rscResult;
    }
    if (discovered.inlineSubscription) {
      return { kind: "ok", subscription: discovered.inlineSubscription };
    }
    return { kind: "unavailable" };
  }

  #storeCachedAction(actionId: string, deploymentId?: string): void {
    const entry: CachedActionEntry = {
      actionId,
      ...(deploymentId ? { deploymentId } : {}),
    };
    sharedActionIdCache.set(actionCacheKey(this.#origin), entry);
    if (deploymentId) {
      sharedActionIdCache.set(actionCacheKey(this.#origin, deploymentId), entry);
    }
  }

  #evictCachedAction(deploymentId?: string): void {
    sharedActionIdCache.delete(actionCacheKey(this.#origin));
    if (deploymentId) {
      sharedActionIdCache.delete(actionCacheKey(this.#origin, deploymentId));
    }
  }

  async #invokeFetchSubscriptionAction(
    cookieHeader: string,
    actionId: string,
    deploymentId: string | undefined,
    parentSignal: AbortSignal,
  ): Promise<ProbeOutcome> {
    const reqBudget = createDeadlineSignal(parentSignal, this.#requestTimeoutMs);
    try {
      const headers: Record<string, string> = {
        Accept: "text/x-component",
        "Accept-Language": "en-US,en;q=0.9",
        "Content-Type": "text/plain;charset=UTF-8",
        Cookie: cookieHeader,
        "Next-Action": actionId,
        "Next-Url": "/",
        Origin: this.#origin,
        Referer: `${this.#origin}/`,
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Site": "same-origin",
        "User-Agent": this.#userAgent,
      };
      if (deploymentId) {
        headers["x-deployment-id"] = deploymentId;
      }
      const response = await this.#fetch(`${this.#origin}/`, {
        method: "POST",
        headers,
        body: '[{"includeAgreement":false}]',
        signal: reqBudget.signal,
      });

      if (isLoggedOutResponse(response)) return { kind: "signed_out" };
      if (response.status === 429) return { kind: "rate_limited" };
      if (isActionNotFoundResponse(response) || response.status === 403 || !response.ok) {
        return { kind: "unavailable" };
      }

      const text = await response.text().catch(() => "");
      const subscription = extractMuseSubscriptionFromFlight(text);
      if (!subscription) return { kind: "unavailable" };
      return { kind: "ok", subscription };
    } catch {
      return { kind: "unavailable" };
    } finally {
      reqBudget.cleanup();
    }
  }

  async #discoverActionCandidates(
    cookieHeader: string,
    parentSignal: AbortSignal,
  ): Promise<
    | { readonly kind: "signed_out" }
    | { readonly kind: "rate_limited" }
    | {
        readonly kind: "discovered";
        readonly deploymentId?: string | undefined;
        readonly candidates: readonly string[];
        readonly inlineSubscription?: MuseSubscriptionData | undefined;
      }
  > {
    const budget = createDeadlineSignal(parentSignal, this.#discoveryBudgetMs);
    try {
      let deploymentId: string | undefined;
      let inlineSubscription: MuseSubscriptionData | undefined;
      const scannedChunkUrls = new Set<string>();
      const discoveredIds: string[] = [];
      const seenIds = new Set<string>();

      const scanChunkBatch = async (urls: readonly string[]): Promise<void> => {
        const remainingBudget = Math.max(0, this.#maxDiscoveryChunks - scannedChunkUrls.size);
        const batch = urls.filter((url) => !scannedChunkUrls.has(url)).slice(0, remainingBudget);
        if (batch.length === 0 || budget.signal.aborted) return;
        for (const url of batch) scannedChunkUrls.add(url);

        // Scan static JS chunks ANONYMOUSLY (never attach account cookies).
        let nextIndex = 0;
        const worker = async (): Promise<void> => {
          while (nextIndex < batch.length && !budget.signal.aborted && discoveredIds.length === 0) {
            const url = batch[nextIndex++]!;
            const chunkReq = createDeadlineSignal(budget.signal, this.#chunkTimeoutMs);
            try {
              const response = await this.#fetch(url, {
                method: "GET",
                headers: {
                  Accept: "*/*",
                  Referer: `${this.#origin}/`,
                  "Sec-Fetch-Dest": "script",
                  "Sec-Fetch-Mode": "no-cors",
                  "Sec-Fetch-Site": "same-origin",
                  "User-Agent": this.#userAgent,
                },
                signal: chunkReq.signal,
              });
              if (!response.ok) continue;
              const source = await response.text().catch(() => "");
              for (const id of extractMuseActionCandidatesFromChunk(source)) {
                if (!seenIds.has(id)) {
                  seenIds.add(id);
                  discoveredIds.push(id);
                }
              }
            } catch {
              // Skip failed chunk and continue within budget.
            } finally {
              chunkReq.cleanup();
            }
          }
        };

        const workerCount = Math.min(DISCOVERY_CHUNK_CONCURRENCY, batch.length);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      };

      for (const pagePath of ["/", "/settings"] as const) {
        if (budget.signal.aborted || discoveredIds.length > 0) break;
        const pageReq = createDeadlineSignal(budget.signal, this.#requestTimeoutMs);
        let html = "";
        try {
          const response = await this.#fetch(`${this.#origin}${pagePath}`, {
            method: "GET",
            headers: {
              Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
              "Accept-Language": "en-US,en;q=0.9",
              Cookie: cookieHeader,
              Referer: `${this.#origin}/`,
              "Sec-Fetch-Dest": "document",
              "Sec-Fetch-Mode": "navigate",
              "Sec-Fetch-Site": "same-origin",
              "User-Agent": this.#userAgent,
            },
            signal: pageReq.signal,
          });
          if (isLoggedOutResponse(response)) return { kind: "signed_out" };
          if (response.status === 429) return { kind: "rate_limited" };
          if (!response.ok) continue;
          html = await response.text().catch(() => "");
        } catch {
          continue;
        } finally {
          pageReq.cleanup();
        }
        if (!html) continue;

        deploymentId ??= extractMuseDeploymentIdFromHtml(html);
        inlineSubscription ??= extractMuseSubscriptionFromFlight(html) ?? undefined;
        const extracted = extractMuseChunkUrlsFromHtml(
          html,
          this.#origin,
          this.#maxDiscoveryChunks,
        );
        await scanChunkBatch(extracted);
      }

      return {
        kind: "discovered",
        deploymentId,
        candidates: discoveredIds,
        inlineSubscription,
      };
    } finally {
      budget.cleanup();
    }
  }

  async #fetchSettingsRscFallback(
    cookieHeader: string,
    parentSignal: AbortSignal,
  ): Promise<ProbeOutcome> {
    const reqBudget = createDeadlineSignal(parentSignal, this.#requestTimeoutMs);
    try {
      const response = await this.#fetch(`${this.#origin}/settings`, {
        method: "GET",
        headers: {
          Accept: "text/x-component",
          "Accept-Language": "en-US,en;q=0.9",
          Cookie: cookieHeader,
          "Next-Url": "/settings",
          Origin: this.#origin,
          Referer: `${this.#origin}/`,
          RSC: "1",
          "Sec-Fetch-Dest": "empty",
          "Sec-Fetch-Mode": "cors",
          "Sec-Fetch-Site": "same-origin",
          "User-Agent": this.#userAgent,
        },
        signal: reqBudget.signal,
      });
      if (isLoggedOutResponse(response)) return { kind: "signed_out" };
      if (response.status === 429) return { kind: "rate_limited" };
      if (!response.ok) return { kind: "unavailable" };
      const text = await response.text().catch(() => "");
      const subscription = extractMuseSubscriptionFromFlight(text);
      if (!subscription) return { kind: "unavailable" };
      return { kind: "ok", subscription };
    } catch {
      return { kind: "unavailable" };
    } finally {
      reqBudget.cleanup();
    }
  }
}
