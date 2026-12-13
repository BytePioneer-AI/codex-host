/** Multi-line text input primitive matching Input tokens; inline message edits use InlineEditor. */
import { forwardRef, type TextareaHTMLAttributes } from "react";
import clsx from "clsx";
import css from "./Textarea.module.css";

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  /** Resize handle behavior; defaults to `"none"` to keep modal and panel layouts stable. */
  readonly resize?: "none" | "vertical";
  /** Mark the field invalid with semantic error border and `aria-invalid`. */
  readonly invalid?: boolean;
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { resize = "none", invalid = false, className, "aria-invalid": ariaInvalid, ...rest },
  ref,
) {
  return (
    <textarea
      ref={ref}
      aria-invalid={invalid || ariaInvalid}
      className={clsx(
        css.textarea,
        resize === "vertical" && css.resizeVertical,
        invalid && css.invalid,
        className,
      )}
      {...rest}
    />
  );
});
