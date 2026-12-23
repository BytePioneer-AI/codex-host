import { h } from "../dom.js";
import { focusKey, tooltipCard, tooltipLine } from "./controls.js";
import {
  addTotals,
  axisValue,
  emptyTotals,
  formatMeasure,
  measured,
  niceCeiling,
  percent,
  type Measure,
  type Totals,
} from "./format.js";

const SVG = "http://www.w3.org/2000/svg";
const DOT_MATRIX_ROWS = 5;

function svg(document: Document, tag: string, attributes: Record<string, string | number>) {
  const element = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  return element;
}

/** Categorical slots in fixed order (validated light and dark); the last series is "Others". */
export const SERIES_COLORS = [
  "var(--usage-series-1)",
  "var(--usage-series-2)",
  "var(--usage-series-3)",
  "var(--usage-series-4)",
  "var(--usage-series-5)",
];
export const OTHERS_COLOR = "var(--usage-series-other)";

export interface Series {
  key: string;
  label: string;
  color: string;
  /** Formatted range total displayed on the right of the compact legend strip. */
  valueText?: string;
  /** True when the chart is actively filtered to this series. */
  active?: boolean;
}

export interface Bucket {
  /** A date for daily buckets, the first date for weeks and months. */
  key: string;
  short: string;
  long: string;
  totals: Totals;
  series: Map<string, Totals>;
}

/** Hover and keyboard position kept across re-renders, so polling does not drop the tooltip. */
export interface ChartPointer {
  index: number;
  x: number;
}

export interface TrendOptions {
  key: string;
  locale?: string;
  buckets: Bucket[];
  series: Series[];
  measure: Measure;
  labels: Record<"cost" | "tokens" | "hint", string> & { todayPartial?: string };
  /** Bucket key representing the current in-progress period; renders solid and is marked with data-today. */
  todayKey?: string | null;
  /** Bucket key that is selected, if any; other buckets dim. */
  selected: string | null;
  /** Called with a bucket key to select, or null to clear; absent when buckets cannot be picked. */
  onSelect?: (key: string | null) => void;
  /** Called with a series key when its legend entry is clicked. */
  onSeries?: (key: string) => void;
  pointer: ChartPointer;
  /** Cleans up ResizeObserver, resize listeners and scheduled animation frames on teardown. */
  signal?: AbortSignal;
}

/**
 * UsageSummary-style stacked columns of one measure over time, with round-number gridlines,
 * spaced date ticks, hover column dimming, compact bottom Harness legend strip, and keyboard
 * navigation.
 */
export function trendChart(document: Document, options: TrendOptions): HTMLElement {
  const { buckets, series, measure, pointer } = options;
  const width = 720;
  const height = 196;
  const top = 10;
  const bottom = 22;
  const baseY = height - bottom;
  const values = buckets.map((bucket) => measured(bucket.totals, measure));
  const ceiling = niceCeiling(Math.max(0, ...values));
  const axisLabels = [0, 0.5, 1].map((fraction) =>
    axisValue(measure, ceiling * fraction, options.locale),
  );
  // Chinese units take more horizontal space than K/M/B; keep the labels inside the SVG.
  const left =
    measure === "tokens" && /^zh(?:-|$)/iu.test(options.locale ?? "en")
      ? Math.max(46, ...axisLabels.map((label) => label.length * 8 + 16))
      : 46;
  const plot = width - left;
  const slot = plot / Math.max(buckets.length, 1);
  const bar = Math.max(2, Math.min(28, slot * 0.72));
  const chart = svg(document, "svg", {
    viewBox: `0 0 ${width} ${height}`,
    class: "console-usage-chart",
    "aria-hidden": "true",
  });

  for (const fraction of [0, 0.5, 1]) {
    const y = baseY - (baseY - top) * fraction;
    chart.append(
      svg(document, "line", {
        x1: left,
        x2: width,
        y1: y,
        y2: y,
        class: fraction === 0 ? "console-usage-chart__axis" : "console-usage-chart__grid",
      }),
    );
    const label = svg(document, "text", {
      x: left - 8,
      y: y + 4,
      "text-anchor": "end",
      class: "console-usage-chart__label",
    });
    label.textContent = axisValue(measure, ceiling * fraction, options.locale);
    chart.append(label);
  }

  const columns: SVGGElement[] = buckets.map((bucket, index) => {
    const isToday = Boolean(options.todayKey) && bucket.key === options.todayKey;
    const group = svg(document, "g", {
      class: isToday ? "console-usage-chart__column is-today" : "console-usage-chart__column",
      ...(isToday ? { "data-today": "true" } : {}),
    }) as SVGGElement;
    if (options.selected !== null) {
      group.classList.toggle("is-dimmed", bucket.key !== options.selected);
    }
    const x = left + index * slot + (slot - bar) / 2;
    let y = baseY;
    const stack = series
      .map((item) => ({
        item,
        value: measured(bucket.series.get(item.key) ?? emptyTotals(), measure),
      }))
      .filter(({ value }) => value > 0);
    stack.forEach(({ item, value }, position) => {
      const segment = Math.max(
        position === stack.length - 1 ? 2 : 0,
        ((baseY - top) * value) / ceiling,
      );
      if (segment <= 0) return;
      const topY = y - segment;
      const isTop = position === stack.length - 1;
      const radius = isTop ? Math.min(3, bar / 2, segment) : 0;
      const d =
        `M${x},${y}V${topY + radius}Q${x},${topY} ${x + radius},${topY}` +
        `H${x + bar - radius}Q${x + bar},${topY} ${x + bar},${topY + radius}V${y}Z`;
      // Rounded at the data end only; a 0.5px surface hairline separates stacked segments cleanly.
      group.append(
        svg(document, "path", {
          d,
          class: "console-usage-chart__bar",
          fill: item.color,
        }),
      );
      y = topY;
    });
    chart.append(group);
    return group;
  });

  const step = Math.max(1, Math.ceil(buckets.length / 6));
  const ticks = new Set<number>();
  for (let index = 0; index < buckets.length; index += step) ticks.add(index);
  if (buckets.length > 1) {
    for (const index of ticks) if (buckets.length - 1 - index < step * 0.6) ticks.delete(index);
    ticks.add(buckets.length - 1);
  }
  for (const index of ticks) {
    const bucket = buckets[index];
    if (!bucket) continue;
    const isLast = index === buckets.length - 1 && buckets.length > 1;
    const isFirst = index === 0;
    const label = svg(document, "text", {
      x: isLast ? width : isFirst ? left : left + index * slot + slot / 2,
      y: height - 5,
      "text-anchor": isLast ? "end" : isFirst ? "start" : "middle",
      class: "console-usage-chart__label",
    });
    label.textContent = bucket.short;
    chart.append(label);
  }

  const wrapper = focusKey(
    h(document, "div", {
      className: options.onSelect
        ? "console-usage-chart-wrap is-selectable"
        : "console-usage-chart-wrap",
      tabindex: "0",
      role: "group",
      "aria-label": options.onSelect ? options.labels.hint : (buckets.at(-1)?.long ?? ""),
    }),
    `${options.key}:chart`,
  );
  wrapper.append(chart);
  const tooltip = tooltipCard(document, wrapper, options.signal);

  const visibleLegendSeries = series.filter((item) => item.label.length > 0);
  const legend =
    visibleLegendSeries.length > 0
      ? h(
          document,
          "div",
          { className: "console-usage-legend" },
          ...visibleLegendSeries.map((item) => {
            const swatch = h(document, "i", {
              className: "console-usage-swatch",
              "aria-hidden": "true",
            });
            swatch.style.background = item.color;
            const interactive = Boolean(options.onSeries) && visibleLegendSeries.length > 1;
            const entry = h(
              document,
              interactive ? "button" : "span",
              {
                className: item.active
                  ? "console-usage-legend__item is-active"
                  : "console-usage-legend__item",
                type: interactive ? "button" : undefined,
                "aria-pressed": interactive ? (item.active ? "true" : "false") : undefined,
              },
              swatch,
              h(document, "span", { className: "console-usage-legend__name" }, item.label),
              item.valueText
                ? h(document, "span", { className: "console-usage-legend__value" }, item.valueText)
                : null,
            );
            if (interactive) {
              entry.addEventListener("click", () => options.onSeries?.(item.key));
              focusKey(entry, `${options.key}:legend:${item.key}`);
            }
            return entry;
          }),
        )
      : null;

  const view = document.defaultView;
  let geom: { chartLeft: number; chartWidth: number; wrapLeft: number } | null = null;
  let renderedIndex = -1;
  let moveRaf: number | null = null;
  let restoreRaf: number | null = null;
  let pendingClientX = 0;

  const invalidateGeom = (): void => {
    geom = null;
    tooltip.invalidate();
  };
  const readGeom = (): { chartLeft: number; chartWidth: number; wrapLeft: number } => {
    if (!geom) {
      const chartBox = chart.getBoundingClientRect();
      const wrapBox = wrapper.getBoundingClientRect();
      geom = {
        chartLeft: chartBox.left,
        chartWidth: chartBox.width,
        wrapLeft: wrapBox.left,
      };
    }
    return geom;
  };
  let observer: ResizeObserver | null = null;
  if (typeof ResizeObserver === "function") {
    observer = new ResizeObserver(invalidateGeom);
    observer.observe(wrapper);
    observer.observe(chart);
  }
  view?.addEventListener("resize", invalidateGeom);

  const cancelPendingMove = (): void => {
    if (moveRaf !== null) {
      (view?.cancelAnimationFrame ?? cancelAnimationFrame)(moveRaf);
      moveRaf = null;
    }
  };
  options.signal?.addEventListener(
    "abort",
    () => {
      cancelPendingMove();
      if (restoreRaf !== null) {
        (view?.cancelAnimationFrame ?? cancelAnimationFrame)(restoreRaf);
        restoreRaf = null;
      }
      observer?.disconnect();
      observer = null;
      view?.removeEventListener("resize", invalidateGeom);
    },
    { once: true },
  );

  const xOf = (index: number): number => {
    const metrics = readGeom();
    return (
      metrics.chartLeft -
      metrics.wrapLeft +
      ((left + index * slot + slot / 2) * metrics.chartWidth) / width
    );
  };
  const show = (index: number, x = xOf(index)): void => {
    const bucket = buckets[index];
    if (!bucket) return;
    if (renderedIndex === index) {
      pointer.x = x;
      tooltip.move(x);
      return;
    }
    if (renderedIndex >= 0) columns[renderedIndex]?.classList.remove("is-active");
    else if (pointer.index >= 0) columns[pointer.index]?.classList.remove("is-active");
    columns[index]?.classList.add("is-active");
    wrapper.classList.add("has-active");
    renderedIndex = index;
    pointer.index = index;
    pointer.x = x;
    const isToday = Boolean(options.todayKey) && bucket.key === options.todayKey;
    const parts = series
      .map((item) => ({ item, totals: bucket.series.get(item.key) }))
      .filter(({ totals }) => totals && measured(totals, measure) > 0)
      .reverse();
    tooltip.show(
      [
        h(
          document,
          "div",
          { className: "console-usage-tooltip__date" },
          bucket.long,
          isToday && options.labels.todayPartial
            ? h(
                document,
                "span",
                { className: "console-usage-tooltip__badge" },
                options.labels.todayPartial,
              )
            : null,
        ),
        tooltipLine(document, options.labels.cost, formatMeasure("cost", bucket.totals.costUsd), {
          strong: measure === "cost",
        }),
        tooltipLine(
          document,
          options.labels.tokens,
          formatMeasure("tokens", measured(bucket.totals, "tokens"), options.locale),
          {
            strong: measure === "tokens",
          },
        ),
        ...(parts.length > 1
          ? [
              h(document, "div", { className: "console-usage-tooltip__divider" }),
              ...parts.map(({ item, totals }) =>
                tooltipLine(
                  document,
                  item.label,
                  formatMeasure(
                    measure,
                    measured(totals ?? emptyTotals(), measure),
                    options.locale,
                  ),
                  { swatch: item.color },
                ),
              ),
            ]
          : []),
      ],
      x,
    );
  };
  const hide = (): void => {
    cancelPendingMove();
    if (renderedIndex >= 0) columns[renderedIndex]?.classList.remove("is-active");
    else if (pointer.index >= 0) columns[pointer.index]?.classList.remove("is-active");
    wrapper.classList.remove("has-active");
    renderedIndex = -1;
    pointer.index = -1;
    tooltip.hide();
  };
  const indexAt = (clientX: number): number => {
    const metrics = readGeom();
    if (metrics.chartWidth <= 0) return -1;
    const x = ((clientX - metrics.chartLeft) * width) / metrics.chartWidth;
    const index = Math.floor((x - left) / slot);
    return x < left || index < 0 || index >= buckets.length ? -1 : index;
  };
  const flushPointerMove = (): void => {
    moveRaf = null;
    if (!wrapper.isConnected || options.signal?.aborted) return;
    const index = indexAt(pendingClientX);
    if (index < 0) hide();
    else show(index, pendingClientX - readGeom().wrapLeft);
  };
  wrapper.addEventListener("pointerenter", invalidateGeom);
  wrapper.addEventListener("pointermove", (event) => {
    pendingClientX = event.clientX;
    if (moveRaf !== null) return;
    const scheduleFrame = view?.requestAnimationFrame ?? requestAnimationFrame;
    moveRaf = scheduleFrame(flushPointerMove);
  });
  wrapper.addEventListener("pointerleave", hide);
  wrapper.addEventListener("blur", hide);
  wrapper.addEventListener("click", (event) => {
    invalidateGeom();
    const index = indexAt(event.clientX);
    const bucket = buckets[index];
    if (!options.onSelect || !bucket) return;
    options.onSelect(bucket.key === options.selected ? null : bucket.key);
  });
  wrapper.addEventListener("keydown", (event) => {
    if (buckets.length === 0) return;
    const current = pointer.index >= 0 ? pointer.index : buckets.length - 1;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const next = Math.min(
        Math.max(current + (event.key === "ArrowRight" ? 1 : -1), 0),
        buckets.length - 1,
      );
      show(pointer.index >= 0 ? next : current);
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      show(event.key === "Home" ? 0 : buckets.length - 1);
    } else if ((event.key === "Enter" || event.key === " ") && options.onSelect) {
      event.preventDefault();
      const bucket = buckets[current];
      if (bucket) options.onSelect(bucket.key === options.selected ? null : bucket.key);
    } else if (event.key === "Escape" && options.onSelect && options.selected !== null) {
      event.preventDefault();
      options.onSelect(null);
    }
  });
  // Rebuilt by a refresh while hovered or focused: show the same column again once laid out.
  if (pointer.index >= 0 && pointer.index < buckets.length) {
    const restore = pointer.index;
    const scheduleFrame = view?.requestAnimationFrame ?? requestAnimationFrame;
    restoreRaf = scheduleFrame(() => {
      restoreRaf = null;
      if (wrapper.isConnected && !options.signal?.aborted) show(restore, pointer.x);
    });
  } else {
    pointer.index = -1;
  }
  return h(document, "div", { className: "console-usage-trend" }, wrapper, legend);
}

export interface HourCell {
  weekday: number;
  hour: number;
  totals: Totals;
}

/**
 * TUFFUI DeliveryHeatmap-inspired time-of-day visualization:
 * - Single day: 24 recessed slot columns with rounded proportional fill bars and keyboard navigation.
 * - Multi-day: top 24-column dot-matrix hourly summary + 7×24 fill-height slot grid + vertical
 *   hover guide rail + right weekday share bar rail; monochrome magnitude only, with mouse & keyboard.
 */
export function hourlyChart(
  document: Document,
  options: {
    cells: HourCell[];
    measure: Measure;
    singleDay: boolean;
    locale: string;
    weekStartsOnMonday: boolean;
    labels: Record<"cost" | "tokens", string> & { hint?: string; weekdayShare?: string };
    signal?: AbortSignal;
  },
): HTMLElement {
  const { measure } = options;
  const bySlot = new Map<number, Totals>();
  const byHourTotal: Totals[] = Array.from({ length: 24 }, () => emptyTotals());
  const byDayTotal: Totals[] = Array.from({ length: 7 }, () => emptyTotals());
  for (const cell of options.cells) {
    const key = options.singleDay ? cell.hour : cell.weekday * 24 + cell.hour;
    let totals = bySlot.get(key);
    if (!totals) {
      totals = emptyTotals();
      bySlot.set(key, totals);
    }
    addTotals(totals, cell.totals);
    if (cell.hour >= 0 && cell.hour < 24) addTotals(byHourTotal[cell.hour]!, cell.totals);
    if (cell.weekday >= 0 && cell.weekday < 7) addTotals(byDayTotal[cell.weekday]!, cell.totals);
  }
  const slotMax = Math.max(0, ...[...bySlot.values()].map((totals) => measured(totals, measure)));
  const wrapper = h(document, "div", { className: "console-usage-hourly" });
  const tooltip = tooltipCard(document, wrapper, options.signal);
  const describe = (title: string, totals: Totals): Node[] => [
    h(document, "div", { className: "console-usage-tooltip__date" }, title),
    tooltipLine(document, options.labels.cost, formatMeasure("cost", totals.costUsd), {
      strong: measure === "cost",
    }),
    tooltipLine(
      document,
      options.labels.tokens,
      formatMeasure("tokens", measured(totals, "tokens"), options.locale),
      {
        strong: measure === "tokens",
      },
    ),
  ];
  const hourLabel = (hour: number): string => `${String(hour).padStart(2, "0")}:00`;
  const cellMeta = new WeakMap<Element, { title: string; totals: Totals; hour: number | null }>();
  let activeCell: Element | null = null;
  let activeHour: number | null = null;
  const colElements: HTMLElement[][] = Array.from({ length: 24 }, () => []);

  const setActiveHour = (hour: number | null): void => {
    if (activeHour === hour) return;
    if (activeHour !== null) {
      for (const el of colElements[activeHour] ?? []) el.classList.remove("is-col-active");
    }
    activeHour = hour;
    if (hour !== null) {
      for (const el of colElements[hour] ?? []) el.classList.add("is-col-active");
    }
  };

  const clearHover = (): void => {
    activeCell?.classList.remove("is-cell-active");
    activeCell = null;
    setActiveHour(null);
    tooltip.hide();
  };

  const showCell = (cell: HTMLElement): void => {
    const meta = cellMeta.get(cell);
    if (!meta) {
      clearHover();
      return;
    }
    if (cell !== activeCell) {
      activeCell?.classList.remove("is-cell-active");
      activeCell = cell;
      cell.classList.add("is-cell-active");
    }
    setActiveHour(meta.hour);
    const wrapRect = wrapper.getBoundingClientRect();
    const box = cell.getBoundingClientRect();
    tooltip.show(
      describe(meta.title, meta.totals),
      box.left - wrapRect.left + box.width / 2,
      box.bottom - wrapRect.top + 4,
    );
  };

  wrapper.addEventListener("pointerleave", clearHover);
  const bindGridHover = (grid: HTMLElement): void => {
    grid.addEventListener("pointerover", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const cell = target?.closest<HTMLElement>("[data-hour-cell]");
      if (!cell) {
        if (activeCell !== null) clearHover();
        return;
      }
      if (cell === activeCell) return;
      showCell(cell);
    });
    grid.addEventListener("pointerout", (event) => {
      const next = event.relatedTarget instanceof Element ? event.relatedTarget : null;
      const nextCell = next && grid.contains(next) ? next.closest("[data-hour-cell]") : null;
      if (!nextCell && activeCell !== null) clearHover();
    });
  };
  const registerCell = (
    element: HTMLElement,
    title: string,
    totals: Totals,
    hour: number | null,
  ): void => {
    element.dataset.hourCell = "1";
    cellMeta.set(element, { title, totals, hour });
  };

  if (options.singleDay) {
    const ceiling = niceCeiling(slotMax);
    const grid = focusKey(
      h(document, "div", {
        className: "console-usage-hours",
        tabindex: "0",
        role: "group",
        "aria-label": options.labels.hint ?? options.labels.tokens,
      }),
      "hourly:single",
    );
    bindGridHover(grid);
    const columns: HTMLElement[] = [];
    for (let hour = 0; hour < 24; hour++) {
      const totals = bySlot.get(hour) ?? emptyTotals();
      const value = measured(totals, measure);
      const column = h(document, "div", {
        className: "console-usage-hours__column",
        "data-hour-col": String(hour),
      });
      const fill = h(document, "div", { className: "console-usage-hours__bar" });
      fill.style.height = `${value > 0 ? Math.max(4, (value / ceiling) * 100) : 0}%`;
      const slotTrack = h(document, "div", { className: "console-usage-hours__slot" }, fill);
      column.append(slotTrack);
      colElements[hour]!.push(column);
      registerCell(column, `${hourLabel(hour)} – ${hourLabel((hour + 1) % 24)}`, totals, hour);
      columns.push(column);
      grid.append(column);
    }
    let kbHour = -1;
    grid.addEventListener("keydown", (event) => {
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        kbHour =
          kbHour < 0
            ? event.key === "ArrowRight"
              ? 0
              : 23
            : Math.min(23, Math.max(0, kbHour + (event.key === "ArrowRight" ? 1 : -1)));
        showCell(columns[kbHour]!);
      } else if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        kbHour = event.key === "Home" ? 0 : 23;
        showCell(columns[kbHour]!);
      } else if (event.key === "Escape") {
        event.preventDefault();
        kbHour = -1;
        clearHover();
      }
    });
    grid.addEventListener("blur", () => {
      kbHour = -1;
      clearHover();
    });
    const axis = h(
      document,
      "div",
      { className: "console-usage-hours__axis" },
      ...[0, 6, 12, 18, 23].map((hour) => h(document, "span", {}, hourLabel(hour))),
    );
    wrapper.append(grid, axis);
    return wrapper;
  }

  const weekdayName = new Intl.DateTimeFormat(options.locale, { weekday: "short" });
  // 2026-10-04 is a Sunday; adding the weekday number gives that weekday's name.
  const nameOf = (weekday: number): string =>
    weekdayName.format(new Date(2026, 9, 4 + weekday, 12));
  const order = options.weekStartsOnMonday ? [1, 2, 3, 4, 5, 6, 0] : [0, 1, 2, 3, 4, 5, 6];
  const hourMax = Math.max(0, ...byHourTotal.map((totals) => measured(totals, measure)));
  const dayValues = order.map((weekday) => measured(byDayTotal[weekday]!, measure));
  const dayMax = Math.max(0, ...dayValues);
  const grandTotal = dayValues.reduce((sum, value) => sum + value, 0);

  const grid = focusKey(
    h(document, "div", {
      className: "console-usage-heatmap",
      role: "grid",
      tabindex: "0",
      "aria-label": options.labels.hint ?? options.labels.tokens,
    }),
    "hourly:heatmap",
  );
  bindGridHover(grid);

  // Row 1: 24-column dot-matrix hourly summary (glanceable peak hours)
  grid.append(
    h(document, "span", { className: "console-usage-heatmap__corner", "aria-hidden": "true" }),
  );
  for (let hour = 0; hour < 24; hour++) {
    const totals = byHourTotal[hour]!;
    const value = measured(totals, measure);
    const lit =
      value > 0 && hourMax > 0
        ? Math.min(DOT_MATRIX_ROWS, Math.max(1, Math.round((value / hourMax) * DOT_MATRIX_ROWS)))
        : 0;
    const dotCol = h(
      document,
      "span",
      {
        className: "console-usage-heatmap__dotcol",
        "data-hour-summary": String(hour),
        "data-hour-col": String(hour),
      },
      ...Array.from({ length: DOT_MATRIX_ROWS }, (_, rowIdx) => {
        const levelFromBottom = DOT_MATRIX_ROWS - 1 - rowIdx;
        const isLit = levelFromBottom < lit;
        return h(document, "i", {
          className: isLit
            ? `console-usage-heatmap__dot is-lit is-tier-${Math.min(5, levelFromBottom + 1)}`
            : "console-usage-heatmap__dot",
          "aria-hidden": "true",
        });
      }),
    );
    colElements[hour]!.push(dotCol);
    registerCell(dotCol, `${hourLabel(hour)} – ${hourLabel((hour + 1) % 24)}`, totals, hour);
    grid.append(dotCol);
  }
  grid.append(
    h(
      document,
      "span",
      { className: "console-usage-heatmap__rail-head" },
      options.labels.weekdayShare ?? "",
    ),
  );

  // Row 2: Hour axis ticks
  grid.append(
    h(document, "span", { className: "console-usage-heatmap__corner", "aria-hidden": "true" }),
  );
  for (let hour = 0; hour < 24; hour++) {
    const tick = h(
      document,
      "span",
      { className: "console-usage-heatmap__hour", "data-hour-col": String(hour) },
      hour % 3 === 0 ? String(hour) : "",
    );
    colElements[hour]!.push(tick);
    grid.append(tick);
  }
  grid.append(
    h(document, "span", { className: "console-usage-heatmap__corner", "aria-hidden": "true" }),
  );

  // Rows 3–9: 7×24 slot fill-height cells + right weekday share rail
  const cellMatrix: HTMLElement[][] = [];
  for (const weekday of order) {
    const dayLabel = nameOf(weekday);
    grid.append(h(document, "span", { className: "console-usage-heatmap__day" }, dayLabel));
    const rowCells: HTMLElement[] = [];
    for (let hour = 0; hour < 24; hour++) {
      const totals = bySlot.get(weekday * 24 + hour) ?? emptyTotals();
      const value = measured(totals, measure);
      const level = value > 0 && slotMax > 0 ? Math.min(5, Math.ceil((value / slotMax) * 5)) : 0;
      const fillPct =
        value > 0 && slotMax > 0 ? Math.max(18, Math.round((value / slotMax) * 100)) : 0;
      const fillBar = h(document, "span", { className: "console-usage-heatmap__fill" });
      fillBar.style.height = `${fillPct}%`;
      const cell = h(
        document,
        "span",
        {
          className: `console-usage-heatmap__cell is-level-${level}`,
          "data-hour-col": String(hour),
        },
        fillBar,
      );
      colElements[hour]!.push(cell);
      registerCell(cell, `${dayLabel} ${hourLabel(hour)}`, totals, hour);
      rowCells.push(cell);
      grid.append(cell);
    }
    cellMatrix.push(rowCells);

    // Right weekday share bar rail
    const dayTotals = byDayTotal[weekday]!;
    const dayVal = measured(dayTotals, measure);
    const railFill = h(document, "span", { className: "console-usage-heatmap__rail-fill" });
    railFill.style.width = `${dayVal > 0 && dayMax > 0 ? Math.max(6, Math.round((dayVal / dayMax) * 100)) : 0}%`;
    const rail = h(
      document,
      "span",
      { className: "console-usage-heatmap__rail", "data-weekday-rail": String(weekday) },
      h(document, "span", { className: "console-usage-heatmap__rail-track" }, railFill),
      h(
        document,
        "span",
        { className: "console-usage-heatmap__rail-pct" },
        grandTotal > 0 ? percent(dayVal / grandTotal) : "0%",
      ),
    );
    registerCell(rail, dayLabel, dayTotals, null);
    grid.append(rail);
  }

  // Keyboard navigation over the 7×24 slot matrix
  let kbRow = -1;
  let kbCol = -1;
  grid.addEventListener("keydown", (event) => {
    if (
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowRight" &&
      event.key !== "ArrowUp" &&
      event.key !== "ArrowDown" &&
      event.key !== "Home" &&
      event.key !== "End" &&
      event.key !== "Escape"
    ) {
      return;
    }
    event.preventDefault();
    if (event.key === "Escape") {
      kbRow = -1;
      kbCol = -1;
      clearHover();
      return;
    }
    if (kbRow < 0 || kbCol < 0) {
      kbRow = 0;
      kbCol = event.key === "ArrowLeft" || event.key === "End" ? 23 : 0;
    } else if (event.key === "ArrowLeft") {
      kbCol = Math.max(0, kbCol - 1);
    } else if (event.key === "ArrowRight") {
      kbCol = Math.min(23, kbCol + 1);
    } else if (event.key === "ArrowUp") {
      kbRow = Math.max(0, kbRow - 1);
    } else if (event.key === "ArrowDown") {
      kbRow = Math.min(cellMatrix.length - 1, kbRow + 1);
    } else if (event.key === "Home") {
      kbCol = 0;
    } else if (event.key === "End") {
      kbCol = 23;
    }
    const target = cellMatrix[kbRow]?.[kbCol];
    if (target) showCell(target);
  });
  grid.addEventListener("blur", () => {
    kbRow = -1;
    kbCol = -1;
    clearHover();
  });

  const scroll = h(document, "div", { className: "console-usage-heatmap-scroll" }, grid);
  wrapper.append(scroll);
  return wrapper;
}
