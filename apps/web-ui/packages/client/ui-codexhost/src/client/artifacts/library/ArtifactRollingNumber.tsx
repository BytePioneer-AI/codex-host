// Adapted from TUFFUI (https://tuffui.com/r/rolling-number.json) · MIT License · Copyright (c) 2026 TUFFUI contributors
/** Odometer-style rolling number using pure CSS transform and --dsw-* motion tokens. */
import { memo, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import css from "./ArtifactRollingNumber.module.css";

export interface ArtifactRollingNumberProps {
  readonly value: number;
  readonly className?: string | undefined;
}

const DIGITS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;

export const ArtifactRollingNumber = memo(function ArtifactRollingNumber({
  value,
  className,
}: ArtifactRollingNumberProps): ReactNode {
  const safeValue = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  const text = String(safeValue);
  const chars = Array.from(text);

  return (
    <span dir="ltr" className={clsx(css.root, className)}>
      <span className={css.srOnly}>{text}</span>
      <span aria-hidden="true" className={css.track}>
        {chars.map((char, index) => {
          const fromRight = chars.length - 1 - index;
          const digit = Number(char);
          if (!Number.isInteger(digit) || digit < 0 || digit > 9) {
            return (
              <span key={`${fromRight}-${char}`} className={css.staticChar}>
                {char}
              </span>
            );
          }
          const wheelStyle = {
            "--artifact-digit-offset": `${-digit * 10}%`,
            "--artifact-digit-delay": `${fromRight * 24}ms`,
          } as CSSProperties;
          return (
            <span key={fromRight} className={css.slot}>
              <span className={css.placeholder}>0</span>
              <span className={css.wheel} style={wheelStyle}>
                {DIGITS.map((d) => (
                  <span key={d} className={css.digit}>
                    {d}
                  </span>
                ))}
              </span>
            </span>
          );
        })}
      </span>
    </span>
  );
});
