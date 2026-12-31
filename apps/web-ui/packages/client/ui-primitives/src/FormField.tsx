/**
 * Shared form field container aligning label, required indicator, trailing meta,
 * control slot, helper description, and validation error.
 */
import type { ReactNode } from "react";
import clsx from "clsx";
import css from "./FormField.module.css";

export interface FormFieldProps {
  readonly label?: ReactNode;
  readonly htmlFor?: string;
  readonly description?: ReactNode;
  readonly error?: ReactNode;
  readonly required?: boolean;
  readonly meta?: ReactNode;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}

export function FormField({
  label,
  htmlFor,
  description,
  error,
  required = false,
  meta,
  disabled = false,
  className,
  children,
}: FormFieldProps): ReactNode {
  const hasHeader = label != null || meta != null;

  return (
    <div
      className={clsx(css.field, className)}
      data-disabled={disabled ? "true" : undefined}
      data-invalid={error != null ? "true" : undefined}
    >
      {hasHeader && (
        <div className={css.head}>
          {label != null &&
            (htmlFor ? (
              <label htmlFor={htmlFor} className={css.label}>
                <span>{label}</span>
                {required && (
                  <span className={css.required} aria-hidden="true">
                    *
                  </span>
                )}
              </label>
            ) : (
              <span className={css.label}>
                <span>{label}</span>
                {required && (
                  <span className={css.required} aria-hidden="true">
                    *
                  </span>
                )}
              </span>
            ))}
          {meta != null && <span className={css.meta}>{meta}</span>}
        </div>
      )}
      <div className={css.control}>{children}</div>
      {description != null && <p className={css.description}>{description}</p>}
      {error != null && (
        <p className={css.error} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
