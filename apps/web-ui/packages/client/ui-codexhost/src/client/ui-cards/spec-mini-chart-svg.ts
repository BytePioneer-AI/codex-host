/**
 * Pure SVG geometry and React element builders for `SpecMiniChart` (`bar` and `line`).
 * Uses theme CSS custom properties directly so Light/Dark polarity and Accent color stay
 * synchronized without third-party charting libraries.
 */
import { createElement, type ReactNode } from "react";
import type { UiCardSpecTone } from "@codexhost/shared-contracts";

export interface ResolvedChartPoint {
  readonly index: number;
  readonly label: string;
  readonly value: number;
  readonly valid: boolean;
  readonly formatted: string;
  readonly tone: UiCardSpecTone;
}

export interface ChartPlotGeometry {
  readonly width: number;
  readonly height: number;
  readonly activeIndex: number | null;
  readonly gradientId: string;
  readonly onActivate: (index: number | null) => void;
}

const TONE_COLOR_VAR: Readonly<Record<UiCardSpecTone, string>> = {
  accent: "var(--dsw-alias-brand-primary)",
  neutral: "var(--dsw-alias-label-secondary)",
  success: "var(--dsw-alias-state-success-primary)",
  warn: "var(--dsw-alias-state-warn-primary)",
  error: "var(--dsw-alias-state-error-primary)",
};

export function chartToneColor(tone: UiCardSpecTone): string {
  return TONE_COLOR_VAR[tone];
}

function roundedTopBarPath(
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): string {
  if (height <= 0 || width <= 0) return "";
  const r = Math.min(radius, width / 2, height);
  const right = x + width;
  const bottom = y + height;
  return [
    `M ${x} ${bottom}`,
    `L ${x} ${y + r}`,
    `Q ${x} ${y} ${x + r} ${y}`,
    `L ${right - r} ${y}`,
    `Q ${right} ${y} ${right} ${y + r}`,
    `L ${right} ${bottom}`,
    "Z",
  ].join(" ");
}

function roundedBottomBarPath(
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): string {
  if (height <= 0 || width <= 0) return "";
  const r = Math.min(radius, width / 2, height);
  const right = x + width;
  const bottom = y + height;
  return [
    `M ${x} ${y}`,
    `L ${right} ${y}`,
    `L ${right} ${bottom - r}`,
    `Q ${right} ${bottom} ${right - r} ${bottom}`,
    `L ${x + r} ${bottom}`,
    `Q ${x} ${bottom} ${x} ${bottom - r}`,
    "Z",
  ].join(" ");
}

interface CoordPoint {
  readonly x: number;
  readonly y: number;
}

/** Smooth monotone cubic path that never overshoots data extrema. */
function buildMonotoneLinePath(points: readonly CoordPoint[]): string {
  if (points.length === 0) return "";
  if (points.length === 1) {
    const p = points[0]!;
    return `M ${p.x} ${p.y}`;
  }
  if (points.length === 2) {
    const a = points[0]!;
    const b = points[1]!;
    return `M ${a.x} ${a.y} L ${b.x} ${b.y}`;
  }

  const n = points.length;
  const dx: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const span = points[i + 1]!.x - points[i]!.x;
    dx.push(span);
    slope.push(span === 0 ? 0 : (points[i + 1]!.y - points[i]!.y) / span);
  }

  const tangents: number[] = new Array<number>(n).fill(0);
  tangents[0] = slope[0]!;
  tangents[n - 1] = slope[n - 2]!;
  for (let i = 1; i < n - 1; i += 1) {
    const prev = slope[i - 1]!;
    const next = slope[i]!;
    if (prev * next <= 0) {
      tangents[i] = 0;
    } else {
      const w1 = dx[i - 1]! + 2 * dx[i]!;
      const w2 = 2 * dx[i - 1]! + dx[i]!;
      tangents[i] = (w1 + w2) / (w1 / prev + w2 / next);
    }
  }

  const segments: string[] = [`M ${points[0]!.x.toFixed(2)} ${points[0]!.y.toFixed(2)}`];
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const step = dx[i]! / 3;
    const cp1x = p0.x + step;
    const cp1y = p0.y + tangents[i]! * step;
    const cp2x = p1.x - step;
    const cp2y = p1.y - tangents[i + 1]! * step;
    segments.push(
      `C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`,
    );
  }
  return segments.join(" ");
}

function computeScaleBounds(
  points: readonly ResolvedChartPoint[],
  includeZero: boolean,
): { readonly min: number; readonly max: number } {
  const finite = points.filter((p) => p.valid && Number.isFinite(p.value)).map((p) => p.value);
  if (finite.length === 0) return { min: 0, max: 1 };
  let minVal = Math.min(...finite);
  let maxVal = Math.max(...finite);
  if (includeZero) {
    minVal = Math.min(0, minVal);
    maxVal = Math.max(0, maxVal);
  }
  if (minVal === maxVal) {
    const pad = Math.abs(minVal) > 0 ? Math.abs(minVal) * 0.2 : 1;
    return includeZero && minVal >= 0
      ? { min: 0, max: Math.max(1, maxVal + pad) }
      : { min: minVal - pad, max: maxVal + pad };
  }
  if (!includeZero) {
    const span = maxVal - minVal;
    minVal -= span * 0.08;
    maxVal += span * 0.08;
  } else {
    const span = maxVal - minVal;
    if (maxVal > 0) maxVal += span * 0.08;
    if (minVal < 0) minVal -= span * 0.08;
  }
  return { min: minVal, max: maxVal };
}

function formatAxisTick(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/u, "")}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(0)}k`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/u, "")}k`;
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(1).replace(/\.0$/u, "");
}

export function renderBarChartSvg(
  points: readonly ResolvedChartPoint[],
  geometry: ChartPlotGeometry,
  ariaLabel: string,
): ReactNode {
  const width = Math.max(220, Math.round(geometry.width));
  const height = Math.max(110, Math.round(geometry.height));
  const padTop = 24;
  const padRight = 8;
  const padBottom = 8;
  const padLeft = 8;
  const plotWidth = Math.max(1, width - padLeft - padRight);
  const plotHeight = Math.max(1, height - padTop - padBottom);

  const { min, max } = computeScaleBounds(points, true);
  const range = max - min || 1;
  const yFor = (val: number): number => padTop + plotHeight * (1 - (val - min) / range);
  const baselineY = yFor(0);

  const count = points.length;
  const slotWidth = plotWidth / Math.max(1, count);
  const barWidth = Math.max(6, Math.min(44, slotWidth * 0.56));
  const showInlineValues = count <= 8 && slotWidth >= 34;

  const gridLines: ReactNode[] = [0.25, 0.5, 0.75, 1].map((fraction, idx) => {
    const y = padTop + plotHeight * (1 - fraction);
    return createElement("line", {
      key: `grid-${idx}`,
      x1: padLeft,
      x2: width - padRight,
      y1: y,
      y2: y,
      stroke: "var(--dsw-alias-border-l1)",
      strokeWidth: 1,
      strokeDasharray: idx < 3 ? "2 3" : undefined,
    });
  });

  const baseline = createElement("line", {
    key: "baseline",
    x1: padLeft,
    x2: width - padRight,
    y1: baselineY,
    y2: baselineY,
    stroke: "var(--dsw-alias-border-l2)",
    strokeWidth: 1,
  });

  const bars: ReactNode[] = points.map((point, index) => {
    const slotX = padLeft + index * slotWidth;
    const centerX = slotX + slotWidth / 2;
    const x = centerX - barWidth / 2;
    const rawY = point.valid ? yFor(point.value) : baselineY;
    const isPositive = point.value >= 0;
    const topY = isPositive ? Math.min(rawY, baselineY) : baselineY;
    const barHeight = Math.max(
      point.valid && point.value !== 0 ? 3 : 0,
      Math.abs(baselineY - rawY),
    );
    const isActive = geometry.activeIndex === index;
    const hasHover = geometry.activeIndex !== null;
    const fill = chartToneColor(point.tone);

    const pathD = isPositive
      ? roundedTopBarPath(x, topY, barWidth, barHeight, 5)
      : roundedBottomBarPath(x, topY, barWidth, barHeight, 5);

    const children: ReactNode[] = [];

    if (isActive) {
      children.push(
        createElement("rect", {
          key: "slot-highlight",
          x: slotX + 2,
          y: padTop - 4,
          width: Math.max(1, slotWidth - 4),
          height: plotHeight + 8,
          rx: 6,
          fill: "var(--dsw-alias-interactive-bg-hover)",
        }),
      );
    }

    if (pathD) {
      children.push(
        createElement("path", {
          key: "bar",
          d: pathD,
          fill,
          opacity: hasHover && !isActive ? 0.45 : isActive ? 1 : 0.88,
        }),
      );
    } else {
      children.push(
        createElement("line", {
          key: "zero-bar",
          x1: x,
          x2: x + barWidth,
          y1: baselineY,
          y2: baselineY,
          stroke: fill,
          strokeWidth: 2,
          strokeLinecap: "round",
          opacity: 0.45,
        }),
      );
    }

    if (showInlineValues || isActive) {
      const labelY = isPositive
        ? Math.max(13, topY - 6)
        : Math.min(height - 2, topY + barHeight + 12);
      children.push(
        createElement(
          "text",
          {
            key: "val",
            x: centerX,
            y: labelY,
            textAnchor: "middle",
            fill: isActive ? "var(--dsw-alias-label-primary)" : "var(--dsw-alias-label-secondary)",
            fontSize: 11,
            fontWeight: isActive ? 600 : 500,
            style: { fontVariantNumeric: "tabular-nums" },
          },
          point.formatted,
        ),
      );
    }

    children.push(
      createElement("rect", {
        key: "hit",
        x: slotX,
        y: 0,
        width: slotWidth,
        height,
        fill: "transparent",
        tabIndex: 0,
        role: "graphics-symbol",
        "aria-label": `${point.label}: ${point.formatted}`,
        onMouseEnter: () => geometry.onActivate(index),
        onFocus: () => geometry.onActivate(index),
        onBlur: () => geometry.onActivate(null),
        onClick: () => geometry.onActivate(isActive ? null : index),
      }),
    );

    return createElement("g", { key: `bar-${index}` }, ...children);
  });

  return createElement(
    "svg",
    {
      width: "100%",
      height,
      viewBox: `0 0 ${width} ${height}`,
      role: "img",
      "aria-label": ariaLabel,
      onMouseLeave: () => geometry.onActivate(null),
      style: { display: "block", overflow: "visible" },
    },
    ...gridLines,
    baseline,
    ...bars,
  );
}

export function renderLineChartSvg(
  points: readonly ResolvedChartPoint[],
  geometry: ChartPlotGeometry,
  ariaLabel: string,
): ReactNode {
  const width = Math.max(220, Math.round(geometry.width));
  const height = Math.max(110, Math.round(geometry.height));
  const padTop = 18;
  const padRight = 12;
  const padBottom = 10;
  const padLeft = 38;
  const plotWidth = Math.max(1, width - padLeft - padRight);
  const plotHeight = Math.max(1, height - padTop - padBottom);

  const { min, max } = computeScaleBounds(points, false);
  const range = max - min || 1;
  const yFor = (val: number): number => padTop + plotHeight * (1 - (val - min) / range);

  const count = points.length;
  const coords: CoordPoint[] = points.map((point, index) => {
    const x = count <= 1 ? padLeft + plotWidth / 2 : padLeft + (index / (count - 1)) * plotWidth;
    const y = point.valid ? yFor(point.value) : padTop + plotHeight;
    return { x, y };
  });

  const primaryTone = points[0]?.tone ?? "accent";
  const strokeColor = chartToneColor(primaryTone);
  const linePath = buildMonotoneLinePath(coords);
  const plotBottom = padTop + plotHeight;
  const areaPath =
    coords.length >= 2
      ? `${linePath} L ${coords[coords.length - 1]!.x.toFixed(2)} ${plotBottom.toFixed(2)} L ${coords[0]!.x.toFixed(2)} ${plotBottom.toFixed(2)} Z`
      : "";

  const defs = createElement(
    "defs",
    { key: "defs" },
    createElement(
      "linearGradient",
      { id: geometry.gradientId, x1: "0", y1: "0", x2: "0", y2: "1" },
      createElement("stop", { offset: "0%", stopColor: strokeColor, stopOpacity: 0.18 }),
      createElement("stop", { offset: "100%", stopColor: strokeColor, stopOpacity: 0.01 }),
    ),
  );

  const tickValues = [max, (max + min) / 2, min];
  const gridAndTicks: ReactNode[] = tickValues.map((tickVal, idx) => {
    const y = yFor(tickVal);
    return createElement(
      "g",
      { key: `tick-${idx}` },
      createElement("line", {
        x1: padLeft,
        x2: width - padRight,
        y1: y,
        y2: y,
        stroke: idx === 2 ? "var(--dsw-alias-border-l2)" : "var(--dsw-alias-border-l1)",
        strokeWidth: 1,
        strokeDasharray: idx < 2 ? "2 3" : undefined,
      }),
      createElement(
        "text",
        {
          x: padLeft - 6,
          y: y + 3.5,
          textAnchor: "end",
          fill: "var(--dsw-alias-label-tertiary)",
          fontSize: 10,
          style: { fontVariantNumeric: "tabular-nums" },
        },
        formatAxisTick(tickVal),
      ),
    );
  });

  const activePoint = geometry.activeIndex !== null ? points[geometry.activeIndex] : undefined;
  const activeCoord = geometry.activeIndex !== null ? coords[geometry.activeIndex] : undefined;

  const crosshair =
    activeCoord !== undefined
      ? createElement("line", {
          key: "crosshair",
          x1: activeCoord.x,
          x2: activeCoord.x,
          y1: padTop,
          y2: plotBottom,
          stroke: "var(--dsw-alias-border-l3)",
          strokeWidth: 1,
          strokeDasharray: "2 2",
        })
      : null;

  const areaNode = areaPath
    ? createElement("path", {
        key: "area",
        d: areaPath,
        fill: `url(#${geometry.gradientId})`,
      })
    : null;

  const lineNode = linePath
    ? createElement("path", {
        key: "line",
        d: linePath,
        fill: "none",
        stroke: strokeColor,
        strokeWidth: 2,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      })
    : null;

  const showStaticDots = count <= 14;
  const dots: ReactNode[] = coords.map((coord, index) => {
    const point = points[index]!;
    const isActive = geometry.activeIndex === index;
    const dotColor = chartToneColor(point.tone);
    if (!showStaticDots && !isActive) return null;

    const pieces: ReactNode[] = [];
    if (isActive) {
      pieces.push(
        createElement("circle", {
          key: "halo",
          cx: coord.x,
          cy: coord.y,
          r: 7,
          fill: dotColor,
          opacity: 0.16,
        }),
      );
    }
    pieces.push(
      createElement("circle", {
        key: "dot",
        cx: coord.x,
        cy: coord.y,
        r: isActive ? 4 : 2.75,
        fill: isActive ? dotColor : "var(--dsw-alias-bg-layer-1)",
        stroke: dotColor,
        strokeWidth: 2,
      }),
    );
    return createElement("g", { key: `dot-${index}` }, ...pieces);
  });

  const stepWidth = count <= 1 ? plotWidth : plotWidth / (count - 1);
  const hitZones: ReactNode[] = coords.map((coord, index) => {
    const point = points[index]!;
    const isActive = geometry.activeIndex === index;
    const hitX = count <= 1 ? padLeft : index === 0 ? padLeft : coord.x - stepWidth / 2;
    const hitW =
      count <= 1 ? plotWidth : index === 0 || index === count - 1 ? stepWidth / 2 : stepWidth;
    return createElement("rect", {
      key: `hit-${index}`,
      x: hitX,
      y: 0,
      width: Math.max(8, hitW),
      height,
      fill: "transparent",
      tabIndex: 0,
      role: "graphics-symbol",
      "aria-label": `${point.label}: ${point.formatted}`,
      onMouseEnter: () => geometry.onActivate(index),
      onFocus: () => geometry.onActivate(index),
      onBlur: () => geometry.onActivate(null),
      onClick: () => geometry.onActivate(isActive ? null : index),
    });
  });

  const activeCallout =
    activeCoord !== undefined && activePoint !== undefined
      ? createElement(
          "text",
          {
            key: "active-label",
            x: Math.min(width - padRight - 4, Math.max(padLeft + 4, activeCoord.x)),
            y: Math.max(12, activeCoord.y - 10),
            textAnchor:
              activeCoord.x > width - 64
                ? "end"
                : activeCoord.x < padLeft + 48
                  ? "start"
                  : "middle",
            fill: "var(--dsw-alias-label-primary)",
            fontSize: 11,
            fontWeight: 600,
            style: { fontVariantNumeric: "tabular-nums" },
          },
          activePoint.formatted,
        )
      : null;

  return createElement(
    "svg",
    {
      width: "100%",
      height,
      viewBox: `0 0 ${width} ${height}`,
      role: "img",
      "aria-label": ariaLabel,
      onMouseLeave: () => geometry.onActivate(null),
      style: { display: "block", overflow: "visible" },
    },
    defs,
    ...gridAndTicks,
    areaNode,
    crosshair,
    lineNode,
    ...dots,
    activeCallout,
    ...hitZones,
  );
}
