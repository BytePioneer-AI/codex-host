/*
 * Controlled native checkbox with a caller-owned visible and accessible label.
 * Checkmark draw & press feedback adapted from AffectUI Checkbox (Clean):
 * Copyright (c) 2026 Florian Höller (adfects)
 * Licensed under the MIT License
 * Source: https://github.com/flohoeller/affectui/blob/24b2e1cf8104923642e807107576aba7c5ae4ce9/components/checkbox-clean.tsx
 */

import { useEffect, useRef, type ComponentPropsWithoutRef, type ReactNode } from "react";
import clsx from "clsx";
import css from "./Checkbox.module.css";

export interface CheckboxProps {
  /** Current checked state. */
  checked: boolean;
  /** Receives the requested checked state. */
  onChange: (next: boolean) => void;
  /** Localized visible and accessible label. */
  label?: ReactNode;
  /** Indeterminate ("some selected") dash state. */
  indeterminate?: boolean | undefined;
  /** Compact ("sm") or standard ("md", default) geometry. */
  size?: "sm" | "md" | undefined;
  /** Truncate single-line label with ellipsis when constrained horizontally. */
  truncate?: boolean | undefined;
  /** Whether the control refuses changes. */
  disabled?: boolean | undefined;
  /** Optional localized hover text. */
  title?: string | undefined;
  /** Extra class for the label's placement. */
  className?: string | undefined;
  /** Extra native attributes forwarded to the underlying input (e.g. `data-modal-autofocus`). */
  inputProps?:
    | (Omit<
        ComponentPropsWithoutRef<"input">,
        "type" | "checked" | "disabled" | "onChange" | "className"
      > & {
        [key: `data-${string}`]: string | number | boolean | undefined;
      })
    | undefined;
}

/**
 * Render a labeled checkbox with native keyboard and form semantics.
 */
export function Checkbox({
  checked,
  onChange,
  label,
  indeterminate = false,
  size = "md",
  truncate = false,
  disabled = false,
  title,
  className,
  inputProps,
}: CheckboxProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);

  return (
    <label
      className={clsx(css.checkbox, className)}
      data-size={size}
      data-truncate={truncate || undefined}
      title={title}
    >
      <span className={css.control}>
        <input
          {...inputProps}
          ref={(el) => {
            inputRef.current = el;
            if (el) el.indeterminate = indeterminate;
          }}
          type="checkbox"
          className={css.input}
          checked={checked}
          disabled={disabled}
          data-indeterminate={indeterminate || undefined}
          onChange={(event) => {
            onChange(event.target.checked);
          }}
        />
        <span className={css.box} aria-hidden="true">
          <svg className={css.check} viewBox="0 0 16 16" fill="none">
            <path className={css.tick} d="M4 8.5 6.75 11.25 12 5" pathLength={1} />
            <path className={css.dash} d="M4.5 8h7" pathLength={1} />
          </svg>
        </span>
      </span>
      {label != null && <span className={css.label}>{label}</span>}
    </label>
  );
}
