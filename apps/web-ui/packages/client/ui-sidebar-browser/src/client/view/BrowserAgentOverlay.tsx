/** Optical edge aura, collaborative virtual cursor, action ripples, and smart-sidestep HUD. */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { SidebarBrowserControlState } from "@codexhost/shared-contracts/sidebar-browser";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import { Cursor02Icon } from "@hugeicons/core-free-icons";
import {
  Button,
  IconCloseOutlineRegular,
  IconSwapOutlineRegular,
  Tooltip,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { BrowserStreamMetrics } from "../browser/BrowserFrame.ts";
import type {} from "../locales.ts";
import { AgentHarnessIcon } from "./agent-harness-icon.tsx";
import { BrowserTargetRipple } from "./BrowserTargetRipple.tsx";
import { BrowserVirtualCursor } from "./BrowserVirtualCursor.tsx";
import { resolveHudDockPlacement, type HudDockPlacement } from "./collab-layout.ts";
import css from "./BrowserAgentOverlay.module.css";

export { resolveHudDockPlacement, type HudDockPlacement };

const USER_CONTROL_AUTO_COLLAPSE_MS = 6_000;
const TAKEOVER_FLASH_MS = 180;
const TAKEOVER_NUDGE_MS = 420;

export interface BrowserAgentOverlayProps {
  readonly control?: SidebarBrowserControlState;
  readonly streamMetrics?: BrowserStreamMetrics;
  readonly onTakeover: () => void;
  readonly onHandback: () => void;
  readonly onDismiss?: () => void;
  readonly t: TranslateNS<"sidebarBrowser">;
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

/**
 * Full stream-canvas overlay for collaborative tabs: shields accidental pointer/wheel input while
 * the Agent is driving and stays fully pass-through once control is idle or handed to the user.
 */
export function BrowserAgentOverlay({
  control,
  streamMetrics,
  onTakeover,
  onHandback,
  onDismiss,
  t,
}: BrowserAgentOverlayProps): ReactNode {
  const mode = control?.mode ?? "idle";
  const isDriving = control?.mode === "agent_driving";
  const isAwaitingUser = control?.mode === "awaiting_user";
  const isUserControl = control?.mode === "user_control";
  const canHandback = control?.mode === "user_control" && control.canHandback !== false;
  const tookOverAt = control?.mode === "user_control" ? control.tookOverAt : undefined;
  const awaitingReason = control?.mode === "awaiting_user" ? control.reason : undefined;
  const userHandoffReason = control?.mode === "user_control" ? control.handoffReason : undefined;

  const previousModeRef = useRef(mode);
  const nudgeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [takeoverFlash, setTakeoverFlash] = useState(false);
  const [nudgeTakeover, setNudgeTakeover] = useState(false);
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

  useEffect(() => {
    if (!isDriving) {
      clearTimeout(nudgeTimerRef.current);
      nudgeTimerRef.current = undefined;
      setNudgeTakeover(false);
    }
    return () => {
      clearTimeout(nudgeTimerRef.current);
      nudgeTimerRef.current = undefined;
    };
  }, [isDriving]);

  const triggerTakeoverNudge = (): void => {
    if (!isDriving) return;
    clearTimeout(nudgeTimerRef.current);
    setNudgeTakeover(true);
    nudgeTimerRef.current = setTimeout(() => {
      nudgeTimerRef.current = undefined;
      setNudgeTakeover(false);
    }, TAKEOVER_NUDGE_MS);
  };

  // Collapse the user-control capsule into a quiet corner button after 6s so the page stays clear.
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

  if (!isDriving && !isAwaitingUser && !isUserControl && !takeoverFlash) {
    return null;
  }

  const hudPlacement = resolveHudDockPlacement(control);
  const agentLabel =
    control?.mode === "agent_driving" || control?.mode === "awaiting_user"
      ? control.agentLabel
      : t("collab.defaultAgent");
  const operatingCopy = t("collab.operating", { agent: agentLabel });
  const awaitingCopy = t("collab.awaitingUser");
  const stageStyle = stageStyleFor(streamMetrics);
  const isFramedStage =
    streamMetrics !== undefined && (streamMetrics.offsetX > 0 || streamMetrics.offsetY > 0);

  return (
    <div
      className={css.overlayRoot}
      data-control-mode={mode}
      tabIndex={isDriving ? -1 : undefined}
      onPointerDown={
        isDriving
          ? (event) => {
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.focus({ preventScroll: true });
              triggerTakeoverNudge();
            }
          : undefined
      }
      onMouseDown={
        isDriving
          ? (event) => {
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.focus({ preventScroll: true });
            }
          : undefined
      }
      onClick={
        isDriving
          ? (event) => {
              event.preventDefault();
              event.stopPropagation();
            }
          : undefined
      }
      onContextMenu={
        isDriving
          ? (event) => {
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.focus({ preventScroll: true });
              triggerTakeoverNudge();
            }
          : undefined
      }
      onWheel={
        isDriving
          ? (event) => {
              event.stopPropagation();
              triggerTakeoverNudge();
            }
          : undefined
      }
    >
      <div
        className={css.stage}
        data-framed={isFramedStage ? "true" : undefined}
        style={stageStyle}
      >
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

      <div
        className={css.auraBloom}
        data-active={isDriving ? "true" : "false"}
        aria-hidden="true"
      />
      <div className={css.auraRim} data-active={isDriving ? "true" : "false"} aria-hidden="true" />
      <div
        className={css.auraTopSeam}
        data-active={isDriving ? "true" : "false"}
        aria-hidden="true"
      />
      {takeoverFlash && <div className={css.takeoverFlash} aria-hidden="true" />}

      {isDriving && (
        <div className={css.hudDock} data-placement={hudPlacement} role="status" aria-live="polite">
          <div
            className={css.hudPill}
            data-mode="driving"
            onPointerDown={(event) => {
              event.stopPropagation();
            }}
            onMouseDown={(event) => {
              event.stopPropagation();
            }}
            onClick={(event) => {
              event.stopPropagation();
            }}
            onWheel={(event) => {
              event.stopPropagation();
            }}
          >
            <span className={css.identityBadge} aria-hidden="true">
              <AgentHarnessIcon
                agentLabel={agentLabel}
                size={17}
                className={css.harnessGlyph}
                fallbackClassName={css.fallbackGlyph}
              />
            </span>
            <span className={css.hudText}>
              <span className={css.agentName}>{operatingCopy}</span>
            </span>
            <Tooltip
              label={t("collab.takeoverTooltip")}
              side={hudPlacement === "top-right" ? "bottom" : "top"}
            >
              <Button
                variant="ghost"
                size="sm"
                icon={<UiIcon icon={Cursor02Icon} size={14} strokeWidth={1.7} />}
                className={`${css.hudActionButton} ${css.hudTakeoverButton}`}
                data-nudged={nudgeTakeover ? "true" : undefined}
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

      {isAwaitingUser && (
        <div
          className={css.hudDock}
          data-placement="bottom-center"
          role="status"
          aria-live="polite"
        >
          <div
            className={css.hudPill}
            data-mode="awaiting"
            onPointerDown={(event) => {
              event.stopPropagation();
            }}
          >
            <span
              className={`${css.identityBadge} ${css.awaitingIdentityBadge}`}
              aria-hidden="true"
            >
              <AgentHarnessIcon
                agentLabel={agentLabel}
                size={17}
                className={css.harnessGlyph}
                fallbackClassName={css.fallbackGlyph}
              />
            </span>
            <span className={css.hudText}>
              <span className={css.agentName}>{awaitingCopy}</span>
              {awaitingReason && (
                <span className={css.reasonCopy} title={awaitingReason}>
                  {awaitingReason}
                </span>
              )}
            </span>
            <div className={css.hudControls}>
              <Button
                variant="ghost"
                size="sm"
                icon={<UiIcon icon={Cursor02Icon} size={14} strokeWidth={1.7} />}
                className={`${css.hudActionButton} ${css.hudTakeoverButton}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onTakeover();
                }}
              >
                {t("collab.takeover")}
              </Button>
              {onDismiss !== undefined && (
                <button
                  type="button"
                  className={css.hudDismissButton}
                  aria-label={t("collab.dismiss")}
                  title={t("collab.dismiss")}
                  onClick={(event) => {
                    event.stopPropagation();
                    onDismiss();
                  }}
                >
                  <IconCloseOutlineRegular size={14} />
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {isUserControl && !collapsedUserPill && (
        <div
          className={css.hudDock}
          data-placement="bottom-center"
          role="status"
          aria-live="polite"
        >
          <div
            className={css.hudPill}
            data-mode="user"
            onPointerDown={(event) => {
              event.stopPropagation();
            }}
          >
            <span className={`${css.identityBadge} ${css.userIdentityBadge}`} aria-hidden="true">
              <UiIcon icon={Cursor02Icon} size={14} strokeWidth={1.65} />
            </span>
            <span className={css.hudText}>
              <span className={css.userLabel}>{t("collab.takenOver")}</span>
              {userHandoffReason && (
                <span className={css.reasonCopy} title={userHandoffReason}>
                  {userHandoffReason}
                </span>
              )}
            </span>
            <div className={css.hudControls}>
              {canHandback && (
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<IconSwapOutlineRegular size={14} />}
                  className={`${css.hudActionButton} ${css.hudHandbackButton}`}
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
                  if (onDismiss !== undefined) onDismiss();
                  else setCollapsedUserPill(true);
                }}
              >
                <IconCloseOutlineRegular size={14} />
              </button>
            </div>
          </div>
        </div>
      )}

      {isUserControl && collapsedUserPill && canHandback && (
        <div className={css.cornerDock}>
          <div
            className={css.cornerCapsule}
            onPointerDown={(event) => {
              event.stopPropagation();
            }}
          >
            <Tooltip label={t("collab.handback")} side="top">
              <Button
                variant="ghost"
                size="sm"
                icon={<IconSwapOutlineRegular size={14} />}
                className={css.cornerHandbackButton}
                onClick={(event) => {
                  event.stopPropagation();
                  onHandback();
                }}
              >
                {t("collab.handbackShort")}
              </Button>
            </Tooltip>
            {onDismiss !== undefined && (
              <button
                type="button"
                className={css.cornerDismissButton}
                aria-label={t("collab.dismiss")}
                title={t("collab.dismiss")}
                onClick={(event) => {
                  event.stopPropagation();
                  onDismiss();
                }}
              >
                <IconCloseOutlineRegular size={13} />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export interface BrowserDegradedControlBarProps {
  readonly control?: SidebarBrowserControlState;
  readonly onTakeover: () => void;
  readonly onHandback: () => void;
  readonly onDismiss?: () => void;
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
  onDismiss,
  t,
}: BrowserDegradedControlBarProps): ReactNode {
  if (control === undefined || control.mode === "idle") return null;
  const isDriving = control.mode === "agent_driving";
  const isAwaitingUser = control.mode === "awaiting_user";
  const label = isDriving
    ? t("collab.operating", { agent: control.agentLabel })
    : isAwaitingUser
      ? t("collab.awaitingUser")
      : t("collab.takenOver");
  const secondaryReason = isAwaitingUser
    ? control.reason
    : control.mode === "user_control"
      ? control.handoffReason
      : undefined;
  return (
    <div className={css.degradedWrap} data-mode={control.mode} role="status" aria-live="polite">
      {isDriving && <div className={css.degradedBeam} aria-hidden="true" />}
      <div className={css.degradedRow}>
        <span
          className={
            isDriving
              ? css.identityBadge
              : isAwaitingUser
                ? `${css.identityBadge} ${css.awaitingIdentityBadge}`
                : `${css.identityBadge} ${css.userIdentityBadge}`
          }
          aria-hidden="true"
        >
          {isDriving || isAwaitingUser ? (
            <AgentHarnessIcon
              agentLabel={control.agentLabel}
              size={17}
              className={css.harnessGlyph}
              fallbackClassName={css.fallbackGlyph}
            />
          ) : (
            <UiIcon icon={Cursor02Icon} size={14} strokeWidth={1.65} />
          )}
        </span>
        <span className={css.degradedText}>
          <span className={css.agentName}>{label}</span>
          {secondaryReason && (
            <span className={css.reasonCopy} title={secondaryReason}>
              {secondaryReason}
            </span>
          )}
        </span>
        <div className={css.hudControls}>
          {isDriving || isAwaitingUser ? (
            <Button
              variant="ghost"
              size="sm"
              icon={<UiIcon icon={Cursor02Icon} size={14} strokeWidth={1.7} />}
              className={`${css.degradedAction} ${css.hudActionButton} ${css.hudTakeoverButton}`}
              onClick={onTakeover}
            >
              {t("collab.takeover")}
            </Button>
          ) : control.canHandback !== false ? (
            <Button
              variant="ghost"
              size="sm"
              icon={<IconSwapOutlineRegular size={14} />}
              className={`${css.degradedAction} ${css.hudActionButton} ${css.hudHandbackButton}`}
              onClick={onHandback}
            >
              {t("collab.handback")}
            </Button>
          ) : null}
          {!isDriving && onDismiss !== undefined && (
            <button
              type="button"
              className={css.hudDismissButton}
              aria-label={t("collab.dismiss")}
              title={t("collab.dismiss")}
              onClick={onDismiss}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
