/**
 * Right-edge Overview Ruler strip (JetBrains-style diff minimap bar):
 * Draws proportional colored bands for added/deleted/modified/moved hunks and
 * a translucent viewport indicator; clicking jumps directly to that file position.
 */
import type { MouseEvent, ReactNode } from "react";
import type { ComparisonHunk } from "./diff-ribbons.ts";
import css from "./GitDiffView.module.css";

export interface GitDiffOverviewRulerProps {
  readonly totalLines: number;
  readonly hunks: readonly ComparisonHunk[];
  /** Normalized `[0..1]` viewport top and height fractions of the primary scroller. */
  readonly viewportTop: number;
  readonly viewportHeight: number;
  readonly onJumpFraction: (fraction: number) => void;
}

export function GitDiffOverviewRuler({
  totalLines,
  hunks,
  viewportTop,
  viewportHeight,
  onJumpFraction,
}: GitDiffOverviewRulerProps): ReactNode {
  const safeTotal = Math.max(1, totalLines);

  const handleClick = (event: MouseEvent<HTMLDivElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.height <= 0) return;
    const fraction = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    onJumpFraction(fraction);
  };

  return (
    <div className={css.overviewRuler} role="presentation" onClick={handleClick}>
      <div
        className={css.overviewViewport}
        style={{
          top: `${Math.max(0, Math.min(100, viewportTop * 100))}%`,
          height: `${Math.max(4, Math.min(100, viewportHeight * 100))}%`,
        }}
      />
      {hunks.map((hunk) => {
        const startLine = hunk.startLine2;
        const span = Math.max(1, hunk.endLine2 - hunk.startLine2);
        const topPct = (startLine / safeTotal) * 100;
        const heightPct = Math.max(0.6, (span / safeTotal) * 100);
        const isMoved = hunk.movedInId !== undefined || hunk.movedOutId !== undefined;
        const tone = isMoved ? "moved" : hunk.kind;

        return (
          <div
            key={hunk.index}
            className={css.overviewMark}
            data-tone={tone}
            style={{
              top: `${Math.min(99, topPct)}%`,
              height: `${Math.min(100 - topPct, heightPct)}%`,
            }}
          />
        );
      })}
    </div>
  );
}
