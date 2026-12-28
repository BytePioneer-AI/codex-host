/*
 * Adapted from affectUI Number Input (https://www.affectui.com/components/number-input).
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
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type ReactNode,
} from "react";
import clsx from "clsx";
import css from "./NumberInput.module.css";

export type NumberInputProps = Omit<
  ComponentPropsWithRef<"input">,
  "type" | "size" | "prefix" | "value" | "defaultValue" | "onChange" | "min" | "max" | "step"
> & {
  /** Current numeric value; `null` represents an empty field. */
  value?: number | null;
  /** Initial value for uncontrolled usage. */
  defaultValue?: number | null;
  /** Called after a step or when typing commits (blur / Enter). */
  onValueChange?: (value: number | null) => void;
  min?: number;
  max?: number;
  step?: number;
  largeStep?: number;
  unit?: ReactNode;
  prefix?: ReactNode;
  locale?: string;
  formatOptions?: Intl.NumberFormatOptions;
  size?: "sm" | "md" | "lg";
  /** `"end"` puts `− +` together at the trailing edge; `"split"` flanks the value symmetrically. */
  stepperLayout?: "end" | "split";
  decreaseLabel?: string;
  increaseLabel?: string;
  inputClassName?: string;
};

const ALLOWED = /[^\d.,'\u2019\s\u00a0\u202f\-−%]/g;

function separators(fmt: Intl.NumberFormat) {
  const parts = fmt.formatToParts(-12345.6789);
  return {
    group: parts.find((part) => part.type === "group")?.value ?? "",
    decimal: parts.find((part) => part.type === "decimal")?.value ?? ".",
    decimals: (fmt.resolvedOptions().minimumFractionDigits ?? 0) > 0,
  };
}

function roundToStep(value: number, step: number): number {
  const places = Math.max(10, (String(step).split(".")[1] ?? "").length);
  return Number(value.toFixed(Math.min(places, 15)));
}

function rollValue(el: HTMLInputElement | null, dir: 1 | -1): void {
  if (!el || typeof el.animate !== "function") return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  el.animate(
    [
      { transform: `translateY(${dir * 4}px)`, opacity: 0.45 },
      { transform: "none", opacity: 1 },
    ],
    { duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
  );
}

function MinusGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M5 12h14" />
    </svg>
  );
}

function PlusGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

/** Numeric input with hold-to-repeat steppers, inline unit, and keyboard navigation. */
export function NumberInput({
  value,
  defaultValue = null,
  onValueChange,
  min,
  max,
  step = 1,
  largeStep,
  unit,
  prefix,
  locale,
  formatOptions,
  size = "md",
  stepperLayout = "end",
  decreaseLabel = "Decrease",
  increaseLabel = "Increase",
  className,
  inputClassName,
  id,
  name,
  form,
  disabled,
  readOnly,
  placeholder,
  onKeyDown,
  onBlur,
  ref,
  ...rest
}: NumberInputProps) {
  const autoId = useId();
  const inputId = id ?? `${autoId}-number`;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [own, setOwn] = useState<number | null>(defaultValue);
  const controlled = value !== undefined;
  const current = controlled ? value : own;
  const num = current != null && Number.isFinite(current) ? current : null;
  const [draft, setDraft] = useState<string | null>(null);

  const stepSize = step > 0 && Number.isFinite(step) ? step : 1;
  const bigStep = largeStep && largeStep > 0 ? largeStep : stepSize * 10;
  const lo = min ?? -Infinity;
  const hi = max ?? Infinity;

  const fmt = useMemo(() => {
    try {
      return new Intl.NumberFormat(locale, formatOptions);
    } catch {
      return new Intl.NumberFormat(undefined, formatOptions);
    }
  }, [locale, formatOptions]);
  const percent = formatOptions?.style === "percent";
  const marks = useMemo(() => separators(fmt), [fmt]);

  const shown = draft ?? (num === null ? "" : fmt.format(num));
  const invalid = rest["aria-invalid"] === true || rest["aria-invalid"] === "true";

  const clamp = (v: number) => Math.min(hi, Math.max(lo, v));
  const commitValue = (next: number | null) => {
    if (!controlled) setOwn(next);
    if (next !== num) onValueChange?.(next);
  };

  const read = (text: string): number | null => {
    let normalized = text.replace(/[\s\u00a0\u202f]/g, "");
    if (normalized === "") return null;
    if (marks.group) normalized = normalized.split(marks.group).join("");
    if (marks.decimal !== ".") normalized = normalized.split(marks.decimal).join(".");
    const negative = /^[-−]|[-−]$|^\(.*\)$/.test(normalized);
    normalized = normalized.replace(/[^\d.]/g, "");
    if (normalized === "" || normalized === "." || (normalized.match(/\./g)?.length ?? 0) > 1) {
      return Number.NaN;
    }
    const parsed = Number(normalized) * (negative ? -1 : 1);
    return percent ? parsed / 100 : parsed;
  };

  const commitDraft = () => {
    if (draft === null) return;
    const parsed = read(draft);
    setDraft(null);
    if (parsed === null) {
      commitValue(null);
      return;
    }
    if (!Number.isFinite(parsed)) return;
    commitValue(clamp(roundToStep(parsed, stepSize)));
  };

  const nudge = (dir: 1 | -1, by = stepSize) => {
    if (disabled || readOnly) return;
    const typed = draft !== null ? read(draft) : num;
    const base = typed !== null && Number.isFinite(typed) ? typed : null;
    const origin = Number.isFinite(lo) ? lo : 0;
    let next: number;
    if (base === null) {
      next = clamp(Number.isFinite(lo) ? lo : 0);
    } else if (by !== stepSize) {
      next = clamp(
        roundToStep(
          origin + Math.round((base + dir * by - origin) / stepSize) * stepSize,
          stepSize,
        ),
      );
    } else {
      const k = (base - origin) / by;
      const snapped = dir > 0 ? Math.floor(k + 1e-9) + 1 : Math.ceil(k - 1e-9) - 1;
      next = clamp(roundToStep(origin + snapped * by, by));
    }
    setDraft(null);
    if (next === base) {
      if (draft !== null) commitValue(next);
      return;
    }
    commitValue(next);
    rollValue(inputRef.current, dir);
  };

  const atMin = num !== null && num <= lo;
  const atMax = num !== null && num >= hi;

  const holdRef = useRef<{ timer: number; dir: 1 | -1 } | null>(null);
  const stopHold = () => {
    if (holdRef.current) {
      window.clearTimeout(holdRef.current.timer);
      holdRef.current = null;
    }
  };
  const nudgeRef = useRef(nudge);
  nudgeRef.current = nudge;

  const startHold = (dir: 1 | -1) => {
    stopHold();
    nudgeRef.current(dir);
    const tick = (delay: number) => {
      holdRef.current = {
        dir,
        timer: window.setTimeout(() => {
          nudgeRef.current(dir);
          tick(delay >= 400 ? 120 : Math.max(40, delay * 0.9));
        }, delay),
      };
    };
    tick(400);
  };

  useEffect(() => stopHold, []);
  useEffect(() => {
    if (
      holdRef.current &&
      ((holdRef.current.dir > 0 && atMax) || (holdRef.current.dir < 0 && atMin))
    ) {
      stopHold();
    }
  }, [atMax, atMin]);

  const unitText = typeof unit === "string" ? unit : "";
  const valueText =
    num === null
      ? undefined
      : `${typeof prefix === "string" ? prefix : ""}${fmt.format(num)}${unitText ? ` ${unitText}` : ""}`;

  const renderStepButton = (dir: 1 | -1) => {
    const blocked = disabled || readOnly || (dir > 0 ? atMax : atMin);
    return (
      <button
        type="button"
        className={css.step}
        tabIndex={-1}
        aria-label={dir > 0 ? increaseLabel : decreaseLabel}
        aria-controls={inputId}
        aria-disabled={blocked || undefined}
        disabled={disabled}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          if (!blocked) startHold(dir);
        }}
        onPointerUp={stopHold}
        onPointerLeave={stopHold}
        onPointerCancel={stopHold}
        onContextMenu={(event) => {
          event.preventDefault();
        }}
        onClick={(event) => {
          if (event.detail === 0 && !blocked) nudge(dir);
        }}
      >
        {dir > 0 ? <PlusGlyph /> : <MinusGlyph />}
      </button>
    );
  };

  const valueCluster = (
    <span className={css.valueCluster}>
      {prefix != null && (
        <span className={css.affix} data-side="start">
          {prefix}
        </span>
      )}
      <input
        {...rest}
        ref={(el) => {
          inputRef.current = el;
          if (typeof ref === "function") ref(el);
          else if (ref) ref.current = el;
        }}
        id={inputId}
        className={clsx(css.input, inputClassName)}
        type="text"
        inputMode={
          lo < 0
            ? "text"
            : !Number.isInteger(stepSize) || marks.decimals || percent
              ? "decimal"
              : "numeric"
        }
        role="spinbutton"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        value={shown}
        placeholder={placeholder}
        disabled={disabled}
        readOnly={readOnly}
        form={form}
        aria-valuenow={num ?? undefined}
        aria-valuemin={Number.isFinite(lo) ? lo : undefined}
        aria-valuemax={Number.isFinite(hi) ? hi : undefined}
        aria-valuetext={valueText}
        aria-invalid={invalid || undefined}
        style={{
          width: `calc(${Math.max(2, (shown || placeholder || "").length)}ch + 2px)`,
          ...rest.style,
        }}
        onChange={(event) => {
          setDraft(event.target.value.replace(ALLOWED, ""));
        }}
        onBlur={(event) => {
          commitDraft();
          onBlur?.(event);
        }}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (event.defaultPrevented || event.nativeEvent.isComposing) return;
          if (event.key === "Escape" && draft === null) return;
          if (readOnly) return;
          if (event.key === "ArrowUp") {
            event.preventDefault();
            nudge(1);
          } else if (event.key === "ArrowDown") {
            event.preventDefault();
            nudge(-1);
          } else if (event.key === "PageUp") {
            event.preventDefault();
            nudge(1, bigStep);
          } else if (event.key === "PageDown") {
            event.preventDefault();
            nudge(-1, bigStep);
          } else if (event.key === "Home" && Number.isFinite(lo)) {
            event.preventDefault();
            setDraft(null);
            commitValue(lo);
            rollValue(inputRef.current, -1);
          } else if (event.key === "End" && Number.isFinite(hi)) {
            event.preventDefault();
            setDraft(null);
            commitValue(hi);
            rollValue(inputRef.current, 1);
          } else if (event.key === "Enter") {
            commitDraft();
          } else if (event.key === "Escape") {
            event.preventDefault();
            setDraft(null);
          }
        }}
      />
      {unit != null && (
        <span className={css.affix} data-side="end">
          {unit}
        </span>
      )}
    </span>
  );

  return (
    <div
      className={clsx(css.root, className)}
      data-size={size}
      data-layout={stepperLayout}
      data-invalid={invalid || undefined}
      data-disabled={disabled || undefined}
      data-readonly={readOnly || undefined}
    >
      <div
        className={css.box}
        onPointerDown={(event) => {
          if (
            event.target === inputRef.current ||
            (event.target as HTMLElement).closest("button")
          ) {
            return;
          }
          event.preventDefault();
          inputRef.current?.focus();
        }}
      >
        {stepperLayout === "split" ? (
          <>
            {renderStepButton(-1)}
            {valueCluster}
            {renderStepButton(1)}
          </>
        ) : (
          <>
            {valueCluster}
            <span className={css.steps}>
              {renderStepButton(-1)}
              {renderStepButton(1)}
            </span>
          </>
        )}
      </div>
      {name && (
        <input type="hidden" name={name} form={form} value={num ?? ""} disabled={disabled} />
      )}
    </div>
  );
}
