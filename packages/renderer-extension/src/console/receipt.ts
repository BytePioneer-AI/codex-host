/*
 * Thermal-paper style Token Usage / Agent Run Receipt card & modal dialog.
 *
 * Visual layout and typography inspired by TUFFUI Run Receipt (MIT License):
 *   Copyright (c) 2026 TUFFUI contributors · MIT License
 *   Source: https://tuffui.com/components/run-receipt
 *
 * Zero external UI dependencies; renders pure DOM against real UsageStatisticsResult
 * and UsageStatisticsSession data without fabricating per-bucket prices or estimates.
 */

import type {
  UsageStatisticsResult,
  UsageStatisticsSession,
  UsageStatisticsTotals,
} from "@codexhost/shared-contracts";

import { h } from "./dom.js";
import type { ConsoleMessages } from "./messages.js";
import {
  RECEIPT_GITHUB_LABEL,
  RECEIPT_GITHUB_URL,
  buildReceiptBarcode,
  downloadBlob,
  receiptFileName,
  renderRunReceiptPngBlob,
} from "./receipt-image.js";
import { costWithCredits, type UsageCreditsIndex } from "./usage/credits.js";
import {
  addTotals,
  allUnpriced,
  cacheHitRate,
  cost,
  emptyTotals,
  fill,
  inputWithoutCache,
  tokensWithCache,
  unmetered,
} from "./usage/format.js";
import { createRendererSettingsIcon } from "../settings/icons.js";

export type ReceiptBreakdownMode = "model" | "harness";

export interface RunReceiptLineItem {
  readonly label: string;
  readonly amount: string;
  readonly extraAmounts?: readonly string[];
  readonly detail?: string;
  readonly accent?: boolean;
  readonly muted?: boolean;
  readonly indented?: boolean;
}

export interface RunReceiptSummaryRow {
  readonly label: string;
  readonly badge?: string;
  readonly value: string;
  readonly accent?: boolean;
}

export interface RunReceiptModel {
  readonly kind: "period" | "session";
  readonly eyebrow: string;
  readonly title: string;
  /** Shown only when a specific scope filter (machine, Harness, model, or project) is active. */
  readonly subtitle: string;
  readonly timestamp: string;
  readonly itemHeading: string;
  readonly amountHeading: string;
  readonly items: readonly RunReceiptLineItem[];
  readonly hiddenItemCount?: number;
  readonly totalItemCount?: number;
  readonly summary: readonly RunReceiptSummaryRow[];
  readonly totalLabel: string;
  readonly totalValue: string;
  /** Deterministic code printed beneath the bottom Code-128 style barcode. */
  readonly barcodeValue: string;
  /** Date stamp used for the exported PNG filename (`codexhost-usage-receipt-<fileDate>.png`). */
  readonly fileDate: string;
}

export interface PeriodReceiptBuildInput {
  readonly result: UsageStatisticsResult;
  readonly messages: ConsoleMessages["usageStatistics"];
  readonly locale: string;
  readonly timeZone: string;
  readonly hostLabel?: string | null;
  readonly harnessName: (id: string) => string;
  readonly modelName: (key: string, harness?: string) => string;
  readonly projectName: (key: string) => string;
  readonly creditsIndex: UsageCreditsIndex;
  readonly breakdown?: ReceiptBreakdownMode;
  readonly showAllItems?: boolean;
}

export interface SessionReceiptBuildInput {
  readonly session: UsageStatisticsSession;
  readonly messages: ConsoleMessages["usageStatistics"];
  readonly locale: string;
  readonly timeZone: string;
  readonly harnessName: (id: string) => string;
  readonly modelName: (key: string, harness?: string) => string;
  readonly projectName: (key: string) => string;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const UNKNOWN_KEY = "\u0000unknown";
/** 5 top rows (+1 "Other N" row when > 5) fits cleanly in a 760px laptop viewport with zero scroll. */
const DEFAULT_PERIOD_ITEM_LIMIT = 5;

const integerFormats = new Map<string, Intl.NumberFormat>();

function exactInteger(value: number, locale: string): string {
  let formatter = integerFormats.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
    integerFormats.set(locale, formatter);
  }
  return formatter.format(value);
}

/**
 * Compact 1-decimal token count tailored for single-line receipt item sub-rows
 * (e.g. `56M`, `8.7M`, `5599.2万` without spacing before unit so CJK units never orphan-wrap).
 */
function compactReceiptTokens(value: number, locale: string): string {
  const abs = Math.abs(value);
  if (/^zh(?:-|$)/iu.test(locale)) {
    if (abs < 10_000) return exactInteger(value, locale);
    const hundredMillions = abs >= 100_000_000 || Number((abs / 10_000).toFixed(1)) >= 10_000;
    const divisor = hundredMillions ? 100_000_000 : 10_000;
    return `${Number((value / divisor).toFixed(1))}${hundredMillions ? "亿" : "万"}`;
  }
  if (abs < 1_000) return exactInteger(value, locale);
  if (abs < 1_000_000) return `${Number((value / 1_000).toFixed(1))}K`;
  if (abs < 1_000_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
  return `${Number((value / 1_000_000_000).toFixed(1))}B`;
}

function formatDurationSpan(startMs: number, endMs: number, locale: string): string | null {
  const diffMs = endMs - startMs;
  if (!(diffMs > 0)) return null;
  const totalSeconds = Math.round(diffMs / 1_000);
  const chinese = /^zh(?:-|$)/iu.test(locale);
  if (totalSeconds < 60) {
    return chinese ? `${Math.max(1, totalSeconds)} 秒` : `${Math.max(1, totalSeconds)}s`;
  }
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return chinese
      ? `${hours} 小时 ${minutes} 分`
      : minutes > 0
        ? `${hours}h ${minutes}m`
        : `${hours}h`;
  }
  return chinese
    ? seconds > 0
      ? `${minutes} 分 ${seconds} 秒`
      : `${minutes} 分`
    : seconds > 0
      ? `${minutes}m ${seconds}s`
      : `${minutes}m`;
}

function formatDateTime(ms: number, locale: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  }
}

function isoDateInTimeZone(ms: number, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      timeZone,
    }).formatToParts(new Date(ms));
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback to UTC ISO date below.
  }
  return new Date(ms).toISOString().slice(0, 10);
}

function joinParts(parts: readonly (string | null | undefined | false)[]): string {
  return parts.filter((part): part is string => Boolean(part && part.trim())).join(" · ");
}

function sortBreakdownRows<Row extends UsageStatisticsTotals>(rows: readonly Row[]): Row[] {
  return [...rows].sort((left, right) => {
    const leftCost = allUnpriced(left) || unmetered(left) ? -1 : left.costUsd;
    const rightCost = allUnpriced(right) || unmetered(right) ? -1 : right.costUsd;
    if (rightCost !== leftCost) return rightCost - leftCost;
    const tokenDelta = tokensWithCache(right) - tokensWithCache(left);
    if (tokenDelta !== 0) return tokenDelta;
    return right.requests - left.requests;
  });
}

/** Single-line compact input/output token detail (no cache, unpriced, or credits noise). */
function formatItemDetail(
  totals: UsageStatisticsTotals,
  messages: ConsoleMessages["usageStatistics"],
  locale: string,
): string {
  const receipt = messages.receipt;
  if (unmetered(totals)) return receipt.tokensUnrecorded;
  return fill(receipt.itemTokens, {
    input: compactReceiptTokens(inputWithoutCache(totals), locale),
    output: compactReceiptTokens(totals.outputTokens, locale),
  });
}

function formatItemAmount(
  totals: UsageStatisticsTotals,
  creditRows: UsageStatisticsResult["credits"],
  options: {
    locale: string;
    harnessName: (id: string) => string;
    unpriced: string;
    harness?: string | null;
  },
): {
  amount: string;
  extraAmounts?: readonly string[];
  muted: boolean;
} {
  const usd = cost(totals);
  if (usd !== "—") {
    return { amount: usd, muted: false };
  }
  const resolved = costWithCredits(totals, creditRows, options);
  if (resolved.credits.length > 0) {
    const lines = resolved.credits.map((entry) =>
      entry.label ? `${entry.label} ${entry.amount}` : entry.amount,
    );
    return {
      amount: lines[0]!,
      ...(lines.length > 1 ? { extraAmounts: lines.slice(1) } : {}),
      muted: false,
    };
  }
  return { amount: "—", muted: true };
}

/** Builds a thermal-receipt model from real aggregated UsageStatisticsResult data. */
export function buildPeriodRunReceipt(input: PeriodReceiptBuildInput): RunReceiptModel {
  const { result, messages, locale, hostLabel, harnessName, modelName, projectName, creditsIndex } =
    input;
  const receipt = messages.receipt;
  const preferredMode: ReceiptBreakdownMode =
    input.breakdown ?? (result.byModel.length > 0 ? "model" : "harness");
  const mode: ReceiptBreakdownMode =
    preferredMode === "model" && result.byModel.length > 0
      ? "model"
      : result.byHarness.length > 0
        ? "harness"
        : "model";

  const title = result.filters.date
    ? fill(receipt.dateTitle, { date: result.filters.date })
    : fill(receipt.periodTitle, { range: messages.ranges[result.range] });

  const filterScope: string[] = [];
  if (hostLabel) filterScope.push(hostLabel);
  if (result.filters.harness) filterScope.push(harnessName(result.filters.harness));
  if (result.filters.unknownModel) filterScope.push(messages.unknownModel);
  else if (result.filters.model)
    filterScope.push(modelName(result.filters.model, result.filters.harness ?? undefined));
  if (result.filters.unknownProject) filterScope.push(messages.unknownProject);
  else if (result.filters.project) filterScope.push(projectName(result.filters.project));

  // Keep subtitle empty when unfiltered so the header stays clean without filler scope text.
  const subtitle = filterScope.join(" · ");

  const periodSpan = result.filters.date
    ? result.filters.date
    : result.from === null
      ? fill(receipt.rangeTo, { to: result.to })
      : result.from === result.to
        ? result.to
        : `${result.from} – ${result.to}`;
  const timestamp = periodSpan;

  const compactDate = (value: string): string => value.replaceAll("-", "");
  const barcodeValue = result.filters.date
    ? `ch-${compactDate(result.filters.date)}`
    : result.from === null
      ? `ch-all-${compactDate(result.to)}`
      : result.from === result.to
        ? `ch-${compactDate(result.to)}`
        : `ch-${compactDate(result.from)}-${compactDate(result.to)}`;
  const fileDate = result.filters.date ?? result.to;

  interface RawEntry {
    label: string;
    totals: UsageStatisticsTotals;
    creditRows: UsageStatisticsResult["credits"];
    harnessScope: string | null;
  }

  const rawEntries: RawEntry[] =
    mode === "model"
      ? sortBreakdownRows(result.byModel).map((row) => ({
          label:
            row.model === null
              ? messages.unknownModel
              : modelName(row.model, result.filters.harness ?? undefined),
          totals: row,
          creditRows: creditsIndex.byModel.get(row.model),
          harnessScope: result.filters.harness,
        }))
      : sortBreakdownRows(result.byHarness).map((row) => ({
          label: harnessName(row.harness),
          totals: row,
          creditRows: creditsIndex.byHarness.get(row.harness),
          harnessScope: row.harness,
        }));

  const showAll = Boolean(input.showAllItems) || rawEntries.length <= DEFAULT_PERIOD_ITEM_LIMIT;
  const visibleEntries = showAll ? rawEntries : rawEntries.slice(0, DEFAULT_PERIOD_ITEM_LIMIT);
  const overflowEntries = showAll ? [] : rawEntries.slice(DEFAULT_PERIOD_ITEM_LIMIT);

  const items: RunReceiptLineItem[] = visibleEntries.map((entry) => {
    const priced = formatItemAmount(entry.totals, entry.creditRows, {
      locale,
      harnessName,
      unpriced: messages.unpricedBadge,
      harness: entry.harnessScope,
    });
    return {
      label: entry.label,
      amount: priced.amount,
      ...(priced.extraAmounts ? { extraAmounts: priced.extraAmounts } : {}),
      detail: formatItemDetail(entry.totals, messages, locale),
      muted: priced.muted,
    };
  });

  if (overflowEntries.length > 0) {
    const restTotals = emptyTotals();
    const restCredits: NonNullable<UsageStatisticsResult["credits"]> = [];
    for (const entry of overflowEntries) {
      addTotals(restTotals, entry.totals);
      if (entry.creditRows) restCredits.push(...entry.creditRows);
    }
    const priced = formatItemAmount(restTotals, restCredits.length > 0 ? restCredits : undefined, {
      locale,
      harnessName,
      unpriced: messages.unpricedBadge,
      harness: result.filters.harness,
    });
    items.push({
      label: fill(receipt.othersLabel, { count: exactInteger(overflowEntries.length, locale) }),
      amount: priced.amount,
      ...(priced.extraAmounts ? { extraAmounts: priced.extraAmounts } : {}),
      detail: formatItemDetail(restTotals, messages, locale),
      muted: priced.muted,
    });
  }

  const totals = result.totals;
  const totalCostText = cost(totals);
  const isUnmetered = unmetered(totals);
  const cacheUnknown = totals.cacheKnownInputTokens === 0 && totals.inputTokens > 0;
  const hitRate = cacheHitRate(totals);

  // Restrained TUFFUI summary: subtotal (when priced), tokens in/out, cache read (+ hit badge), requests.
  const summary: RunReceiptSummaryRow[] = [];
  if (totalCostText !== "—") {
    summary.push({ label: receipt.subtotal, value: totalCostText });
  }
  summary.push({
    label: receipt.tokensIn,
    value: isUnmetered ? "—" : exactInteger(inputWithoutCache(totals), locale),
  });
  summary.push({
    label: receipt.tokensOut,
    value: isUnmetered ? "—" : exactInteger(totals.outputTokens, locale),
  });
  summary.push({
    label: receipt.cacheRead,
    ...(hitRate !== "—" ? { badge: hitRate } : {}),
    value: isUnmetered || cacheUnknown ? "—" : exactInteger(totals.cachedInputTokens, locale),
    accent: !isUnmetered && !cacheUnknown && (totals.cachedInputTokens > 0 || hitRate !== "—"),
  });
  summary.push({ label: messages.requests, value: exactInteger(totals.requests, locale) });

  return {
    kind: "period",
    eyebrow: receipt.periodEyebrow,
    title,
    subtitle,
    timestamp,
    itemHeading: receipt.itemHeading,
    amountHeading: receipt.amountHeading,
    items,
    hiddenItemCount: overflowEntries.length,
    totalItemCount: rawEntries.length,
    summary,
    totalLabel: receipt.total,
    totalValue: totalCostText,
    barcodeValue,
    fileDate,
  };
}

/** Builds a thermal-receipt model from real UsageStatisticsSession data without fabricating bucket prices. */
export function buildSessionRunReceipt(input: SessionReceiptBuildInput): RunReceiptModel {
  const { session, messages, locale, timeZone, harnessName, modelName, projectName } = input;
  const receipt = messages.receipt;
  const title = session.title || messages.untitledSession;
  const projectLabel = projectName(session.project ?? UNKNOWN_KEY);
  const resolvedModels =
    session.models.length > 0
      ? session.models.map((model) => modelName(model, session.harness))
      : [messages.unknownModel];
  const subtitle = joinParts([harnessName(session.harness), projectLabel]);

  const span = formatDurationSpan(session.firstAtMs, session.lastAtMs, locale);
  const timestamp = joinParts([formatDateTime(session.lastAtMs, locale, timeZone), span]);

  const isUnmetered = unmetered(session);
  const cacheUnknown = session.cacheKnownInputTokens === 0 && session.inputTokens > 0;
  const hitRate = cacheHitRate(session);

  const items: RunReceiptLineItem[] = [];
  if (isUnmetered) {
    items.push({
      label: receipt.tokensUnrecorded,
      amount: "—",
      muted: true,
    });
  } else {
    items.push({
      label: receipt.inputUncached,
      amount: exactInteger(inputWithoutCache(session), locale),
      ...(cacheUnknown ? { detail: receipt.cacheSplitUnknown } : {}),
    });
    items.push({
      label: receipt.cacheRead,
      amount: cacheUnknown ? "—" : exactInteger(session.cachedInputTokens, locale),
      ...(hitRate !== "—" ? { detail: `${messages.cacheHit} ${hitRate}` } : {}),
      accent: !cacheUnknown && (session.cachedInputTokens > 0 || hitRate !== "—"),
      muted: cacheUnknown,
    });
    if (session.cacheWriteInputTokens > 0) {
      items.push({
        label: receipt.cacheWrite,
        amount: exactInteger(session.cacheWriteInputTokens, locale),
      });
    }
    items.push({
      label: receipt.output,
      amount: exactInteger(session.outputTokens, locale),
    });
    if (session.reasoningOutputTokens > 0) {
      items.push({
        label: receipt.thinkingIncluded,
        amount: exactInteger(session.reasoningOutputTokens, locale),
        indented: true,
        muted: true,
      });
    }
  }

  const summary: RunReceiptSummaryRow[] = [
    { label: messages.harness, value: harnessName(session.harness) },
    { label: messages.model, value: resolvedModels.join(", ") },
    { label: messages.requests, value: exactInteger(session.requests, locale) },
    {
      label: receipt.totalTokens,
      value: isUnmetered ? "—" : exactInteger(tokensWithCache(session), locale),
    },
    {
      label: receipt.cacheHit,
      value: hitRate,
      accent: hitRate !== "—",
    },
  ];
  const isSessionIncomplete = Boolean(session.incomplete);
  const isSubagentIncomplete = Boolean(session.subagentIncomplete);
  if (isSessionIncomplete) {
    summary.push({
      label: messages.sessionIncomplete,
      value: messages.sessionIncompleteDetail,
    });
  }
  if (isSubagentIncomplete) {
    summary.push({
      label: messages.subagentIncomplete,
      value:
        session.missingSubagentCount && session.missingSubagentCount > 0
          ? fill(messages.missingSubagents, {
              count: exactInteger(session.missingSubagentCount, locale),
            })
          : messages.subagentIncompleteDetail,
    });
  }
  const rawTotalCost = cost(session);
  const totalValue =
    (isSessionIncomplete || isSubagentIncomplete) &&
    !isUnmetered &&
    !allUnpriced(session) &&
    rawTotalCost !== "—" &&
    !rawTotalCost.startsWith("≥")
      ? `≥${rawTotalCost}`
      : rawTotalCost;

  return {
    kind: "session",
    eyebrow: receipt.sessionEyebrow,
    title,
    subtitle,
    timestamp,
    itemHeading: receipt.itemHeading,
    amountHeading: receipt.tokensHeading,
    items,
    summary,
    totalLabel: receipt.total,
    totalValue,
    barcodeValue: session.sessionId,
    fileDate: isoDateInTimeZone(session.lastAtMs, timeZone),
  };
}

function createBarcodeSvg(document: Document, value: string): SVGSVGElement {
  const layout = buildReceiptBarcode(value);
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "console-receipt__barcode-svg");
  svg.setAttribute("viewBox", `0 0 ${layout.totalUnits} 28`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  for (const bar of layout.bars) {
    const rect = document.createElementNS(SVG_NS, "rect");
    rect.setAttribute("x", String(bar.x));
    rect.setAttribute("y", "0");
    rect.setAttribute("width", String(bar.width));
    rect.setAttribute("height", "28");
    rect.setAttribute("fill", "currentColor");
    svg.append(rect);
  }
  return svg;
}

/** Seamless SVG zigzag perforated tear edge flush with the thermal paper sheet. */
function createTearEdgeSvg(document: Document): SVGSVGElement {
  const width = 360;
  const step = 12;
  const depth = 7;
  const count = width / step;
  const fillParts = [`M0,0`, `L${width},0`, `L${width},1`];
  const strokeParts: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const midX = (i + 0.5) * step;
    const leftX = i * step;
    fillParts.push(`L${midX},${depth + 1}`, `L${leftX},1`);
  }
  fillParts.push("Z");
  for (let i = 0; i < count; i++) {
    const x0 = i * step;
    const midX = (i + 0.5) * step;
    const x1 = (i + 1) * step;
    if (i === 0) strokeParts.push(`M${x0},1`);
    strokeParts.push(`L${midX},${depth + 1}`, `L${x1},1`);
  }

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "console-receipt__tear");
  svg.setAttribute("viewBox", `0 0 ${width} ${depth + 2}`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");

  const fillPath = document.createElementNS(SVG_NS, "path");
  fillPath.setAttribute("d", fillParts.join(" "));
  fillPath.setAttribute("fill", "currentColor");

  const edgePath = document.createElementNS(SVG_NS, "path");
  edgePath.setAttribute("class", "console-receipt__tear-edge");
  edgePath.setAttribute("d", strokeParts.join(" "));
  edgePath.setAttribute("fill", "none");

  svg.append(fillPath, edgePath);
  return svg;
}

/** Renders the standalone thermal-paper Run Receipt card; reusable inline or inside a modal. */
export function renderRunReceiptCard(
  document: Document,
  receipt: RunReceiptModel,
  options: {
    showAllLabel?: string;
    emptyLabel?: string;
    onShowAll?: () => void;
  } = {},
): HTMLElement {
  const header = h(
    document,
    "header",
    { className: "console-receipt__header" },
    h(document, "div", { className: "console-receipt__eyebrow" }, receipt.eyebrow),
    h(document, "h2", { className: "console-receipt__title" }, receipt.title),
    receipt.subtitle
      ? h(document, "p", { className: "console-receipt__subtitle" }, receipt.subtitle)
      : null,
    h(document, "p", { className: "console-receipt__timestamp" }, receipt.timestamp),
  );

  const columns = h(
    document,
    "div",
    { className: "console-receipt__columns" },
    h(document, "span", {}, receipt.itemHeading),
    h(document, "span", {}, receipt.amountHeading),
  );

  const itemList = h(
    document,
    "ul",
    { className: "console-receipt__items" },
    ...(receipt.items.length > 0
      ? receipt.items.map((item) => {
          const classes = [
            "console-receipt__item",
            item.accent ? "is-accent" : "",
            item.muted ? "is-muted" : "",
            item.indented ? "is-indented" : "",
          ]
            .filter(Boolean)
            .join(" ");
          return h(
            document,
            "li",
            { className: classes },
            h(
              document,
              "div",
              { className: "console-receipt__item-main" },
              h(document, "span", { className: "console-receipt__item-label" }, item.label),
              item.extraAmounts?.length
                ? h(
                    document,
                    "div",
                    { className: "console-receipt__item-amounts" },
                    h(document, "span", { className: "console-receipt__item-amount" }, item.amount),
                    ...item.extraAmounts.map((line) =>
                      h(document, "span", { className: "console-receipt__item-amount" }, line),
                    ),
                  )
                : h(document, "span", { className: "console-receipt__item-amount" }, item.amount),
            ),
            item.detail
              ? h(
                  document,
                  "div",
                  { className: "console-receipt__item-detail", title: item.detail },
                  item.detail,
                )
              : null,
          );
        })
      : [
          h(
            document,
            "li",
            { className: "console-receipt__empty" },
            options.emptyLabel ?? "No items.",
          ),
        ]),
  );

  let expandButton: HTMLButtonElement | null = null;
  if (
    receipt.hiddenItemCount &&
    receipt.hiddenItemCount > 0 &&
    options.onShowAll &&
    options.showAllLabel
  ) {
    expandButton = h(
      document,
      "button",
      {
        type: "button",
        className: "console-receipt__expand",
        "data-receipt-expand": "true",
      },
      options.showAllLabel,
    );
    expandButton.addEventListener("click", options.onShowAll);
  }

  const summary = h(
    document,
    "dl",
    { className: "console-receipt__summary" },
    ...receipt.summary.map((row) =>
      h(
        document,
        "div",
        {
          className: row.accent
            ? "console-receipt__summary-row is-accent"
            : "console-receipt__summary-row",
        },
        h(
          document,
          "dt",
          { className: "console-receipt__summary-label" },
          row.label,
          row.badge
            ? h(document, "span", { className: "console-receipt__summary-badge" }, row.badge)
            : null,
        ),
        h(document, "dd", { className: "console-receipt__summary-value" }, row.value),
      ),
    ),
  );

  const totalBlock = h(
    document,
    "div",
    { className: "console-receipt__total" },
    h(
      document,
      "div",
      { className: "console-receipt__total-pill" },
      h(document, "span", { className: "console-receipt__total-label" }, receipt.totalLabel),
      h(document, "strong", { className: "console-receipt__total-value" }, receipt.totalValue),
    ),
  );

  const footer = h(
    document,
    "footer",
    { className: "console-receipt__footer" },
    h(
      document,
      "div",
      { className: "console-receipt__barcode", "data-receipt-barcode": receipt.barcodeValue },
      createBarcodeSvg(document, receipt.barcodeValue),
      h(
        document,
        "span",
        { className: "console-receipt__barcode-code", title: receipt.barcodeValue },
        receipt.barcodeValue,
      ),
    ),
    h(
      document,
      "a",
      {
        className: "console-receipt__github",
        href: RECEIPT_GITHUB_URL,
        target: "_blank",
        rel: "noopener noreferrer",
      },
      createRendererSettingsIcon("github", 13),
      h(document, "span", {}, RECEIPT_GITHUB_LABEL),
    ),
  );

  const sheet = h(
    document,
    "div",
    { className: "console-receipt__sheet" },
    header,
    h(document, "hr", { className: "console-receipt__divider", "aria-hidden": "true" }),
    columns,
    itemList,
    expandButton,
    h(document, "hr", { className: "console-receipt__divider", "aria-hidden": "true" }),
    summary,
    h(document, "hr", { className: "console-receipt__divider", "aria-hidden": "true" }),
    totalBlock,
    h(document, "hr", { className: "console-receipt__divider", "aria-hidden": "true" }),
    footer,
  );

  return h(
    document,
    "article",
    {
      className: "console-receipt-paper",
      "data-receipt-kind": receipt.kind,
    },
    sheet,
    createTearEdgeSvg(document),
  );
}

function resolveReceiptTheme(element: HTMLElement): "light" | "dark" {
  const root = element.getRootNode();
  const hostScheme =
    root instanceof ShadowRoot && root.host instanceof HTMLElement
      ? root.host.style.colorScheme
      : "";
  if (hostScheme === "dark") return "dark";
  if (hostScheme === "light") return "light";
  const view = element.ownerDocument.defaultView ?? globalThis.window;
  if (
    typeof view?.matchMedia === "function" &&
    view.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

function canCopyImageToClipboard(document: Document): boolean {
  const view = document.defaultView ?? globalThis.window;
  const clipboard = view?.navigator?.clipboard ?? globalThis.navigator?.clipboard;
  return typeof clipboard?.write === "function" && typeof globalThis.ClipboardItem === "function";
}

export interface UsageReceiptDialog {
  readonly element: HTMLDialogElement;
  openPeriod(input: Omit<PeriodReceiptBuildInput, "messages" | "breakdown" | "showAllItems">): void;
  openSession(input: Omit<SessionReceiptBuildInput, "messages">): void;
  close(): void;
}

/** Modal overlay hosting the thermal-paper Run Receipt with 2x PNG save/copy and keyboard/backdrop dismissal. */
export function createUsageReceiptDialog(
  document: Document,
  messages: ConsoleMessages["usageStatistics"],
  signal: AbortSignal,
): UsageReceiptDialog {
  const receiptMessages = messages.receipt;
  const dialog = h(document, "dialog", {
    className: "console-receipt-dialog",
    "aria-label": receiptMessages.trigger,
  });

  let savedTimer: number | undefined;
  let copiedTimer: number | undefined;
  let currentReceipt: RunReceiptModel | null = null;
  let lastPeriodInput: Omit<
    PeriodReceiptBuildInput,
    "messages" | "breakdown" | "showAllItems"
  > | null = null;
  let breakdownMode: ReceiptBreakdownMode = "model";
  let showAllItems = false;

  const clearTimers = (): void => {
    if (savedTimer !== undefined) {
      window.clearTimeout(savedTimer);
      savedTimer = undefined;
    }
    if (copiedTimer !== undefined) {
      window.clearTimeout(copiedTimer);
      copiedTimer = undefined;
    }
  };

  const close = (): void => {
    clearTimers();
    currentReceipt = null;
    lastPeriodInput = null;
    if (typeof dialog.close === "function") {
      try {
        if (dialog.open) dialog.close();
      } catch {
        // Fallback for non-standard dialog implementations in headless environments.
      }
    }
    dialog.removeAttribute("open");
    dialog.replaceChildren();
  };

  const show = (): void => {
    if (typeof dialog.showModal === "function") {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
  };

  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });

  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) close();
  });

  const onEscapeKeyDown = (event: KeyboardEvent): void => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.isComposing ||
      (!dialog.open && !dialog.hasAttribute("open"))
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    close();
  };
  dialog.addEventListener("keydown", onEscapeKeyDown, { signal });
  document.addEventListener("keydown", onEscapeKeyDown, { capture: true, signal });
  signal.addEventListener("abort", close, { once: true });

  function renderDialog(
    receipt: RunReceiptModel,
    options: {
      canSwitchBreakdown?: boolean;
      onBreakdown?: (mode: ReceiptBreakdownMode) => void;
      onShowAll?: () => void;
    } = {},
  ): void {
    clearTimers();
    currentReceipt = receipt;

    const closeIconBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "console-receipt-dialog__dismiss",
        "aria-label": receiptMessages.close,
        title: receiptMessages.close,
      },
      createRendererSettingsIcon("close", 15),
    );
    closeIconBtn.addEventListener("click", close);

    const topControls = h(document, "div", { className: "console-receipt-dialog__top" });
    if (options.canSwitchBreakdown && options.onBreakdown) {
      const switcher = h(
        document,
        "div",
        {
          className: "console-receipt-dialog__modes",
          role: "group",
          "aria-label": receiptMessages.trigger,
        },
        ...(
          [
            { value: "model", label: receiptMessages.byModel },
            { value: "harness", label: receiptMessages.byHarness },
          ] as const
        ).map((choice) => {
          const btn = h(
            document,
            "button",
            {
              type: "button",
              className: "console-receipt-dialog__mode",
              "aria-pressed": breakdownMode === choice.value ? "true" : "false",
              "data-receipt-mode": choice.value,
            },
            choice.label,
          );
          btn.addEventListener("click", () => options.onBreakdown?.(choice.value));
          return btn;
        }),
      );
      topControls.append(switcher);
    }
    topControls.append(closeIconBtn);

    const card = renderRunReceiptCard(document, receipt, {
      emptyLabel: receiptMessages.empty,
      ...(receipt.totalItemCount && options.onShowAll
        ? {
            showAllLabel: fill(receiptMessages.showAllItems, { count: receipt.totalItemCount }),
            onShowAll: options.onShowAll,
          }
        : {}),
    });

    const saveBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "console-receipt-dialog__action is-emphasis",
        "data-receipt-save": "true",
      },
      createRendererSettingsIcon("download", 14),
      h(document, "span", {}, receiptMessages.saveImage),
    );
    saveBtn.addEventListener("click", () => {
      if (!currentReceipt) return;
      const target = currentReceipt;
      void renderRunReceiptPngBlob({
        receipt: target,
        theme: resolveReceiptTheme(dialog),
        scale: 2,
        document,
      })
        .then((blob) => {
          downloadBlob(document, receiptFileName(target), blob);
          if (savedTimer !== undefined) window.clearTimeout(savedTimer);
          saveBtn.replaceChildren(
            createRendererSettingsIcon("check-mark", 14),
            h(document, "span", {}, receiptMessages.savedImage),
          );
          saveBtn.dataset.saved = "true";
          savedTimer = window.setTimeout(() => {
            saveBtn.replaceChildren(
              createRendererSettingsIcon("download", 14),
              h(document, "span", {}, receiptMessages.saveImage),
            );
            delete saveBtn.dataset.saved;
            savedTimer = undefined;
          }, 2_000);
        })
        .catch(() => undefined);
    });

    let copyImageBtn: HTMLButtonElement | null = null;
    if (canCopyImageToClipboard(document)) {
      copyImageBtn = h(
        document,
        "button",
        {
          type: "button",
          className: "console-receipt-dialog__action",
          "data-receipt-copy-image": "true",
        },
        createRendererSettingsIcon("copy", 14),
        h(document, "span", {}, receiptMessages.copyImage),
      );
      copyImageBtn.addEventListener("click", () => {
        if (!currentReceipt) return;
        const target = currentReceipt;
        const clipboard =
          document.defaultView?.navigator?.clipboard ?? globalThis.navigator?.clipboard;
        if (!clipboard?.write || typeof globalThis.ClipboardItem !== "function") return;
        // Pass the PNG Blob Promise synchronously inside the click gesture so Safari/WebKit
        // preserves clipboard activation across async canvas encoding.
        const blobPromise = renderRunReceiptPngBlob({
          receipt: target,
          theme: resolveReceiptTheme(dialog),
          scale: 2,
          document,
        });
        void blobPromise.catch(() => undefined);
        void clipboard
          .write([new globalThis.ClipboardItem({ "image/png": blobPromise })])
          .then(() => {
            if (copiedTimer !== undefined) window.clearTimeout(copiedTimer);
            copyImageBtn?.replaceChildren(
              createRendererSettingsIcon("check-mark", 14),
              h(document, "span", {}, receiptMessages.copiedImage),
            );
            if (copyImageBtn) copyImageBtn.dataset.copied = "true";
            copiedTimer = window.setTimeout(() => {
              copyImageBtn?.replaceChildren(
                createRendererSettingsIcon("copy", 14),
                h(document, "span", {}, receiptMessages.copyImage),
              );
              if (copyImageBtn) delete copyImageBtn.dataset.copied;
              copiedTimer = undefined;
            }, 2_000);
          })
          .catch(() => undefined);
      });
    }

    const closeBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "console-receipt-dialog__action",
        "data-receipt-close": "true",
      },
      receiptMessages.close,
    );
    closeBtn.addEventListener("click", close);

    const actions = h(
      document,
      "div",
      { className: "console-receipt-dialog__actions" },
      saveBtn,
      copyImageBtn,
      closeBtn,
    );

    const shell = h(
      document,
      "div",
      { className: "console-receipt-dialog__shell" },
      topControls,
      card,
      actions,
    );

    dialog.setAttribute("aria-label", receipt.title);
    dialog.replaceChildren(shell);
  }

  function renderCurrentPeriod(): void {
    if (!lastPeriodInput) return;
    const canSwitch =
      lastPeriodInput.result.byModel.length > 0 && lastPeriodInput.result.byHarness.length > 0;
    const model = buildPeriodRunReceipt({
      ...lastPeriodInput,
      messages,
      breakdown: breakdownMode,
      showAllItems,
    });
    renderDialog(model, {
      canSwitchBreakdown: canSwitch,
      onBreakdown: (mode) => {
        if (mode === breakdownMode) return;
        breakdownMode = mode;
        showAllItems = false;
        renderCurrentPeriod();
      },
      onShowAll: () => {
        showAllItems = true;
        renderCurrentPeriod();
      },
    });
  }

  return {
    element: dialog,
    openPeriod(input) {
      if (signal.aborted) return;
      lastPeriodInput = input;
      breakdownMode = input.result.byModel.length > 0 ? "model" : "harness";
      showAllItems = false;
      renderCurrentPeriod();
      show();
    },
    openSession(input) {
      if (signal.aborted) return;
      lastPeriodInput = null;
      const model = buildSessionRunReceipt({ ...input, messages });
      renderDialog(model);
      show();
    },
    close,
  };
}
