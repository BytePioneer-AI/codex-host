import type { AnnualReportHourlyRow, AnnualReportResult } from "@codexhost/shared-contracts";

import { h } from "../dom.js";
import { fill } from "../usage/format.js";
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

const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl<K extends keyof SVGElementTagNameMap>(
  document: Document,
  tag: K,
  attrs: Record<string, string | number>,
  ...children: (SVGElement | string)[]
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const child of children) {
    if (typeof child === "string") el.append(document.createTextNode(child));
    else el.append(child);
  }
  return el;
}

/** Decorative translucent washi tape strip pinned to cards and tickets. */
export function createWashiTape(
  document: Document,
  variant: "blue" | "gold" | "peach" | "mint" | "stripe",
  posClass: string,
): HTMLElement {
  return h(document, "span", {
    className: `ar-tape ar-tape--${variant} ${posClass}`,
    "aria-hidden": "true",
  });
}

/**
 * Vintage Compute Express train & mountain vector illustration for the boarding ticket.
 * Adapts palette between Day Cream (terracotta hills & train) and Midnight Starlight (starry sky & headlight).
 */
export function createTrainTicketIllustration(
  document: Document,
  theme: AnnualReportTheme,
): SVGSVGElement {
  const isNight = theme === "night";
  const sky = isNight ? "#162a45" : "#faf4e6";
  const farHill = isNight ? "#213c5c" : "#3a6994";
  const nearHill = isNight ? "#2c4c70" : "#df7d44";
  const trainBody = isNight ? "#df723b" : "#1c3654";
  const trainTrim = isNight ? "#f5cf76" : "#f7eedb";
  const track = isNight ? "#8aaad0" : "#253d59";

  const svg = svgEl(document, "svg", {
    class: "ar-train-svg",
    viewBox: "0 0 320 92",
    role: "img",
    "aria-hidden": "true",
  });

  svg.append(svgEl(document, "rect", { x: 0, y: 0, width: 320, height: 92, rx: 6, fill: sky }));

  if (isNight) {
    for (const [cx, cy, r] of [
      [28, 18, 1.4],
      [62, 12, 1.1],
      [112, 20, 1.6],
      [158, 14, 1.2],
      [212, 22, 1.5],
      [268, 15, 1.3],
      [296, 26, 1.1],
    ] as const) {
      svg.append(svgEl(document, "circle", { cx, cy, r, fill: "#f6d98a", opacity: 0.9 }));
    }
    svg.append(
      svgEl(document, "path", {
        d: "M 42 54 Q 142 18 242 42",
        fill: "none",
        stroke: "#f4d284",
        "stroke-width": 1.2,
        "stroke-dasharray": "3 4",
        opacity: 0.45,
      }),
    );
  } else {
    svg.append(
      svgEl(document, "path", {
        d: "M108 32c0-6 6-10 13-9 3-6 12-9 19-5 5-5 15-4 19 2 7-1 13 4 13 10 0 5-5 9-11 9h-43c-6 0-10-3-10-7Z",
        fill: "none",
        stroke: "#e07b42",
        "stroke-width": 2,
        "stroke-linecap": "round",
      }),
    );
    for (const [x, y] of [
      [234, 22],
      [252, 30],
      [266, 18],
    ] as const) {
      svg.append(
        svgEl(document, "path", {
          d: `M${x} ${y - 4}v8M${x - 4} ${y}h8`,
          stroke: "#df783c",
          "stroke-width": 1.8,
          "stroke-linecap": "round",
        }),
      );
    }
  }

  // Mountains
  svg.append(
    svgEl(document, "path", {
      d: "M0 72 L46 34 L94 64 L138 42 L188 72 Z",
      fill: farHill,
      opacity: isNight ? 0.95 : 0.9,
    }),
    svgEl(document, "path", {
      d: "M0 78 Q58 52 126 70 T250 66 L320 76 L320 92 L0 92 Z",
      fill: nearHill,
      opacity: isNight ? 0.72 : 0.88,
    }),
  );

  // Railway tracks
  svg.append(
    svgEl(document, "path", {
      d: "M18 82 Q158 72 308 84",
      fill: "none",
      stroke: track,
      "stroke-width": 2.4,
    }),
    svgEl(document, "path", {
      d: "M10 88 Q158 79 314 90",
      fill: "none",
      stroke: track,
      "stroke-width": 1.6,
      "stroke-dasharray": "6 5",
    }),
  );

  // Express train cars + locomotive
  svg.append(
    svgEl(document, "rect", { x: 46, y: 63, width: 42, height: 15, rx: 3, fill: trainBody }),
    svgEl(document, "rect", { x: 92, y: 61, width: 48, height: 17, rx: 3, fill: trainBody }),
    svgEl(document, "rect", { x: 144, y: 58, width: 52, height: 20, rx: 3, fill: trainBody }),
    // Locomotive nose
    svgEl(document, "path", {
      d: "M200 54 h46 c9 0 18 7 22 16 l4 8 h-72 Z",
      fill: trainBody,
    }),
    // Cabin stripe & windows
    svgEl(document, "rect", { x: 52, y: 67, width: 10, height: 5, rx: 1, fill: trainTrim }),
    svgEl(document, "rect", { x: 68, y: 67, width: 10, height: 5, rx: 1, fill: trainTrim }),
    svgEl(document, "rect", { x: 99, y: 65, width: 11, height: 6, rx: 1, fill: trainTrim }),
    svgEl(document, "rect", { x: 116, y: 65, width: 11, height: 6, rx: 1, fill: trainTrim }),
    svgEl(document, "rect", { x: 151, y: 63, width: 12, height: 6, rx: 1, fill: trainTrim }),
    svgEl(document, "rect", { x: 169, y: 63, width: 12, height: 6, rx: 1, fill: trainTrim }),
    svgEl(document, "rect", { x: 208, y: 59, width: 16, height: 7, rx: 1.5, fill: trainTrim }),
    svgEl(document, "rect", { x: 230, y: 60, width: 14, height: 6, rx: 1.5, fill: trainTrim }),
    svgEl(document, "rect", {
      x: 46,
      y: 74,
      width: 222,
      height: 2.5,
      fill: trainTrim,
      opacity: 0.75,
    }),
  );

  // Night headlight beam
  if (isNight) {
    svg.append(
      svgEl(document, "path", {
        d: "M269 68 L318 58 L318 82 Z",
        fill: "#f8dc8c",
        opacity: 0.28,
      }),
      svgEl(document, "circle", { cx: 267, cy: 69, r: 3.2, fill: "#fff2bf" }),
    );
  }

  return svg;
}

/** 5-bucket segmented Token composition bar with color-coded legend dots. */
export function createFiveBucketBar(
  document: Document,
  totals: AnnualReportResult["totals"],
  ctx: AnnualReportFormatContext,
  options: { compact?: boolean } = {},
): HTMLElement {
  const buckets = buildAnnualFiveBuckets(totals, ctx.messages);
  const track = h(document, "div", { className: "ar-buckets__track" });
  for (const bucket of buckets) {
    const pct = Math.max(1.5, bucket.share * 100);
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
      const val = options.compact
        ? formatAnnualPercent(bucket.share * 100, 0)
        : formatAnnualTokens(bucket.tokens, ctx.locale);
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

/** Interactive 365-day loose-leaf punched heatmap wall with hover/focus tooltip. */
export function createHeatmapCalendar(
  document: Document,
  report: AnnualReportResult,
  ctx: AnnualReportFormatContext,
  options: { showUsd: boolean; compact?: boolean },
): HTMLElement {
  const grid = buildHeatmapGrid(report.year, report.daily);
  const cellSize = options.compact ? 7 : 9;
  const gap = options.compact ? 2 : 2.5;
  const step = cellSize + gap;
  const topLabelH = 14;
  const svgW = grid.weeks * step;
  const svgH = topLabelH + 7 * step;

  const svg = svgEl(document, "svg", {
    class: "ar-heatmap__svg",
    viewBox: `0 0 ${svgW} ${svgH}`,
    role: "img",
    "aria-label": fill(ctx.messages.heatmapTitle, { year: report.year }),
  });

  // Month labels along top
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

  // Baseline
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

/** 12-month stacked Harness bar chart (gracefully renders single-series trend for U2). */
export function createMonthlyMigrationChart(
  document: Document,
  report: AnnualReportResult,
  ctx: AnnualReportFormatContext,
  options: { compact?: boolean } = {},
): HTMLElement {
  const otherLabel = ctx.locale.startsWith("zh") ? "其他" : "Other";
  const model = buildMonthlyChartModel(report, ctx.harnessName, otherLabel);

  const w = 360;
  const hPx = options.compact ? 112 : 138;
  const plotTop = 10;
  const plotH = options.compact ? 82 : 104;
  const colW = w / 12;
  const barW = options.compact ? 16 : 19;

  const svg = svgEl(document, "svg", {
    class: "ar-monthly-svg",
    viewBox: `0 0 ${w} ${hPx}`,
    role: "img",
    "aria-label": fill(ctx.messages.migrationChartTitle, { count: report.byHarness.length }),
  });

  // Subtle horizontal notebook guide lines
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
      const segH = col.total > 0 ? Math.max(2, (seg.value / col.total) * totalH) : 0;
      yCursor -= segH;
      const isTop = sIdx === col.segments.length - 1;
      svg.append(
        svgEl(document, "rect", {
          x,
          y: Math.max(plotTop, yCursor),
          width: barW,
          height: segH,
          rx: isTop ? 3 : 0,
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
      const dot = h(document, "span", { className: "ar-dot", "aria-hidden": "true" });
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

/** Deterministic annual archetype crest (gold laurel in Night skin, crimson rubber stamp in Day skin). */
export function createArchetypeCrest(
  document: Document,
  primary: ArchetypeDisplay,
  secondary: readonly ArchetypeDisplay[],
  labelText: string,
  theme: AnnualReportTheme,
): HTMLElement {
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
      className: theme === "night" ? "ar-crest is-night" : "ar-crest is-day",
      "data-annual-archetype": primary.id,
    },
    h(document, "div", { className: "ar-crest__label" }, labelText),
    h(document, "div", { className: "ar-crest__title" }, primary.title),
    h(document, "div", { className: "ar-crest__subtitle" }, primary.subtitle),
    h(document, "div", { className: "ar-crest__reason" }, primary.reason),
    secondaryRow,
  );
}
