import { memo } from "react";
import css from "./DotGridLoader.module.css";

/** Diagonal wave indices (col + row) for a 3x3 dot matrix in row-major order. */
const DOT_DIAGONALS = [0, 1, 2, 1, 2, 3, 2, 3, 4] as const;

export interface DotGridLoaderProps {
  readonly className?: string;
}

/**
 * Pure-CSS 3x3 pixel dot-grid loader with a diagonal comet wave.
 * Adapted from BoardUI Agent Thinking (MIT License).
 */
export const DotGridLoader = memo(function DotGridLoader({ className }: DotGridLoaderProps) {
  return (
    <span
      aria-hidden="true"
      data-dot-grid-loader=""
      className={className ? `${css.grid} ${className}` : css.grid}
    >
      {DOT_DIAGONALS.map((diagonal, index) => (
        <span key={index} className={css.dot} data-diagonal={diagonal} />
      ))}
    </span>
  );
});
