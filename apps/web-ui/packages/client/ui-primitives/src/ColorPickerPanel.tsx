/*
 * Adapted from affectUI Color Picker (https://www.affectui.com/components/color-picker).
 * MIT License — Copyright (c) 2026 Florian Höller (adfects).
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import {
  Fragment,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import clsx from "clsx";
import { Tooltip } from "./Tooltip.tsx";
import css from "./ColorPickerPanel.module.css";

/** A preset swatch: hex value or value + display/accessible label. */
export type ColorPreset =
  | string
  | {
      value: string;
      label: string;
      active?: boolean;
      /** Draw a subtle hairline divider after this swatch (e.g. separating Default from named colors). */
      separatorAfter?: boolean;
    };

export type ColorPickerPanelProps = Omit<
  ComponentPropsWithRef<"div">,
  "defaultValue" | "onChange" | "children"
> & {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  /** Called when a preset swatch is chosen directly (when provided). */
  onPresetSelect?: (preset: { value: string; label: string }, index: number) => void;
  presets?: readonly ColorPreset[];
  presetsLabel?: string;
  hexLabel?: string;
  saturationLabel?: string;
  hueLabel?: string;
  /** Layout density: `"compact"` uses fixed 28px circular swatches for settings panels. */
  variant?: "default" | "compact";
};

type Rgba = { r: number; g: number; b: number; a: number };
type Hsva = { h: number; s: number; v: number; a: number };

const FALLBACK = "#2f74ff";
const COMPLETE = /^(#?([0-9a-f]{6})|rgba?\(.*\))$/i;
const NUM = /^-?(\d+\.?\d*|\.\d+)%?$/;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const hex2 = (n: number) =>
  Math.round(clamp(n, 0, 255))
    .toString(16)
    .padStart(2, "0");

function parseColor(input: string): Rgba | null {
  const s = String(input ?? "")
    .trim()
    .toLowerCase();
  const h = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s)?.[1];
  if (h) {
    const full = h.length === 3 ? [...h].map((ch) => ch + ch).join("") : h;
    const n = (i: number) => parseInt(full.slice(i, i + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: 1 };
  }
  const body = /^rgba?\(([^)]*)\)$/.exec(s)?.[1];
  if (body == null) return null;
  const parts = body
    .trim()
    .split(/\s*[,/]\s*|\s+/)
    .filter(Boolean);
  if ((parts.length !== 3 && parts.length !== 4) || !parts.every((part) => NUM.test(part))) {
    return null;
  }
  const channel = (part: string) =>
    clamp(Math.round(part.endsWith("%") ? parseFloat(part) * 2.55 : parseFloat(part)), 0, 255);
  return { r: channel(parts[0]!), g: channel(parts[1]!), b: channel(parts[2]!), a: 1 };
}

const formatHex = (c: Rgba) => `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}`;
const paintRgb = (c: Rgba) => `rgb(${Math.round(c.r)} ${Math.round(c.g)} ${Math.round(c.b)})`;

function toRgba({ h, s, v }: Hsva): Rgba {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255);
  };
  return { r: f(5), g: f(3), b: f(1), a: 1 };
}

function toHsva({ r, g, b }: Rgba, keepH: number, keepS = 0): Hsva {
  const R = r / 255;
  const G = g / 255;
  const B = b / 255;
  const max = Math.max(R, G, B);
  const d = max - Math.min(R, G, B);
  let h = keepH;
  if (d > 0) {
    h = max === R ? ((G - B) / d) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
    h = (h * 60 + 360) % 360;
  }
  return { h, s: max === 0 ? keepS : d / max, v: max, a: 1 };
}

function isLightColor(c: Rgba): boolean {
  return (c.r * 299 + c.g * 587 + c.b * 114) / 1000 > 165;
}

function dragHandlers(
  ref: { current: HTMLElement | null },
  to: (x: number, y: number) => void,
  isArea = false,
) {
  const updateAt = (event: ReactPointerEvent) => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const inset = isArea ? 0 : rect.height / 2;
    const x = clamp(
      (event.clientX - rect.left - inset) / Math.max(1, rect.width - inset * 2),
      0,
      1,
    );
    const y = clamp((event.clientY - rect.top) / Math.max(1, rect.height), 0, 1);
    to(x, y);
  };
  return {
    onPointerDown: (event: ReactPointerEvent) => {
      if (event.button !== 0) return;
      ref.current?.setPointerCapture(event.pointerId);
      ref.current?.focus({ preventScroll: true });
      event.preventDefault();
      updateAt(event);
    },
    onPointerMove: (event: ReactPointerEvent) => {
      if (ref.current?.hasPointerCapture(event.pointerId)) updateAt(event);
    },
    onPointerUp: (event: ReactPointerEvent) => {
      if (ref.current?.hasPointerCapture(event.pointerId)) {
        ref.current.releasePointerCapture(event.pointerId);
      }
    },
  };
}

function keyStep(event: ReactKeyboardEvent, current: number, max: number): number | null {
  const step = event.shiftKey ? 10 : 1;
  const moves: Record<string, number> = {
    ArrowRight: current + step,
    ArrowUp: current + step,
    ArrowLeft: current - step,
    ArrowDown: current - step,
    PageUp: current + 10,
    PageDown: current - 10,
    Home: 0,
    End: max,
  };
  if (!(event.key in moves)) return null;
  event.preventDefault();
  return clamp(moves[event.key]!, 0, max);
}

/** Inline color picker card with saturation/brightness area, hue slider, hex input, and presets. */
export function ColorPickerPanel({
  value: valueProp,
  defaultValue,
  onValueChange,
  onPresetSelect,
  presets,
  presetsLabel = "Presets",
  hexLabel = "Hex color",
  saturationLabel = "Saturation and brightness",
  hueLabel = "Hue",
  variant = "default",
  className,
  ...rest
}: ColorPickerPanelProps) {
  const [ownValue, setOwnValue] = useState(defaultValue ?? FALLBACK);
  const controlled = valueProp !== undefined;
  const value = controlled ? valueProp : ownValue;
  const emitValue = (next: string) => {
    if (!controlled) setOwnValue(next);
    onValueChange?.(next);
  };

  const [hsv, setHsv] = useState<Hsva>(() =>
    toHsva(parseColor(value) ?? parseColor(FALLBACK)!, 220),
  );
  const [seenValue, setSeenValue] = useState(value);
  const [draft, setDraft] = useState<string | null>(null);
  const [invalidHex, setInvalidHex] = useState(false);

  const areaRef = useRef<HTMLDivElement>(null);
  const hueRef = useRef<HTMLDivElement>(null);

  if (value !== seenValue) {
    setSeenValue(value);
    const parsed = parseColor(value);
    if (parsed && formatHex(parsed) !== formatHex(toRgba(hsv))) {
      setHsv(toHsva(parsed, hsv.h, hsv.s));
    }
  }

  const rgb = toRgba(hsv);
  const hex = formatHex(rgb);
  const updateHsv = (next: Hsva) => {
    setHsv(next);
    const out = formatHex(toRgba(next));
    if (out !== value) emitValue(out);
  };

  const sat = Math.round(hsv.s * 100);
  const val = Math.round(hsv.v * 100);
  const hue = Math.round(hsv.h);

  const presetList = (presets ?? []).map((entry) =>
    typeof entry === "string"
      ? { value: entry, label: entry.toUpperCase(), active: undefined, separatorAfter: false }
      : { ...entry, separatorAfter: entry.separatorAfter ?? false },
  );
  const activePresetIndex = presetList.findIndex((entry) => {
    if (entry.active !== undefined) return entry.active;
    const parsed = parseColor(entry.value);
    return parsed !== null && formatHex(parsed) === hex;
  });

  const commitHex = (raw: string): boolean => {
    const parsed = parseColor(raw);
    if (!parsed) return false;
    updateHsv(toHsva(parsed, hsv.h, hsv.s));
    return true;
  };

  return (
    <div
      {...rest}
      className={clsx(css.panel, className)}
      data-variant={variant === "default" ? undefined : variant}
      style={
        {
          "--clp-color": paintRgb(rgb),
          "--clp-hue": `hsl(${hue} 100% 50%)`,
          ...rest.style,
        } as CSSProperties
      }
    >
      {presetList.length > 0 && (
        <div className={css.presets} role="radiogroup" aria-label={presetsLabel}>
          {presetList.map((preset, index) => {
            const parsed = parseColor(preset.value);
            const isLight = parsed ? isLightColor(parsed) : false;
            const checked = index === activePresetIndex;
            return (
              <Fragment key={`${preset.value}-${index}`}>
                <Tooltip label={preset.label} side="top" portal delayMs={100}>
                  <button
                    type="button"
                    role="radio"
                    className={clsx(css.preset, isLight && css.presetLight)}
                    aria-checked={checked}
                    aria-label={preset.label}
                    tabIndex={index === (activePresetIndex >= 0 ? activePresetIndex : 0) ? 0 : -1}
                    style={{ "--clp-preset": preset.value } as CSSProperties}
                    onClick={() => {
                      if (onPresetSelect) {
                        onPresetSelect(preset, index);
                        const parsedPreset = parseColor(preset.value);
                        if (parsedPreset) setHsv(toHsva(parsedPreset, hsv.h, hsv.s));
                        return;
                      }
                      const parsedPreset = parseColor(preset.value);
                      if (parsedPreset) updateHsv(toHsva(parsedPreset, hsv.h, hsv.s));
                    }}
                    onKeyDown={(event) => {
                      const dir =
                        event.key === "ArrowRight" || event.key === "ArrowDown"
                          ? 1
                          : event.key === "ArrowLeft" || event.key === "ArrowUp"
                            ? -1
                            : null;
                      const target =
                        event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? presetList.length - 1
                            : dir !== null
                              ? (index + dir + presetList.length) % presetList.length
                              : null;
                      if (target === null) return;
                      event.preventDefault();
                      const radios =
                        event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                          'button[role="radio"]',
                        );
                      const next = radios?.[target];
                      next?.focus();
                      next?.click();
                    }}
                  >
                    {checked && (
                      <svg
                        viewBox="0 0 16 16"
                        width="11"
                        height="11"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M3.5 8.5L6.5 11.5L12.5 5" />
                      </svg>
                    )}
                  </button>
                </Tooltip>
                {preset.separatorAfter && <span className={css.presetDivider} aria-hidden="true" />}
              </Fragment>
            );
          })}
        </div>
      )}

      <div
        ref={areaRef}
        className={css.area}
        role="slider"
        tabIndex={0}
        dir="ltr"
        aria-label={saturationLabel}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={sat}
        aria-valuetext={`${sat}%, ${val}%`}
        {...dragHandlers(
          areaRef,
          (x, y) => {
            updateHsv({ ...hsv, s: x, v: 1 - y });
          },
          true,
        )}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 10 : 1;
          const moves: Record<string, [number, number]> = {
            ArrowRight: [step, 0],
            ArrowLeft: [-step, 0],
            ArrowUp: [0, step],
            ArrowDown: [0, -step],
            PageUp: [0, 10],
            PageDown: [0, -10],
            Home: [-100, 0],
            End: [100, 0],
          };
          const delta = moves[event.key];
          if (!delta) return;
          event.preventDefault();
          updateHsv({
            ...hsv,
            s: clamp(sat + delta[0], 0, 100) / 100,
            v: clamp(val + delta[1], 0, 100) / 100,
          });
        }}
      >
        <span
          className={css.thumb}
          style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%` }}
        />
      </div>

      <div
        ref={hueRef}
        className={css.hueSlider}
        role="slider"
        tabIndex={0}
        dir="ltr"
        aria-label={hueLabel}
        aria-orientation="horizontal"
        aria-valuemin={0}
        aria-valuemax={360}
        aria-valuenow={hue}
        aria-valuetext={`${hue}°`}
        {...dragHandlers(hueRef, (x) => {
          updateHsv({ ...hsv, h: x * 360 });
        })}
        onKeyDown={(event) => {
          const next = keyStep(event, hue, 360);
          if (next !== null) updateHsv({ ...hsv, h: next });
        }}
      >
        <span className={css.knob} style={{ "--clp-pos": hsv.h / 360 } as CSSProperties} />
      </div>

      <div className={css.fields}>
        <span className={css.preview} aria-hidden="true" />
        <label className={css.hexField} data-invalid={invalidHex || undefined}>
          <span className={css.hash} aria-hidden="true">
            #
          </span>
          <input
            className={css.hexInput}
            value={draft ?? hex.slice(1).toUpperCase()}
            aria-label={hexLabel}
            aria-invalid={invalidHex || undefined}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            onChange={(event) => {
              const nextText = event.target.value;
              setDraft(nextText);
              setInvalidHex(false);
              if (COMPLETE.test(nextText.trim())) commitHex(nextText);
            }}
            onBlur={() => {
              if (draft !== null) commitHex(draft);
              setDraft(null);
              setInvalidHex(false);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || draft === null || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (commitHex(draft)) setDraft(null);
              else setInvalidHex(true);
            }}
          />
        </label>
      </div>
    </div>
  );
}
