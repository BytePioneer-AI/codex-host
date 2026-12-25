/** Normalized-coordinate action target feedback (dual-ring click ripple, fill focus ring, hover frame). */
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import type {
  SidebarBrowserActionKind,
  SidebarBrowserTargetRect,
} from "@codexhost/shared-contracts/sidebar-browser";
import css from "./BrowserAgentOverlay.module.css";

export interface BrowserTargetRippleProps {
  readonly active: boolean;
  readonly actionSeq: number;
  readonly actionKind?: SidebarBrowserActionKind;
  readonly targetRect?: SidebarBrowserTargetRect;
}

type RippleVariant = "click" | "fill" | "hover";

interface ActiveRipple {
  readonly seq: number;
  readonly variant: RippleVariant;
  readonly rect: SidebarBrowserTargetRect;
}

// Primary ring (460ms) + staggered echo ring (70ms delay + 520ms) completes within 600ms.
const CLICK_DURATION_MS = 600;
const FILL_DURATION_MS = 1200;

function resolveRippleVariant(
  kind: SidebarBrowserActionKind | undefined,
): RippleVariant | undefined {
  switch (kind) {
    case "click":
    case "check":
    case "select":
      return "click";
    case "fill":
    case "type":
    case "press":
      return "fill";
    case "hover":
      return "hover";
    default:
      return undefined;
  }
}

function clampPct(value: number, min = 0, max = 100): number {
  return Math.min(max, Math.max(min, value));
}

function rectToPercentBox(rect: SidebarBrowserTargetRect): CSSProperties {
  const vw = Math.max(1, rect.viewportWidth);
  const vh = Math.max(1, rect.viewportHeight);
  const left = clampPct((rect.x / vw) * 100, 0, 99);
  const top = clampPct((rect.y / vh) * 100, 0, 99);
  const width = clampPct((rect.width / vw) * 100, 0.5, 100 - left);
  const height = clampPct((rect.height / vh) * 100, 0.5, 100 - top);
  return {
    left: `${left.toFixed(3)}%`,
    top: `${top.toFixed(3)}%`,
    width: `${width.toFixed(3)}%`,
    height: `${height.toFixed(3)}%`,
  };
}

/** Renders short-lived pointer-transparent visual feedback at the Agent's normalized target rect. */
export function BrowserTargetRipple({
  active,
  actionSeq,
  actionKind,
  targetRect,
}: BrowserTargetRippleProps): ReactNode {
  const [ripple, setRipple] = useState<ActiveRipple | undefined>(undefined);

  useEffect(() => {
    if (!active || targetRect === undefined) {
      setRipple(undefined);
      return;
    }
    const variant = resolveRippleVariant(actionKind);
    if (variant === undefined) {
      setRipple(undefined);
      return;
    }
    const next: ActiveRipple = { seq: actionSeq, variant, rect: targetRect };
    setRipple(next);
    if (variant === "hover") return;
    const timeoutMs = variant === "click" ? CLICK_DURATION_MS : FILL_DURATION_MS;
    const timer = setTimeout(() => {
      setRipple((current) => (current?.seq === next.seq ? undefined : current));
    }, timeoutMs);
    return () => {
      clearTimeout(timer);
    };
  }, [active, actionSeq, actionKind, targetRect]);

  if (ripple === undefined) return null;

  const boxStyle = rectToPercentBox(ripple.rect);
  const vw = Math.max(1, ripple.rect.viewportWidth);
  const vh = Math.max(1, ripple.rect.viewportHeight);
  const centerX = clampPct(((ripple.rect.x + ripple.rect.width / 2) / vw) * 100, 0.5, 99.5);
  const centerY = clampPct(((ripple.rect.y + ripple.rect.height / 2) / vh) * 100, 0.5, 99.5);

  return (
    <div className={css.targetLayer} aria-hidden="true">
      <div
        key={`box-${String(ripple.seq)}`}
        className={css.targetBox}
        data-variant={ripple.variant}
        style={boxStyle}
      />
      {ripple.variant === "click" && (
        <div
          key={`pulse-${String(ripple.seq)}`}
          className={css.clickPulse}
          style={{ left: `${centerX.toFixed(3)}%`, top: `${centerY.toFixed(3)}%` }}
        >
          <span className={css.clickDot} />
          <span className={css.clickRingPrimary} />
          <span className={css.clickRingEcho} />
        </div>
      )}
    </div>
  );
}
