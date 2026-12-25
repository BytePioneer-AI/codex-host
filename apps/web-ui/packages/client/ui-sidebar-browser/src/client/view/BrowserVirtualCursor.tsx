/** Collaborative AI virtual cursor and identity pill gliding across the streamed viewport. */
import { useEffect, useState, type ReactNode } from "react";
import type { SidebarBrowserTargetRect } from "@codexhost/shared-contracts/sidebar-browser";
import css from "./BrowserAgentOverlay.module.css";

export interface BrowserVirtualCursorProps {
  readonly visible: boolean;
  readonly agentLabel?: string;
  readonly targetRect?: SidebarBrowserTargetRect;
}

interface CursorPosition {
  readonly xPct: number;
  readonly yPct: number;
  readonly label: string;
}

const EXIT_CLEANUP_MS = 160;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function toCursorPosition(rect: SidebarBrowserTargetRect, label: string): CursorPosition {
  const vw = Math.max(1, rect.viewportWidth);
  const vh = Math.max(1, rect.viewportHeight);
  const xPct = clamp(((rect.x + rect.width / 2) / vw) * 100, 1, 99);
  const yPct = clamp(((rect.y + rect.height / 2) / vh) * 100, 1, 99);
  return { xPct, yPct, label };
}

/** Pointer-transparent collaborative virtual cursor anchored to the normalized target center. */
export function BrowserVirtualCursor({
  visible,
  agentLabel,
  targetRect,
}: BrowserVirtualCursorProps): ReactNode {
  const [rendered, setRendered] = useState<CursorPosition | undefined>(undefined);
  const active = visible && targetRect !== undefined;

  useEffect(() => {
    if (active && targetRect !== undefined) {
      setRendered(toCursorPosition(targetRect, agentLabel?.trim() || "Agent"));
      return;
    }
    if (rendered === undefined) return;
    const timer = setTimeout(() => {
      setRendered(undefined);
    }, EXIT_CLEANUP_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [active, targetRect, agentLabel, rendered !== undefined]);

  if (rendered === undefined) return null;

  const flipX = rendered.xPct > 70;
  const flipY = rendered.yPct > 82;

  return (
    <div
      className={css.cursorTrack}
      data-visible={active ? "true" : "false"}
      style={{
        transform: `translate3d(${rendered.xPct.toFixed(3)}%, ${rendered.yPct.toFixed(3)}%, 0)`,
      }}
      aria-hidden="true"
    >
      <div
        className={css.cursorHead}
        data-flip-x={flipX || undefined}
        data-flip-y={flipY || undefined}
      >
        {/* ui-style-allow: expressive collaborative AI virtual cursor pointer glyph */}
        <svg className={css.cursorPointer} width="18" height="20" viewBox="0 0 18 20" fill="none">
          <path
            d="M2.2 1.8L15.4 9.7L9.3 11.4L6.4 17.5L2.2 1.8Z"
            className={css.cursorPointerPath}
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
        </svg>
        <span className={css.cursorPill}>{rendered.label}</span>
      </div>
    </div>
  );
}
