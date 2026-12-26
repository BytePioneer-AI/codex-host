/** Collaborative virtual cursor pointer glyph with constant white outer stroke. */
import type { ReactElement } from "react";

export interface IconCursorPointerProps {
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly className?: string | undefined;
}

/**
 * Crisp pointer arrow whose tip sits at `(2.8, 2.2)` in a `20x22` viewBox.
 * Uses `currentColor` fill and `--dsw-static-neutral-00` outer stroke so contrast stays sharp
 * over both light and dark surfaces.
 */
export function IconCursorPointer({
  width = 19,
  height = 21,
  className,
}: IconCursorPointerProps): ReactElement {
  return (
    <svg
      width={width}
      height={height}
      viewBox="0 0 20 22"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M3.1 2.1L16.7 10.6C17.4 11.0 17.2 12.1 16.4 12.3L10.8 13.5L8.2 18.8C7.8 19.6 6.7 19.4 6.5 18.6L2.4 3.0C2.2 2.3 2.5 1.7 3.1 2.1Z"
        fill="currentColor"
        stroke="var(--dsw-static-neutral-00)"
        strokeWidth="1.8"
        strokeLinejoin="round"
        style={{ paintOrder: "stroke fill" }}
      />
    </svg>
  );
}
