/** Collaborative AI virtual cursor and identity pill gliding across the streamed viewport. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import type {
  SidebarBrowserActionKind,
  SidebarBrowserTargetRect,
} from "@codexhost/shared-contracts/sidebar-browser";
import { IconCursorPointer } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  resolveVirtualCursorPosition,
  type CursorPillPlacement,
  type CursorPosition,
} from "./collab-layout.ts";
import css from "./BrowserAgentOverlay.module.css";

export { resolveVirtualCursorPosition, type CursorPillPlacement, type CursorPosition };

export interface BrowserVirtualCursorProps {
  readonly visible: boolean;
  readonly agentLabel?: string;
  readonly targetRect?: SidebarBrowserTargetRect;
  readonly actionSeq?: number;
  readonly actionKind?: SidebarBrowserActionKind;
}

const EXIT_CLEANUP_MS = 160;
const PRESS_DURATION_MS = 180;

function isPressAction(kind: SidebarBrowserActionKind | undefined): boolean {
  return kind === "click" || kind === "check" || kind === "select";
}

/** Pointer-transparent collaborative virtual cursor anchored to a text-avoiding target point. */
export function BrowserVirtualCursor({
  visible,
  agentLabel,
  targetRect,
  actionSeq,
  actionKind,
}: BrowserVirtualCursorProps): ReactNode {
  const [rendered, setRendered] = useState<CursorPosition | undefined>(undefined);
  const [pressState, setPressState] = useState<{ readonly seq: number } | undefined>(undefined);
  const lastPressedSeqRef = useRef(0);
  const active = visible && targetRect !== undefined;

  useEffect(() => {
    if (active && targetRect !== undefined) {
      setRendered(resolveVirtualCursorPosition(targetRect, agentLabel?.trim() || "Agent"));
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

  useEffect(() => {
    if (!active || actionSeq === undefined || actionSeq <= 0 || !isPressAction(actionKind)) {
      return;
    }
    if (actionSeq === lastPressedSeqRef.current) return;
    lastPressedSeqRef.current = actionSeq;
    setPressState({ seq: actionSeq });
    const timer = setTimeout(() => {
      setPressState((current) => (current?.seq === actionSeq ? undefined : current));
    }, PRESS_DURATION_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [active, actionSeq, actionKind]);

  if (rendered === undefined) return null;

  return (
    <div
      className={css.cursorTrack}
      data-visible={active ? "true" : "false"}
      style={{
        transform: `translate3d(${rendered.xPct.toFixed(3)}%, ${rendered.yPct.toFixed(3)}%, 0)`,
      }}
      aria-hidden="true"
    >
      <div className={css.cursorHead} data-placement={rendered.placement}>
        <span
          key={pressState?.seq ?? 0}
          className={css.cursorPointerWrap}
          data-pressing={pressState !== undefined ? "true" : undefined}
        >
          <IconCursorPointer className={css.cursorPointer} />
        </span>
        <span className={css.cursorPill}>{rendered.label}</span>
      </div>
    </div>
  );
}
