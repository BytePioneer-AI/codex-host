/**
 * Zero-dependency lightweight data visualization component for V1b Spec UI Cards.
 * Supports `bar`, `line`, and `horizontal_bar` charts with real-time `valueExpr`
 * evaluation, `tabular-nums` hover/focus readouts, and Light/Dark theme parity.
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  evaluateSpecExpression,
  interpolateSpecText,
  type UiCardSpecChartNode,
  type UiCardSpecState,
} from "@codexhost/shared-contracts";
import {
  renderBarChartSvg,
  renderLineChartSvg,
  type ResolvedChartPoint,
} from "./spec-mini-chart-svg.ts";
import css from "./SpecMiniChart.module.css";

export interface SpecMiniChartProps {
  readonly node: UiCardSpecChartNode;
  readonly state: UiCardSpecState;
  readonly fallbackLabel: string;
}

function formatChartNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (Number.isInteger(value)) {
    return value.toLocaleString(undefined, { maximumFractionDigits: 0 });
  }
  const digits = abs >= 100 ? 1 : 2;
  return value.toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  });
}

function resolvePoints(
  node: UiCardSpecChartNode,
  state: UiCardSpecState,
): readonly ResolvedChartPoint[] {
  const prefix = node.valuePrefix ?? "";
  const suffix = node.valueSuffix ?? "";

  return node.data.map((datum, index) => {
    const label = interpolateSpecText(datum.label, state);
    const tone = datum.tone ?? "accent";
    let numeric: number | null = null;

    if (datum.valueExpr !== undefined) {
      const evaluated = evaluateSpecExpression(datum.valueExpr, state);
      if (evaluated.ok && typeof evaluated.value === "number" && Number.isFinite(evaluated.value)) {
        numeric = evaluated.value;
      }
    } else if (typeof datum.value === "number" && Number.isFinite(datum.value)) {
      numeric = datum.value;
    }

    if (numeric === null) {
      return {
        index,
        label,
        value: 0,
        valid: false,
        formatted: "—",
        tone,
      };
    }

    return {
      index,
      label,
      value: numeric,
      valid: true,
      formatted: `${prefix}${formatChartNumber(numeric)}${suffix}`,
      tone,
    };
  });
}

function selectAxisLabelIndices(count: number, containerWidth: number): Set<number> {
  const maxLabels = Math.max(2, Math.floor(containerWidth / 64));
  const indices = new Set<number>();
  if (count <= maxLabels) {
    for (let i = 0; i < count; i += 1) indices.add(i);
    return indices;
  }
  const step = Math.ceil((count - 1) / Math.max(1, maxLabels - 1));
  for (let i = 0; i < count; i += step) indices.add(i);
  indices.add(count - 1);
  return indices;
}

export function SpecMiniChart({ node, state, fallbackLabel }: SpecMiniChartProps): ReactNode {
  const autoId = useId();
  const gradientId = `spec-chart-grad-${autoId.replace(/[^a-zA-Z0-9_-]/gu, "")}`;
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageWidth, setStageWidth] = useState(440);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const updateWidth = (): void => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 0) setStageWidth(next);
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, [node.chartType]);

  const points = useMemo(() => resolvePoints(node, state), [node, state]);
  const axisIndices = useMemo(
    () => selectAxisLabelIndices(points.length, stageWidth),
    [points.length, stageWidth],
  );
  const title = node.title ? interpolateSpecText(node.title, state) : undefined;
  const activePoint = activeIndex !== null ? points[activeIndex] : undefined;
  const plotHeight = node.height ?? 168;
  const ariaLabel = title ?? fallbackLabel;

  if (node.chartType === "horizontal_bar") {
    const maxAbs = Math.max(1, ...points.filter((p) => p.valid).map((p) => Math.abs(p.value)));

    return (
      <div className={css.root} data-spec-chart="horizontal_bar">
        {title && (
          <div className={css.header}>
            <span className={css.title}>{title}</span>
          </div>
        )}
        <div className={css.horizontalList} role="list" aria-label={ariaLabel}>
          {points.map((point) => {
            const pct = point.valid
              ? Math.min(100, Math.max(0, (Math.abs(point.value) / maxAbs) * 100))
              : 0;
            const barStyle = { "--spec-bar-pct": `${pct.toFixed(2)}%` } as CSSProperties;
            return (
              <div
                key={`${point.index}-${point.label}`}
                className={css.horizontalRow}
                role="listitem"
              >
                <div className={css.horizontalMeta}>
                  <span className={css.horizontalLabel}>{point.label}</span>
                  <span className={css.horizontalValue} data-tone={point.tone}>
                    {point.formatted}
                  </span>
                </div>
                <div className={css.horizontalTrack} aria-hidden="true">
                  <div className={css.horizontalFill} data-tone={point.tone} style={barStyle} />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className={css.root} data-spec-chart={node.chartType}>
      {(title !== undefined || activePoint !== undefined) && (
        <div className={css.header}>
          {title !== undefined ? (
            <span className={css.title}>{title}</span>
          ) : (
            <span className={css.headerSpacer} />
          )}
          <span className={css.readout} aria-live="polite">
            {activePoint !== undefined && (
              <>
                <span className={css.readoutLabel}>{activePoint.label}</span>
                <span className={css.readoutValue} data-tone={activePoint.tone}>
                  {activePoint.formatted}
                </span>
              </>
            )}
          </span>
        </div>
      )}

      <div ref={stageRef} className={css.svgStage}>
        {node.chartType === "bar"
          ? renderBarChartSvg(
              points,
              {
                width: stageWidth,
                height: plotHeight,
                activeIndex,
                gradientId,
                onActivate: setActiveIndex,
              },
              ariaLabel,
            )
          : renderLineChartSvg(
              points,
              {
                width: stageWidth,
                height: plotHeight,
                activeIndex,
                gradientId,
                onActivate: setActiveIndex,
              },
              ariaLabel,
            )}
      </div>

      <div
        className={clsx(css.axisRow, node.chartType === "line" && css.axisRowLine)}
        aria-hidden="true"
      >
        {points.map((point) => {
          const visible = axisIndices.has(point.index) || activeIndex === point.index;
          return (
            <span
              key={`${point.index}-${point.label}`}
              className={clsx(
                css.axisLabel,
                activeIndex === point.index && css.axisLabelActive,
                !visible && css.axisLabelHidden,
              )}
              title={point.label}
            >
              {point.label}
            </span>
          );
        })}
      </div>
    </div>
  );
}
