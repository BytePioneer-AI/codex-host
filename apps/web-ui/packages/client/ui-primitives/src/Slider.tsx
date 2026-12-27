/**
 * Zero-dependency range slider built on native `<input type="range">` with a 4px
 * custom track, brand-accent progress bar, tabular-nums readout, and optional
 * preset capsules.
 */
import { useId, useState, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import css from "./Slider.module.css";

export interface SliderPreset {
  readonly label: string;
  readonly value: number;
}

export interface SliderProps {
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step?: number;
  readonly unit?: string;
  readonly label?: ReactNode;
  readonly formatValue?: (value: number) => string;
  readonly presets?: readonly SliderPreset[];
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly id?: string;
  readonly ariaLabel?: string;
  readonly onChange: (nextValue: number) => void;
  readonly className?: string;
}

function clampValue(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function isPresetActive(current: number, target: number, step: number): boolean {
  const tolerance = Math.max(1e-9, step * 1e-4);
  return Math.abs(current - target) <= tolerance;
}

export function Slider({
  value,
  min,
  max,
  step = 1,
  unit,
  label,
  formatValue,
  presets,
  disabled = false,
  readOnly = false,
  id,
  ariaLabel,
  onChange,
  className,
}: SliderProps): ReactNode {
  const autoId = useId();
  const inputId = id ?? `${autoId}-slider`;
  const [dragging, setDragging] = useState(false);

  const safeMin = Number.isFinite(min) ? min : 0;
  const safeMax = Number.isFinite(max) && max >= safeMin ? max : safeMin;
  const safeStep = Number.isFinite(step) && step > 0 ? step : 1;
  const clamped = clampValue(value, safeMin, safeMax);
  const span = safeMax - safeMin;
  const ratio = span > 0 ? (clamped - safeMin) / span : 0;
  const locked = disabled || readOnly;

  const formattedValue =
    formatValue != null ? formatValue(clamped) : unit != null ? `${clamped}${unit}` : `${clamped}`;

  const trackStyle = {
    "--dsh-slider-ratio": String(ratio),
  } as CSSProperties;

  const emitChange = (next: number): void => {
    if (locked || !Number.isFinite(next)) return;
    const bounded = clampValue(next, safeMin, safeMax);
    if (bounded !== clamped) {
      onChange(bounded);
    }
  };

  const trackElement = (
    <div className={css.trackWrap} style={trackStyle}>
      <div className={css.track} aria-hidden="true">
        <div className={css.fill} />
      </div>
      <div className={css.thumb} aria-hidden="true" />
      <input
        id={inputId}
        type="range"
        role="slider"
        className={css.nativeInput}
        min={safeMin}
        max={safeMax}
        step={safeStep}
        value={clamped}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-readonly={readOnly || undefined}
        aria-valuemin={safeMin}
        aria-valuemax={safeMax}
        aria-valuenow={clamped}
        aria-valuetext={formattedValue}
        onPointerDown={() => {
          if (!locked) setDragging(true);
        }}
        onPointerUp={() => setDragging(false)}
        onPointerCancel={() => setDragging(false)}
        onBlur={() => setDragging(false)}
        onKeyDown={(event) => {
          if (!readOnly) return;
          if (
            event.key === "ArrowLeft" ||
            event.key === "ArrowRight" ||
            event.key === "ArrowUp" ||
            event.key === "ArrowDown" ||
            event.key === "Home" ||
            event.key === "End" ||
            event.key === "PageUp" ||
            event.key === "PageDown"
          ) {
            event.preventDefault();
          }
        }}
        onChange={(event) => {
          emitChange(Number(event.target.value));
        }}
      />
    </div>
  );

  return (
    <div
      className={clsx(css.root, className)}
      data-disabled={disabled ? "true" : undefined}
      data-readonly={readOnly ? "true" : undefined}
      data-dragging={dragging && !locked ? "true" : undefined}
    >
      {label != null ? (
        <>
          <div className={css.head}>
            <label htmlFor={inputId} className={css.label}>
              {label}
            </label>
            <output htmlFor={inputId} className={css.readout}>
              {formattedValue}
            </output>
          </div>
          {trackElement}
        </>
      ) : (
        <div className={css.inlineRow}>
          {trackElement}
          <output htmlFor={inputId} className={css.readout}>
            {formattedValue}
          </output>
        </div>
      )}

      {presets != null && presets.length > 0 && (
        <div className={css.presets} role="group" aria-label={ariaLabel}>
          {presets.map((preset) => {
            const active = isPresetActive(clamped, preset.value, safeStep);
            const outOfBounds = preset.value < safeMin || preset.value > safeMax;
            const presetDisabled = disabled || outOfBounds;
            return (
              <button
                key={`${preset.label}-${preset.value}`}
                type="button"
                className={css.preset}
                aria-pressed={active}
                aria-disabled={locked || outOfBounds || undefined}
                disabled={presetDisabled}
                onClick={() => {
                  if (!locked && !outOfBounds) emitChange(preset.value);
                }}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
