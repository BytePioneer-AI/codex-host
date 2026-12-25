/** Optical edge aura, collaborative virtual cursor, action ripples, scale badge, and smart-dodge HUD. */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { SidebarBrowserControlState } from "@codexhost/shared-contracts/sidebar-browser";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import {
  Button,
  IconCloseOutlineRegular,
  TextShimmer,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { BrowserStreamMetrics } from "../browser/BrowserFrame.ts";
import type {} from "../locales.ts";
import { BrowserTargetRipple } from "./BrowserTargetRipple.tsx";
import { BrowserVirtualCursor } from "./BrowserVirtualCursor.tsx";
import css from "./BrowserAgentOverlay.module.css";

const USER_CONTROL_AUTO_COLLAPSE_MS = 10_000;
const TAKEOVER_FLASH_MS = 200;
const SMART_DODGE_BOTTOM_THRESHOLD = 0.78;
const SCALE_BADGE_THRESHOLD = 0.96;

export interface BrowserAgentOverlayProps {
  readonly control?: SidebarBrowserControlState;
  readonly streamScale?: number;
  readonly streamMetrics?: BrowserStreamMetrics;
  readonly onTakeover: () => void;
  readonly onHandback: () => void;
  readonly t: TranslateNS<"sidebarBrowser">;
}

function shouldDodgeToTop(control: SidebarBrowserControlState | undefined): boolean {
  if (control?.mode !== "agent_driving" || control.targetRect === undefined) return false;
  const { y, height, viewportHeight } = control.targetRect;
  if (viewportHeight <= 0) return false;
  return (y + height) / viewportHeight > SMART_DODGE_BOTTOM_THRESHOLD;
}

function stageStyleFor(metrics: BrowserStreamMetrics | undefined): CSSProperties | undefined {
  if (metrics === undefined || metrics.displayWidth <= 0 || metrics.displayHeight <= 0) {
    return undefined;
  }
  return {
    left: `${String(metrics.offsetX)}px`,
    top: `${String(metrics.offsetY)}px`,
    width: `${String(metrics.displayWidth)}px`,
    height: `${String(metrics.displayHeight)}px`,
    right: "auto",
    bottom: "auto",
  };
}

/** Full stream-canvas overlay for collaborative tabs (zero pointer blocking on the viewport). */
export function BrowserAgentOverlay({
  control,
  streamScale,
  streamMetrics,
  onTakeover,
  onHandback,
  t,
}: BrowserAgentOverlayProps): ReactNode {
  const mode = control?.mode ?? "idle";
  const isDriving = control?.mode === "agent_driving";
  const isUserControl = control?.mode === "user_control";
  const canHandback = control?.mode === "user_control" && control.canHandback !== false;
  const tookOverAt = control?.mode === "user_control" ? control.tookOverAt : undefined;

  const previousModeRef = useRef(mode);
  const [takeoverFlash, setTakeoverFlash] = useState(false);
  const [collapsedUserPill, setCollapsedUserPill] = useState(false);

  // Brief neutral edge flash when transitioning directly from Agent control to user takeover.
  useEffect(() => {
    const previousMode = previousModeRef.current;
    previousModeRef.current = mode;
    if (previousMode === "agent_driving" && mode === "user_control") {
      setTakeoverFlash(true);
      const timer = setTimeout(() => {
        setTakeoverFlash(false);
      }, TAKEOVER_FLASH_MS);
      return () => {
        clearTimeout(timer);
      };
    }
    return undefined;
  }, [mode]);

  // Collapse the user-control capsule into a quiet corner button after 10s so the page stays clear.
  useEffect(() => {
    if (!isUserControl) {
      setCollapsedUserPill(false);
      return;
    }
    setCollapsedUserPill(false);
    const timer = setTimeout(() => {
      setCollapsedUserPill(true);
    }, USER_CONTROL_AUTO_COLLAPSE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [isUserControl, tookOverAt]);

  const showScaleBadge = streamScale !== undefined && streamScale < SCALE_BADGE_THRESHOLD;
  const scalePercent = showScaleBadge ? Math.max(10, Math.round(streamScale * 100)) : undefined;

  if (!isDriving && !isUserControl && !takeoverFlash && !showScaleBadge) {
    return null;
  }

  const dodgeTop = shouldDodgeToTop(control);
  const agentLabel =
    control?.mode === "agent_driving" ? control.agentLabel : t("collab.defaultAgent");
  const actionText =
    control?.mode === "agent_driving"
      ? control.actionText.trim() || t("collab.drivingFallback")
      : "";
  const stageStyle = stageStyleFor(streamMetrics);

  return (
    <div className={css.overlayRoot} data-control-mode={mode}>
      <div className={css.stage} style={stageStyle}>
        <BrowserTargetRipple
          active={isDriving}
          actionSeq={control?.mode === "agent_driving" ? control.actionSeq : 0}
          actionKind={control?.mode === "agent_driving" ? control.actionKind : undefined}
          targetRect={control?.mode === "agent_driving" ? control.targetRect : undefined}
        />
        <BrowserVirtualCursor
          visible={isDriving}
          agentLabel={agentLabel}
          targetRect={control?.mode === "agent_driving" ? control.targetRect : undefined}
        />
      </div>

      <div className={css.auraWash} data-active={isDriving ? "true" : "false"} aria-hidden="true" />
      <div className={css.auraRim} data-active={isDriving ? "true" : "false"} aria-hidden="true" />
      {takeoverFlash && <div className={css.takeoverFlash} aria-hidden="true" />}

      {scalePercent !== undefined && (
        <span
          className={css.scaleBadge}
          title={t("collab.scaleTooltip", { percent: String(scalePercent) })}
          aria-label={t("collab.scaleTooltip", { percent: String(scalePercent) })}
        >
          {`${String(scalePercent)}%`}
        </span>
      )}

      {isDriving && (
        <div
          className={css.hudDock}
          data-position={dodgeTop ? "top" : "bottom"}
          role="status"
          aria-live="polite"
        >
          <div
            className={css.hudPill}
            data-mode="driving"
            onPointerDown={(event) => {
              event.stopPropagation();
            }}
          >
            <span className={css.drivingDot} aria-hidden="true" />
            <span className={css.hudText}>
              <span className={css.agentName}>{agentLabel}</span>
              <span className={css.actionCopy} title={actionText}>
                <TextShimmer active>{actionText}</TextShimmer>
              </span>
            </span>
            <Tooltip label={t("collab.takeoverTooltip")} side={dodgeTop ? "bottom" : "top"}>
              <Button
                variant="tinted"
                size="sm"
                className={css.hudActionButton}
                onClick={(event) => {
                  event.stopPropagation();
                  onTakeover();
                }}
              >
                {t("collab.takeover")}
              </Button>
            </Tooltip>
          </div>
        </div>
      )}

      {isUserControl && !collapsedUserPill && (
        <div className={css.hudDock} data-position="bottom" role="status" aria-live="polite">
          <div
            className={css.hudPill}
            data-mode="user"
            onPointerDown={(event) => {
              event.stopPropagation();
            }}
          >
            <span className={css.userDot} aria-hidden="true" />
            <span className={css.userLabel}>{t("collab.takenOver")}</span>
            {canHandback && (
              <Button
                variant="outline"
                size="sm"
                className={css.hudActionButton}
                onClick={(event) => {
                  event.stopPropagation();
                  onHandback();
                }}
              >
                {t("collab.handback")}
              </Button>
            )}
            <button
              type="button"
              className={css.hudDismissButton}
              aria-label={t("collab.dismiss")}
              title={t("collab.dismiss")}
              onClick={(event) => {
                event.stopPropagation();
                setCollapsedUserPill(true);
              }}
            >
              <IconCloseOutlineRegular size={12} />
            </button>
          </div>
        </div>
      )}

      {isUserControl && collapsedUserPill && canHandback && (
        <div className={css.cornerDock}>
          <Button
            variant="outline"
            size="sm"
            className={css.cornerHandbackButton}
            onPointerDown={(event) => {
              event.stopPropagation();
            }}
            onClick={(event) => {
              event.stopPropagation();
              onHandback();
            }}
          >
            {t("collab.handbackShort")}
          </Button>
        </div>
      )}
    </div>
  );
}

export interface BrowserDegradedControlBarProps {
  readonly control?: SidebarBrowserControlState;
  readonly onTakeover: () => void;
  readonly onHandback: () => void;
  readonly t: TranslateNS<"sidebarBrowser">;
}

/**
 * Non-overlapping top edge shimmer + status bar for native WebView carriers where
 * DOM overlays inside `.viewport` would be occluded by OS-hosted child views.
 */
export function BrowserDegradedControlBar({
  control,
  onTakeover,
  onHandback,
  t,
}: BrowserDegradedControlBarProps): ReactNode {
  if (control === undefined || control.mode === "idle") return null;
  const isDriving = control.mode === "agent_driving";
  const label = isDriving ? control.agentLabel : t("collab.takenOver");
  const action = isDriving ? control.actionText.trim() || t("collab.drivingFallback") : "";
  return (
    <div className={css.degradedWrap} data-mode={control.mode} role="status" aria-live="polite">
      {isDriving && <div className={css.degradedBeam} aria-hidden="true" />}
      <div className={css.degradedRow}>
        <span className={isDriving ? css.drivingDot : css.userDot} aria-hidden="true" />
        <span className={css.degradedText}>
          <span className={css.agentName}>{label}</span>
          {action !== "" && <span className={css.actionCopy}>{action}</span>}
        </span>
        {isDriving ? (
          <Button variant="tinted" size="sm" className={css.degradedAction} onClick={onTakeover}>
            {t("collab.takeover")}
          </Button>
        ) : control.canHandback !== false ? (
          <Button variant="outline" size="sm" className={css.degradedAction} onClick={onHandback}>
            {t("collab.handback")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
