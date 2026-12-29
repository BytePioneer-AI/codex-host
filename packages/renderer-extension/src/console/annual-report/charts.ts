import type { AnnualReportHourlyRow, AnnualReportResult } from "@codexhost/shared-contracts";

import { h } from "../dom.js";
import { fill } from "../usage/format.js";
import {
  createLaurelBranchSvg,
  createMiniPostageStampSvg,
  createScallopBgSvg,
  createStackedCoinsSvg,
  createTrainTicketIllustration,
  svgEl,
} from "./illustrations.js";
import {
  buildAnnualFiveBuckets,
  buildHeatmapGrid,
  buildMonthlyChartModel,
  formatAnnualDate,
  formatAnnualInteger,
  formatAnnualPercent,
  formatAnnualTokens,
  formatAnnualUsd,
  type AnnualReportFormatContext,
  type AnnualReportTheme,
  type ArchetypeDisplay,
} from "./model.js";

export { createTrainTicketIllustration };

/** Decorative translucent washi tape strip pinned to cards and tickets. */
export function createWashiTape(
  document: Document,
  variant: "blue" | "gold" | "peach" | "mint" | "purple" | "stripe",
  posClass: string,
): HTMLElement {
  return h(document, "span", {
    className: `ar-tape ar-tape--${variant} ${posClass}`,
    "aria-hidden": "true",
  });
}

/** Decorative tilted postage stamp frame with authentic perforated white border. */
export function createPostageStamp(
  document: Document,
  kind: "mountain-blue" | "pines-orange" | "moon-mountain" | "night-mountain",
  extraClass = "",
): HTMLElement {
  return h(
    document,
    "span",
    {
      className: extraClass ? `ar-stamp-tile ${extraClass}` : "ar-stamp-tile",
      "aria-hidden": "true",
    },
    createMiniPostageStampSvg(document, kind),
  );
}

/** Overlapping pair of miniature vintage stamps pinned to page corners (01, 02, 03, 05, 06). */
export function createCornerStampPair(
  document: Document,
  first: "mountain-blue" | "pines-orange" | "moon-mountain" | "night-mountain",
  second: "mountain-blue" | "pines-orange" | "moon-mountain" | "night-mountain",
  extraClass = "",
): HTMLElement {
  return h(
    document,
    "span",
    {
      className: extraClass ? `ar-stamp-pair ${extraClass}` : "ar-stamp-pair",
      "aria-hidden": "true",
    },
    createPostageStamp(document, first, "ar-stamp-tile--back"),
    createPostageStamp(document, second, "ar-stamp-tile--front"),
  );
}

export interface ScallopedStickerOptions {
  readonly variant: "wide" | "round";
  readonly theme: AnnualReportTheme;
  readonly kicker?: string | null;
  readonly primary: string;
  readonly secondary?: string | null;
  readonly showCoins?: boolean;
  readonly withLaurels?: boolean;
  readonly tapeVariant?: "blue" | "gold" | "mint" | null;
}

/**
 * 8-lobed scalloped die-cut emerald/teal sticker (02-partners, 04-midnight, 07-night-data).
 */
export function createScallopedSticker(
  document: Document,
  opts: ScallopedStickerOptions,
): HTMLElement {
  const isNight = opts.theme === "night";
  const body = h(
    document,
    "div",
    {
      className: `ar-scallop ar-scallop--${opts.variant}${isNight ? " is-night" : ""}`,
    },
    opts.tapeVariant ? createWashiTape(document, opts.tapeVariant, "ar-tape--top-center") : null,
    createScallopBgSvg(document, opts.variant, isNight),
    h(
      document,
      "div",
      { className: "ar-scallop__content" },
      opts.kicker ? h(document, "div", { className: "ar-scallop__kicker" }, opts.kicker) : null,
      h(
        document,
        "strong",
        {
          className:
            opts.primary.length >= 7 ? "ar-scallop__primary is-compact" : "ar-scallop__primary",
        },
        opts.primary,
      ),
      opts.secondary
        ? h(document, "div", { className: "ar-scallop__divider", "aria-hidden": "true" })
        : null,
      opts.secondary
        ? h(document, "div", { className: "ar-scallop__secondary" }, opts.secondary)
        : null,
      opts.showCoins !== false ? createStackedCoinsSvg(document) : null,
    ),
  );

  if (!opts.withLaurels) return body;
  return h(
    document,
    "div",
    { className: "ar-scallop-laurel-row" },
    createLaurelBranchSvg(document, "left", "#f0c96a"),
    body,
    createLaurelBranchSvg(document, "right", "#f0c96a"),
  );
}

/**
 * Warm cream flip calendar card with twin rings, orange header & 2x7 mini calendar grid (04-midnight).
 */
export function createFlipCalendarCard(
  document: Document,
  label: string,
  value: string,
): HTMLElement {
  const cells = Array.from({ length: 14 }, (_, idx) =>
    h(document, "span", {
      className: idx === 6 ? "ar-flip-cal__cell is-accent" : "ar-flip-cal__cell",
      "aria-hidden": "true",
    }),
  );
  return h(
    document,
    "div",
    { className: "ar-flip-cal" },
    createWashiTape(document, "mint", "ar-tape--top-right-cal"),
    h(
      document,
      "div",
      { className: "ar-flip-cal__rings", "aria-hidden": "true" },
      h(document, "span", { className: "ar-flip-cal__ring" }),
      h(document, "span", { className: "ar-flip-cal__ring" }),
    ),
    h(document, "div", { className: "ar-flip-cal__head" }, ""),
    h(
      document,
      "div",
      { className: "ar-flip-cal__body" },
      h(document, "span", { className: "ar-flip-cal__label" }, label),
      h(document, "strong", { className: "ar-flip-cal__val" }, value),
      h(document, "div", { className: "ar-flip-cal__grid", "aria-hidden": "true" }, ...cells),
    ),
  );
}

/** 5-bucket segmented Token composition bar with color-coded legend dots. */
export function createFiveBucketBar(
  document: Document,
  totals: AnnualReportResult["totals"],
  ctx: AnnualReportFormatContext,
  options: { compact?: boolean; showShare?: boolean } = {},
): HTMLElement {
  const buckets = buildAnnualFiveBuckets(totals, ctx.messages);
  const track = h(document, "div", { className: "ar-buckets__track" });
  for (const bucket of buckets) {
    const pct = Math.max(2, bucket.share * 100);
    const seg = h(document, "span", {
      className: "ar-buckets__seg",
      title: `${bucket.label}: ${formatAnnualTokens(bucket.tokens, ctx.locale)} (${formatAnnualPercent(bucket.share * 100, 1)})`,
    });
    seg.style.width = `${pct}%`;
    seg.style.backgroundColor = bucket.color;
    track.append(seg);
  }

  const legend = h(
    document,
    "div",
    { className: options.compact ? "ar-buckets__legend is-compact" : "ar-buckets__legend" },
    ...buckets.map((bucket) => {
      const dot = h(document, "span", { className: "ar-dot", "aria-hidden": "true" });
      dot.style.backgroundColor = bucket.color;
      const val =
        options.showShare || options.compact
          ? formatAnnualPercent(bucket.share * 100, 0)
          : `${formatAnnualPercent(bucket.share * 100, 0)} · ${formatAnnualTokens(bucket.tokens, ctx.locale)}`;
      return h(
        document,
        "span",
        { className: "ar-buckets__item" },
        dot,
        h(document, "span", { className: "ar-buckets__label" }, `${bucket.label} ${val}`),
      );
    }),
  );

  return h(
    document,
    "div",
    { className: "ar-buckets" },
    !options.compact
      ? h(document, "div", { className: "ar-buckets__title" }, ctx.messages.fiveBucketsTitle)
      : null,
    track,
    legend,
  );
}

/** Interactive 365-day punched / perforated heatmap wall with hover tooltip. */
export function createHeatmapCalendar(
  document: Document,
  report: AnnualReportResult,
  ctx: AnnualReportFormatContext,
  options: { showUsd: boolean; compact?: boolean },
): HTMLElement {
  const grid = buildHeatmapGrid(report.year, report.daily);
  const cellSize = options.compact ? 7 : 9;
  const gap = options.compact ? 2 : 2.4;
  const step = cellSize + gap;
  const topLabelH = 15;
  const svgW = grid.weeks * step;
  const svgH = topLabelH + 7 * step;

  const svg = svgEl(document, "svg", {
    class: "ar-heatmap__svg",
    viewBox: `0 0 ${svgW} ${svgH}`,
    role: "img",
    "aria-label": fill(ctx.messages.heatmapTitle, { year: report.year }),
  });

  for (const ms of grid.monthStarts) {
    const label = ctx.messages.monthLabels[ms.month] ?? String(ms.month + 1);
    svg.append(
      svgEl(
        document,
        "text",
        {
          class: "ar-heatmap__month",
          x: ms.week * step,
          y: 10,
        },
        label,
      ),
    );
  }

  const tooltip = h(document, "div", {
    className: "ar-heatmap__tooltip",
    role: "status",
    "aria-live": "polite",
  });
  tooltip.textContent = fill(ctx.messages.heatmapSummary, {
    active: formatAnnualInteger(report.streaks.activeDays, ctx.locale),
    streak: formatAnnualInteger(report.streaks.longestStreak, ctx.locale),
  });

  const describeCell = (date: string, row: AnnualReportResult["daily"][number] | null): string => {
    const prettyDate = formatAnnualDate(date, ctx.locale);
    if (!row || (row.tokens === 0 && row.requests === 0)) {
      return `${prettyDate} · 0`;
    }
    const base = fill(ctx.messages.heatmapTooltip, {
      date: prettyDate,
      tokens: formatAnnualTokens(row.tokens, ctx.locale),
      requests: formatAnnualInteger(row.requests, ctx.locale),
    });
    return options.showUsd && row.costUsd > 0 ? `${base} · ${formatAnnualUsd(row.costUsd)}` : base;
  };

  for (const cell of grid.cells) {
    const rect = svgEl(document, "rect", {
      class: `ar-heatmap__cell is-l${cell.level}`,
      x: cell.week * step,
      y: topLabelH + cell.dayOfWeek * step,
      width: cellSize,
      height: cellSize,
      rx: 2,
      "data-heatmap-date": cell.date,
    });
    const text = describeCell(cell.date, cell.row);
    rect.append(svgEl(document, "title", {}, text));
    rect.addEventListener("mouseenter", () => {
      tooltip.textContent = text;
    });
    svg.append(rect);
  }

  const legend = h(
    document,
    "div",
    { className: "ar-heatmap__legend" },
    h(document, "span", {}, ctx.messages.heatmapLess),
    ...([0, 1, 2, 3, 4] as const).map((lvl) =>
      h(document, "span", { className: `ar-heatmap__swatch is-l${lvl}`, "aria-hidden": "true" }),
    ),
    h(document, "span", {}, ctx.messages.heatmapMore),
  );

  return h(
    document,
    "div",
    { className: "ar-heatmap" },
    h(document, "div", { className: "ar-heatmap__scroll" }, svg),
    h(document, "div", { className: "ar-heatmap__footer" }, tooltip, legend),
  );
}

/** 24-hour coding clock bar chart highlighting late-night (23:00–04:59) hours. */
export function createHourlyClockChart(
  document: Document,
  hourly: readonly AnnualReportHourlyRow[],
): SVGSVGElement {
  const byHour = new Map(hourly.map((row) => [row.hour, row] as const));
  const counts = Array.from({ length: 24 }, (_, hr) => byHour.get(hr)?.requests ?? 0);
  const maxVal = Math.max(1, ...counts);

  const w = 240;
  const hPx = 84;
  const plotH = 62;
  const barW = 7;
  const gap = 3;

  const svg = svgEl(document, "svg", {
    class: "ar-clock-svg",
    viewBox: `0 0 ${w} ${hPx}`,
    role: "img",
    "aria-hidden": "true",
  });

  svg.append(
    svgEl(document, "line", {
      class: "ar-clock-svg__axis",
      x1: 0,
      y1: plotH + 2,
      x2: w,
      y2: plotH + 2,
    }),
  );

  for (let hr = 0; hr < 24; hr++) {
    const val = counts[hr] ?? 0;
    const barH = val > 0 ? Math.max(4, Math.round((val / maxVal) * (plotH - 4))) : 2;
    const isLate = hr >= 23 || hr < 5;
    svg.append(
      svgEl(document, "rect", {
        class: isLate ? "ar-clock-svg__bar is-night" : "ar-clock-svg__bar",
        x: hr * (barW + gap) + 1,
        y: plotH + 2 - barH,
        width: barW,
        height: barH,
        rx: 2,
      }),
    );
  }

  for (const [hr, label] of [
    [0, "00"],
    [6, "06"],
    [12, "12"],
    [18, "18"],
    [23, "24"],
  ] as const) {
    svg.append(
      svgEl(
        document,
        "text",
        {
          class: "ar-clock-svg__tick",
          x: hr * (barW + gap) + 4,
          y: hPx - 3,
          "text-anchor": hr === 0 ? "start" : hr === 23 ? "end" : "middle",
        },
        label,
      ),
    );
  }

  return svg;
}

/** 12-month stacked Harness bar chart (07-night-data glowing rounded stacked style in Night). */
export function createMonthlyMigrationChart(
  document: Document,
  report: AnnualReportResult,
  ctx: AnnualReportFormatContext,
  options: { compact?: boolean } = {},
): HTMLElement {
  const otherLabel = ctx.locale.startsWith("zh") ? "其他" : "Other";
  const model = buildMonthlyChartModel(report, ctx.harnessName, otherLabel);

  const w = 360;
  const hPx = options.compact ? 114 : 142;
  const plotTop = 10;
  const plotH = options.compact ? 84 : 106;
  const colW = w / 12;
  const barW = options.compact ? 17 : 20;

  const svg = svgEl(document, "svg", {
    class: "ar-monthly-svg",
    viewBox: `0 0 ${w} ${hPx}`,
    role: "img",
    "aria-label": fill(ctx.messages.migrationChartTitle, { count: report.byHarness.length }),
  });

  for (let i = 0; i < 4; i++) {
    const gy = plotTop + (plotH / 3) * i;
    svg.append(
      svgEl(document, "line", {
        class: "ar-monthly-svg__grid",
        x1: 4,
        y1: gy,
        x2: w - 4,
        y2: gy,
      }),
    );
  }

  for (let idx = 0; idx < model.columns.length; idx++) {
    const col = model.columns[idx]!;
    const cx = idx * colW + colW / 2;
    const x = cx - barW / 2;
    const totalH = model.maxTotal > 0 ? (col.total / model.maxTotal) * (plotH - 4) : 0;

    let yCursor = plotTop + plotH;
    for (let sIdx = 0; sIdx < col.segments.length; sIdx++) {
      const seg = col.segments[sIdx]!;
      const segH = col.total > 0 ? Math.max(2.5, (seg.value / col.total) * totalH) : 0;
      yCursor -= segH;
      const isTop = sIdx === col.segments.length - 1;
      svg.append(
        svgEl(document, "rect", {
          x,
          y: Math.max(plotTop, yCursor),
          width: barW,
          height: segH,
          rx: isTop ? 3.5 : 0,
          fill: seg.color,
        }),
      );
    }

    svg.append(
      svgEl(
        document,
        "text",
        {
          class: "ar-monthly-svg__tick",
          x: cx,
          y: hPx - 4,
          "text-anchor": "middle",
        },
        String(col.month),
      ),
    );
  }

  const legend = h(
    document,
    "div",
    { className: "ar-monthly__legend" },
    ...model.series.map((item) => {
      const dot = h(document, "span", {
        className: "ar-dot ar-dot--square",
        "aria-hidden": "true",
      });
      dot.style.backgroundColor = item.color;
      return h(
        document,
        "span",
        { className: "ar-monthly__item" },
        dot,
        h(document, "span", {}, `${item.label} ${formatAnnualPercent(item.share * 100, 0)}`),
      );
    }),
  );

  return h(document, "div", { className: "ar-monthly" }, svg, legend);
}

/**
 * Grand hexagonal/arched gilded laurel annual archetype crest (1:1 04-midnight.png).
 */
export function createArchetypeCrest(
  document: Document,
  primary: ArchetypeDisplay,
  secondary: readonly ArchetypeDisplay[],
  labelText: string,
  theme: AnnualReportTheme,
): HTMLElement {
  const isNight = theme === "night";
  const laurelColor = isNight ? "#f0ca72" : "#c64c38";

  const secondaryRow =
    secondary.length > 0
      ? h(
          document,
          "div",
          { className: "ar-crest__badges" },
          ...secondary.map((badge) =>
            h(document, "span", { className: "ar-crest__badge", title: badge.reason }, badge.title),
          ),
        )
      : null;

  return h(
    document,
    "div",
    {
      className: isNight ? "ar-crest is-night" : "ar-crest is-day",
      "data-annual-archetype": primary.id,
    },
    h(
      document,
      "div",
      { className: "ar-crest__star-row", "aria-hidden": "true" },
      h(document, "span", { className: "ar-crest__rule" }),
      h(document, "span", { className: "ar-crest__star" }, "★"),
      h(document, "span", { className: "ar-crest__rule" }),
    ),
    h(
      document,
      "div",
      { className: "ar-crest__body" },
      createLaurelBranchSvg(document, "left", laurelColor),
      h(
        document,
        "div",
        { className: "ar-crest__center" },
        h(document, "div", { className: "ar-crest__label" }, labelText),
        h(document, "div", { className: "ar-crest__title" }, primary.title),
        h(document, "div", { className: "ar-crest__subtitle" }, primary.subtitle),
        h(document, "div", { className: "ar-crest__reason" }, primary.reason),
        secondaryRow,
      ),
      createLaurelBranchSvg(document, "right", laurelColor),
    ),
    h(
      document,
      "div",
      { className: "ar-crest__star-row ar-crest__star-row--bottom", "aria-hidden": "true" },
      h(document, "span", { className: "ar-crest__rule" }),
      h(document, "span", { className: "ar-crest__star" }, "★"),
      h(document, "span", { className: "ar-crest__rule" }),
    ),
  );
}
