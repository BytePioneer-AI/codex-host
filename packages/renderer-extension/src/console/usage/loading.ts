/*
 * Usage statistics cold-indexing card, layout skeletons, and incremental sync bar.
 *
 * Adapted from three MIT-licensed open-source component primitives:
 *
 * 1. affectUI Skeleton & Spinner (Clean)
 *    Copyright (c) 2026 Florian Höller (adfects) · MIT License
 *    Source: https://github.com/flohoeller/affectui/blob/24b2e1cf8104923642e807107576aba7c5ae4ce9/components/skeleton-clean.tsx
 *    Source: https://github.com/flohoeller/affectui/blob/24b2e1cf8104923642e807107576aba7c5ae4ce9/components/spinner-clean.tsx
 *
 * 2. Beautiful UI LoadingState (Dots chevron wavefront)
 *    Copyright (c) 2026 Shane Levine · MIT License
 *    Source: https://github.com/slev12397/beautiful-ui/blob/main/components/primitives/LoadingState.tsx
 *
 * 3. TUFFUI ProgressBar (clip-path reveal & striped fill)
 *    Copyright (c) 2026 TUFFUI contributors · MIT License
 *    Source: https://tuffui.com/r/progress-bar.json
 */

import type { UsageStatisticsRange, UsageStatisticsResult } from "@codexhost/shared-contracts";

import { h } from "../dom.js";
import type { ConsoleMessages } from "../messages.js";
import { count as formatCount, fill } from "./format.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const MATRIX_COLS = 18;
const MATRIX_ROWS = 6;
const MATRIX_MID_ROW = (MATRIX_ROWS - 1) / 2;

export type UsageReadingProgress = UsageStatisticsResult["reading"];

export interface ColdLoadingOptions {
  readonly reading: UsageReadingProgress | null;
  readonly range: UsageStatisticsRange;
  readonly delayReveal: boolean;
}

export interface UsageColdLoadingView {
  readonly element: HTMLElement;
  update(options: ColdLoadingOptions): void;
}

export interface UsageSyncBar {
  readonly element: HTMLElement;
  update(reading: UsageReadingProgress): void;
}

/**
 * Featherweight SVG spinner arc turning on an 18%-opacity ring (affectUI Spinner, MIT).
 */
export function createUsageSpinner(document: Document, size = 14): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "console-usage-spinner");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");

  const track = document.createElementNS(SVG_NS, "circle");
  track.setAttribute("cx", "8");
  track.setAttribute("cy", "8");
  track.setAttribute("r", "6");
  track.setAttribute("fill", "none");
  track.setAttribute("stroke", "currentColor");
  track.setAttribute("stroke-opacity", "0.18");
  track.setAttribute("stroke-width", "1.8");

  const arc = document.createElementNS(SVG_NS, "path");
  arc.setAttribute("d", "M8 2a6 6 0 0 1 6 6");
  arc.setAttribute("fill", "none");
  arc.setAttribute("stroke", "currentColor");
  arc.setAttribute("stroke-width", "1.8");
  arc.setAttribute("stroke-linecap", "round");

  svg.append(track, arc);
  return svg;
}

function skeletonBar(
  document: Document,
  width: string,
  height: string,
  options: { line?: boolean; radius?: string } = {},
): HTMLElement {
  const bar = h(document, "span", {
    className: "console-usage-skel",
    "aria-hidden": "true",
  });
  bar.style.width = width;
  bar.style.height = height;
  if (options.radius) bar.style.borderRadius = options.radius;
  if (!options.line) return bar;
  return h(document, "span", { className: "console-usage-skel__line", "aria-hidden": "true" }, bar);
}

function createProgressBar(
  document: Document,
  label: string,
): {
  element: HTMLElement;
  update(ratio: number | null, valueText?: string): void;
} {
  const fillEl = h(document, "div", { className: "console-usage-progress__fill" });
  const track = h(
    document,
    "div",
    {
      className: "console-usage-progress",
      role: "progressbar",
      "aria-label": label,
      "aria-valuemin": "0",
      "aria-valuemax": "100",
    },
    fillEl,
  );
  return {
    element: track,
    update(ratio: number | null, valueText?: string): void {
      if (ratio === null) {
        track.classList.add("is-indeterminate");
        track.removeAttribute("aria-valuenow");
        if (valueText) track.setAttribute("aria-valuetext", valueText);
        else track.removeAttribute("aria-valuetext");
        fillEl.style.removeProperty("--progress-rest");
        return;
      }
      const clamped = Math.min(Math.max(ratio, 0), 1);
      const pct = formatPercent(clamped);
      track.classList.remove("is-indeterminate");
      track.setAttribute("aria-valuenow", String(pct));
      track.setAttribute("aria-valuetext", valueText ?? `${pct}%`);
      fillEl.style.setProperty("--progress-rest", `${(1 - clamped) * 100}%`);
    },
  };
}

function readingRatio(reading: UsageReadingProgress | null): number | null {
  if (!reading || reading.sources <= 0) return null;
  return Math.min(Math.max(reading.read / reading.sources, 0), 1);
}

function formatPercent(ratio: number): number {
  if (ratio <= 0) return 0;
  if (ratio >= 1) return 100;
  return Math.min(99, Math.round(ratio * 100));
}

/**
 * Cold-start / empty-cache loading experience:
 * - Indexing card with affectUI spinner, tabular percentage, source count, local-only reassurance,
 *   Beautiful UI chevron dot-matrix scanning field, and a compact TuffUI fallback bar for mobile.
 * - Layout-matched affectUI skeletons underneath (tiles, optional trend block, session list rows).
 * - Delayed 150ms reveal prevents flashes when cached responses return in under ~100ms.
 */
export function createUsageColdLoadingView(
  document: Document,
  messages: ConsoleMessages["usageStatistics"],
  locale: string,
): UsageColdLoadingView {
  const titleText = h(
    document,
    "span",
    { className: "console-usage-index-card__title" },
    messages.indexingTitle,
  );
  const percentNumber = h(
    document,
    "span",
    { className: "console-usage-index-card__pct-value" },
    "",
  );
  const percentUnit = h(document, "span", { className: "console-usage-index-card__pct-unit" }, "%");
  const percentRow = h(
    document,
    "div",
    { className: "console-usage-index-card__pct" },
    percentNumber,
    percentUnit,
  );
  const detailText = h(
    document,
    "p",
    { className: "console-usage-index-card__meta" },
    messages.indexingDiscovering,
  );
  const privacyText = h(
    document,
    "p",
    { className: "console-usage-index-card__privacy" },
    messages.indexingLocalOnly,
  );

  // Dot-matrix field (Beautiful UI Dots chevron wavefront expanded to 18x6).
  const dots: { col: number; el: HTMLElement }[] = [];
  const matrix = h(document, "div", {
    className: "console-usage-matrix",
    "aria-hidden": "true",
  });
  for (let row = 0; row < MATRIX_ROWS; row += 1) {
    for (let col = 0; col < MATRIX_COLS; col += 1) {
      const delayMs = Math.round((col + Math.abs(row - MATRIX_MID_ROW)) * 45);
      const dot = h(document, "span", {
        className: "console-usage-matrix__dot",
        "data-state": "sweep",
      });
      dot.style.setProperty("--dot-delay", `${delayMs}ms`);
      dots.push({ col, el: dot });
      matrix.append(dot);
    }
  }

  const bar = createProgressBar(document, messages.indexingPercentLabel);
  bar.element.classList.add("console-usage-index-card__bar");

  const card = h(
    document,
    "section",
    { className: "console-usage-index-card", "aria-live": "polite" },
    h(
      document,
      "div",
      { className: "console-usage-index-card__info" },
      h(
        document,
        "div",
        { className: "console-usage-index-card__heading" },
        createUsageSpinner(document, 15),
        titleText,
      ),
      percentRow,
      detailText,
      privacyText,
      bar.element,
    ),
    matrix,
  );

  // Unified AffectUI Clean Hero Card skeleton (3-column hairline KPI strip + trend bars in one card).
  const tilesSkeleton = h(
    document,
    "div",
    {
      className: "console-usage-tiles console-usage-skel-tiles",
      "aria-hidden": "true",
    },
    h(
      document,
      "div",
      { className: "console-usage-tile" },
      skeletonBar(document, "30%", "11px", { line: true }),
      skeletonBar(document, "58%", "26px", { radius: "6px" }),
      skeletonBar(document, "72%", "11px", { line: true }),
    ),
    h(
      document,
      "div",
      { className: "console-usage-tile" },
      skeletonBar(document, "36%", "11px", { line: true }),
      skeletonBar(document, "50%", "26px", { radius: "6px" }),
      skeletonBar(document, "86%", "11px", { line: true }),
    ),
    h(
      document,
      "div",
      { className: "console-usage-tile" },
      skeletonBar(document, "44%", "11px", { line: true }),
      skeletonBar(document, "40%", "26px", { radius: "6px" }),
      skeletonBar(document, "74%", "11px", { line: true }),
    ),
  );

  // Trend sub-section inside the Hero Card (hidden for `today`, matching renderTrendPanel).
  const trendBars = [34, 52, 40, 68, 56, 82, 62, 48, 76, 60, 44, 70];
  const trendSkeleton = h(
    document,
    "div",
    { className: "console-usage-hero__trend console-usage-skel-panel", "aria-hidden": "true" },
    h(
      document,
      "div",
      { className: "console-usage-card__header is-inset" },
      skeletonBar(document, "64px", "14px", { line: true }),
      skeletonBar(document, "148px", "26px", { radius: "7px" }),
    ),
    h(
      document,
      "div",
      { className: "console-usage-card__body" },
      h(
        document,
        "div",
        { className: "console-usage-skel-bars" },
        ...trendBars.map((heightPct) =>
          skeletonBar(document, "100%", `${heightPct}%`, { radius: "3px 3px 1px 1px" }),
        ),
      ),
    ),
  );

  const heroSkeleton = h(
    document,
    "section",
    { className: "console-usage-card", "aria-hidden": "true" },
    tilesSkeleton,
    trendSkeleton,
  );

  // Breakdown single-layer card skeleton.
  const breakdownRows = [
    ["34%", "72px"],
    ["28%", "64px"],
    ["40%", "78px"],
    ["30%", "60px"],
  ] as const;
  const breakdownSkeleton = h(
    document,
    "section",
    { className: "console-usage-card", "aria-hidden": "true" },
    h(
      document,
      "div",
      { className: "console-usage-card__header" },
      skeletonBar(document, "210px", "18px", { radius: "5px" }),
    ),
    h(
      document,
      "div",
      { className: "console-usage-skel-list" },
      ...breakdownRows.map(([primary, right]) =>
        h(
          document,
          "div",
          { className: "console-usage-skel-row" },
          skeletonBar(document, primary, "12px", { line: true }),
          skeletonBar(document, right, "12px", { line: true }),
        ),
      ),
    ),
  );

  // Heatmap single-layer card skeleton.
  const heatmapSkeleton = h(
    document,
    "section",
    { className: "console-usage-card", "aria-hidden": "true" },
    h(
      document,
      "div",
      { className: "console-usage-card__header" },
      skeletonBar(document, "72px", "14px", { line: true }),
    ),
    h(
      document,
      "div",
      { className: "console-usage-card__body" },
      h(
        document,
        "div",
        { className: "console-usage-skel-heatmap" },
        ...Array.from({ length: 24 }, () =>
          skeletonBar(document, "100%", "18px", { radius: "4px" }),
        ),
      ),
    ),
  );

  // Sessions single-layer card skeleton.
  const sessionRows = [
    ["44%", "72px"],
    ["36%", "64px"],
    ["40%", "68px"],
  ] as const;
  const sessionsSkeleton = h(
    document,
    "section",
    { className: "console-usage-card", "aria-hidden": "true" },
    h(
      document,
      "div",
      { className: "console-usage-card__header" },
      skeletonBar(document, "164px", "18px", { radius: "5px" }),
    ),
    h(
      document,
      "div",
      { className: "console-usage-skel-list" },
      ...sessionRows.map(([primary, right]) =>
        h(
          document,
          "div",
          { className: "console-usage-skel-row" },
          skeletonBar(document, primary, "12px", { line: true }),
          skeletonBar(document, right, "12px", { line: true }),
        ),
      ),
    ),
  );

  const root = h(
    document,
    "div",
    {
      className: "console-usage-loading",
      role: "status",
      "aria-label": messages.loading,
    },
    card,
    heroSkeleton,
    breakdownSkeleton,
    heatmapSkeleton,
    sessionsSkeleton,
  );

  let lastFrontierCol = -2;
  let lastIndeterminate: boolean | null = null;

  function updateMatrix(ratio: number | null): void {
    const indeterminate = ratio === null;
    if (indeterminate) {
      if (lastIndeterminate === true) return;
      lastIndeterminate = true;
      lastFrontierCol = -2;
      for (const dot of dots) dot.el.dataset.state = "sweep";
      return;
    }
    const frontierCol = Math.min(MATRIX_COLS - 1, Math.floor(ratio * MATRIX_COLS));
    if (lastIndeterminate === false && lastFrontierCol === frontierCol) return;
    lastIndeterminate = false;
    lastFrontierCol = frontierCol;
    for (const dot of dots) {
      if (dot.col < frontierCol) {
        dot.el.dataset.state = "done";
      } else if (dot.col === frontierCol || (dot.col === frontierCol + 1 && ratio < 1)) {
        dot.el.dataset.state = "active";
      } else {
        dot.el.dataset.state = "idle";
      }
    }
  }

  return {
    element: root,
    update(options: ColdLoadingOptions): void {
      root.classList.toggle("is-delayed", options.delayReveal);
      trendSkeleton.hidden = options.range === "today";

      const ratio = readingRatio(options.reading);
      if (ratio === null || !options.reading) {
        percentRow.hidden = true;
        detailText.textContent = messages.indexingDiscovering;
        bar.update(null, messages.readingStart);
        updateMatrix(null);
        return;
      }

      const pct = formatPercent(ratio);
      percentRow.hidden = false;
      percentNumber.textContent = String(pct);
      const countText = fill(messages.indexingSources, {
        read: formatCount(options.reading.read, locale),
        sources: formatCount(options.reading.sources, locale),
      });
      detailText.textContent = countText;
      bar.update(ratio, `${pct}% · ${countText}`);
      updateMatrix(ratio);
    },
  };
}

/**
 * Compact incremental background-sync strip for warm states where dashboard data is already visible
 * (affectUI Spinner + TUFFUI ProgressBar, updated in-place so transitions never reset across polls).
 */
export function createUsageSyncBar(
  document: Document,
  messages: ConsoleMessages["usageStatistics"],
): UsageSyncBar {
  const label = h(
    document,
    "span",
    { className: "console-usage-sync__text" },
    messages.readingStart,
  );
  const pct = h(document, "span", { className: "console-usage-sync__pct" }, "");
  const bar = createProgressBar(document, messages.indexingPercentLabel);
  bar.element.classList.add("console-usage-sync__bar");

  const element = h(
    document,
    "div",
    { className: "console-usage-sync", role: "status" },
    h(
      document,
      "div",
      { className: "console-usage-sync__row" },
      h(
        document,
        "span",
        { className: "console-usage-sync__lead" },
        createUsageSpinner(document, 13),
        label,
      ),
      pct,
    ),
    bar.element,
  );

  return {
    element,
    update(reading: UsageReadingProgress): void {
      const ratio = readingRatio(reading);
      if (ratio === null) {
        label.textContent = messages.readingStart;
        pct.textContent = "";
        pct.hidden = true;
        bar.update(null, messages.readingStart);
        return;
      }
      const percentValue = formatPercent(ratio);
      const text = fill(messages.reading, {
        read: reading.read,
        sources: reading.sources,
      });
      label.textContent = text;
      pct.hidden = false;
      pct.textContent = `${percentValue}%`;
      bar.update(ratio, `${percentValue}% · ${text}`);
    },
  };
}

/** Compact multi-host pending status row with spinner. */
export function createHostLoadingStatus(document: Document, text: string): HTMLElement {
  return h(
    document,
    "div",
    { className: "console-usage-host-status", role: "status" },
    createUsageSpinner(document, 13),
    h(document, "span", {}, text),
  );
}
