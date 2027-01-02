import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePortalContainer } from "./PortalContainer.tsx";
import { IconCheckCircleOutlineRegular } from "./icons/index.tsx";
import { bindToastTouchGestures } from "./toast-gesture.ts";
import css from "./Toast.module.css";

/** Full-opacity hold before the exit animation starts, when the owner names none. */
const HOLD_MS = 3000;
/** Exit animation duration. Must agree with Toast.module.css `dsh-toast-out` duration. */
const EXIT_MS = 280;
/** Minimum remaining hold after releasing a paused/held toast so the copy stays readable. */
const MIN_RESUME_HOLD_MS = 800;

/**
 * Transient top-center banner: slides in from above, holds at full opacity,
 * slides out along the same path, then reports done so the owner can unmount it.
 * Re-showing the same text restarts the cycle when the owner remounts the
 * component (key it by a per-show sequence). Rendered through a body portal so
 * an owner inside a transformed or filtered ancestor cannot trap the fixed
 * banner in that ancestor's box.
 *
 * Pausing on hover (desktop action) or press/drag (touch) suspends auto-dismiss
 * without desyncing the exit animation. On coarse pointers the banner can be
 * swiped upward with velocity handoff to dismiss immediately.
 */
export function Toast({
  text,
  icon,
  tone,
  anchor,
  holdMs = HOLD_MS,
  actions,
  onDone,
}: {
  text: string;
  icon?: ReactNode;
  tone?: "success";
  anchor?: HTMLElement | null;
  holdMs?: number;
  actions?: readonly { label: string; prefix?: string; onClick: () => void }[];
  onDone: () => void;
}) {
  const toastRef = useRef<HTMLDivElement | null>(null);
  const latestOnDone = useRef(onDone);
  useLayoutEffect(() => {
    latestOnDone.current = onDone;
  }, [onDone]);

  const [leaving, setLeaving] = useState(false);
  const [entered, setEntered] = useState(false);
  const [paused, setPaused] = useState(false);
  const remainingMsRef = useRef(holdMs);
  const holdStartedAtRef = useRef<number | null>(null);
  const dismissedRef = useRef(false);

  // Reset countdown only when holdMs itself changes.
  useEffect(() => {
    remainingMsRef.current = holdMs;
  }, [holdMs]);

  const pauseAutoDismiss = useCallback(() => {
    if (dismissedRef.current) return;
    if (holdStartedAtRef.current !== null) {
      const elapsed = Date.now() - holdStartedAtRef.current;
      remainingMsRef.current = Math.max(0, remainingMsRef.current - elapsed);
      holdStartedAtRef.current = null;
    }
    setLeaving(false);
    setPaused(true);
  }, []);

  const resumeAutoDismiss = useCallback(() => {
    if (dismissedRef.current) return;
    remainingMsRef.current = Math.max(remainingMsRef.current, MIN_RESUME_HOLD_MS);
    setPaused(false);
  }, []);

  const completeDismiss = useCallback(() => {
    if (dismissedRef.current) return;
    dismissedRef.current = true;
    latestOnDone.current();
  }, []);

  useEffect(() => {
    if (dismissedRef.current || paused) return;
    if (leaving) {
      const exitTimer = setTimeout(completeDismiss, EXIT_MS);
      return () => {
        clearTimeout(exitTimer);
      };
    }
    holdStartedAtRef.current = Date.now();
    const holdTimer = setTimeout(() => {
      holdStartedAtRef.current = null;
      remainingMsRef.current = 0;
      setLeaving(true);
    }, remainingMsRef.current);
    return () => {
      if (holdStartedAtRef.current !== null) {
        const elapsed = Date.now() - holdStartedAtRef.current;
        remainingMsRef.current = Math.max(0, remainingMsRef.current - elapsed);
        holdStartedAtRef.current = null;
      }
      clearTimeout(holdTimer);
    };
  }, [leaving, paused, holdMs, completeDismiss]);

  useEffect(() => {
    const el = toastRef.current;
    if (el === null) return;
    return bindToastTouchGestures(el, {
      onHoldStart: pauseAutoDismiss,
      onHoldEnd: resumeAutoDismiss,
      onDismiss: completeDismiss,
    });
  }, [pauseAutoDismiss, resumeAutoDismiss, completeDismiss]);

  // Anchor-centered placement re-measures on window resizes; the banner lives
  // a few seconds, so sub-window layout drift within that span stays out of
  // scope.
  const [left, setLeft] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (anchor == null) return;
    const measure = (): void => {
      const rect = anchor.getBoundingClientRect();
      setLeft(rect.left + rect.width / 2);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("resize", measure);
    };
  }, [anchor]);

  const portalContainer = usePortalContainer();
  return createPortal(
    <div
      ref={toastRef}
      className={css.toast}
      role="alert"
      data-entered={entered ? "true" : undefined}
      data-leaving={leaving ? "true" : undefined}
      onAnimationEnd={() => {
        if (!leaving && !entered) setEntered(true);
      }}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") pauseAutoDismiss();
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse") resumeAutoDismiss();
      }}
      style={left === null ? undefined : ({ left } as CSSProperties)}
    >
      {tone === "success" ? (
        <span className={`${css.icon} ${css.success}`} aria-hidden>
          <IconCheckCircleOutlineRegular />
        </span>
      ) : (
        icon !== undefined && (
          <span className={css.icon} aria-hidden>
            {icon}
          </span>
        )
      )}
      <span className={css.text}>
        {text}
        {actions?.map((action) => (
          <Fragment key={action.label}>
            {action.prefix}
            <button type="button" className={css.action} onClick={action.onClick}>
              {action.label}
            </button>
          </Fragment>
        ))}
      </span>
    </div>,
    portalContainer,
  );
}
