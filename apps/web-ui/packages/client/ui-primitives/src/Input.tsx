// Input: single-line text input atom (search boxes, inline forms). Multi-line
// inline edits use InlineEditor; the composer is owned by the conversation package.

import { forwardRef, type InputHTMLAttributes, type ReactNode } from "react";
import clsx from "clsx";
import css from "./Input.module.css";

/**
 * Render a text input with an optional leading icon.
 * @param props.icon - optional 16px leading icon node.
 * @param ref - the native input, cleared when it unmounts.
 * @returns wrapper span containing the native input; input attributes pass through.
 */
export const Input = forwardRef<
  HTMLInputElement,
  {
    icon?: ReactNode;
    invalid?: boolean;
    className?: string;
  } & InputHTMLAttributes<HTMLInputElement>
>(function Input({ icon, invalid = false, className, "aria-invalid": ariaInvalid, ...rest }, ref) {
  const isInvalid = invalid || ariaInvalid === true || ariaInvalid === "true";
  return (
    <span className={clsx(css.wrap, isInvalid && css.invalid, className)}>
      {icon != null && <span className={css.icon}>{icon}</span>}
      <input ref={ref} aria-invalid={invalid || ariaInvalid} className={css.input} {...rest} />
    </span>
  );
});
