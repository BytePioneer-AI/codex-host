/** Controlled native checkbox with a caller-owned visible and accessible label. */

import clsx from "clsx";
import css from "./Checkbox.module.css";

/**
 * Render a labeled checkbox with native keyboard and form semantics.
 * @param props.checked - current checked state.
 * @param props.onChange - receives the requested checked state.
 * @param props.label - localized visible and accessible label.
 * @param props.disabled - whether the control refuses changes.
 * @param props.title - optional localized hover text.
 * @param props.className - extra class for the label's placement.
 * @returns the label containing its checkbox.
 */
export function Checkbox({
  checked,
  onChange,
  label,
  disabled = false,
  title,
  className,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  title?: string | undefined;
  className?: string | undefined;
}) {
  return (
    <label className={clsx(css.checkbox, className)} title={title}>
      <span className={css.control}>
        <input
          type="checkbox"
          className={css.input}
          checked={checked}
          disabled={disabled}
          onChange={(event) => {
            onChange(event.target.checked);
          }}
        />
        <span className={css.box} aria-hidden="true">
          <svg className={css.check} viewBox="0 0 12 12" fill="none">
            <path
              d="M2.5 6.2L4.9 8.6L9.5 3.6"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      </span>
      <span>{label}</span>
    </label>
  );
}
