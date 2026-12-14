/**
 * Crisp tri-state checkbox (`checked` / `unchecked` / `partial`) styled with
 * `--dsw-*` semantic tokens for JetBrains-style Commit tree & Diff hunk staging.
 */
import type { MouseEvent, ReactNode } from "react";
import type { TriCheckState } from "./git-tree-model.ts";
import css from "./GitTriCheckbox.module.css";

export interface GitTriCheckboxProps {
  readonly state: TriCheckState;
  readonly disabled?: boolean;
  readonly ariaLabel: string;
  readonly title?: string;
  readonly size?: "sm" | "md";
  readonly className?: string;
  /** Called with desired next boolean: `true` to stage/check, `false` to unstage/uncheck. */
  readonly onToggle: (nextChecked: boolean) => void;
}

export function GitTriCheckbox({
  state,
  disabled = false,
  ariaLabel,
  title,
  size = "md",
  className,
  onToggle,
}: GitTriCheckboxProps): ReactNode {
  const handleClick = (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    if (disabled) return;
    // Checked -> uncheck; unchecked or partial -> check all.
    onToggle(state !== "checked");
  };

  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state === "partial" ? "mixed" : state === "checked"}
      aria-label={ariaLabel}
      title={title ?? ariaLabel}
      disabled={disabled}
      data-state={state}
      data-size={size}
      className={className ? `${css.root} ${className}` : css.root}
      onClick={handleClick}
    >
      <span className={css.box} aria-hidden="true">
        {state === "checked" && (
          <svg className={css.glyph} viewBox="0 0 12 12" fill="none">
            <path
              d="M2.4 6.2L4.9 8.7L9.6 3.5"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
        {state === "partial" && (
          <svg className={css.glyph} viewBox="0 0 12 12" fill="none">
            <path d="M2.8 6H9.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
        )}
      </span>
    </button>
  );
}
