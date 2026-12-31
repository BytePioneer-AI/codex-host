/**
 * In-place message rewind action button and cursor-adjacent confirmation popover.
 * Supports rewinding both idle turns and actively streaming turns, returning the
 * withdrawn prompt back into the main composer.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { UndoLeftIcon } from "@solar-icons/react/linear";
import { Button, Tooltip, usePortalContainer, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  ChatViewInjected,
  ChatViewSlotProps,
  MessageRewindController,
  MessageRewindTarget,
} from "../contract/slots.ts";
import css from "./MessageRewindControl.module.css";

const VIEWPORT_EDGE_PX = 10;
const ANCHOR_GAP_PX = 6;

export interface UseMessageRewindOptions {
  readonly sessionId: string;
  readonly t: ChatViewSlotProps["t"];
  readonly rewindMessage: ChatViewInjected["rewindMessage"];
  readonly restoreRewoundPrompt: ChatViewInjected["restoreRewoundPrompt"];
  readonly targets: readonly MessageRewindTarget[] | undefined;
  readonly unavailable: boolean;
  readonly hasQueuedMessages: boolean;
  readonly hasActiveEdit: boolean;
  readonly onPendingSeqChange?: ((seq: number | null) => void) | undefined;
}

/** Own rewind confirmation state above transcript nodes so Host history refreshes stay coherent. */
export function useMessageRewind({
  sessionId,
  t,
  rewindMessage,
  restoreRewoundPrompt,
  targets,
  unavailable,
  hasQueuedMessages,
  hasActiveEdit,
  onPendingSeqChange,
}: UseMessageRewindOptions): MessageRewindController {
  const [confirmation, setConfirmation] = useState<{
    sessionId: string;
    target: MessageRewindTarget;
  } | null>(null);
  const opened = confirmation?.sessionId === sessionId ? confirmation.target : null;
  const [pendingSeq, setPendingSeq] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const epochRef = useRef(0);

  const updatePendingSeq = useCallback(
    (next: number | null) => {
      setPendingSeq(next);
      onPendingSeqChange?.(next);
    },
    [onPendingSeqChange],
  );

  // Reset popover and invalidate in-flight replies when switching sessions.
  const resetKey = `${sessionId}:${Boolean(rewindMessage)}`;
  const prevResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    epochRef.current += 1;
    pendingRef.current = false;
    setConfirmation(null);
    updatePendingSeq(null);
    setError(null);
    setSessionError(null);
  }, [resetKey, updatePendingSeq]);

  const pending = opened?.seq === pendingSeq ? opened : null;
  const targetMap = useMemo<ReadonlyMap<number, MessageRewindTarget>>(() => {
    if (!rewindMessage || unavailable || !targets?.length) return new Map();
    // Older servers cannot verify the range the browser confirmed.
    const map = new Map(
      targets.filter((target) => target.rangeId).map((target) => [target.seq, target]),
    );
    // Stopping the reply changes the live range before the rewind request settles.
    if (pending && map.has(pending.seq)) map.set(pending.seq, pending);
    return map;
  }, [rewindMessage, unavailable, targets, pending]);

  // Never retarget a visible confirmation, even if the message still has the same seq.
  const openSeq =
    opened && targetMap.get(opened.seq)?.rangeId === opened.rangeId ? opened.seq : null;
  useEffect(() => {
    if (opened && openSeq === null && pendingSeq === null) {
      setConfirmation(null);
      setError(null);
      setSessionError((current) => current ?? t("message.rewind.rangeChanged"));
    }
  }, [opened, openSeq, pendingSeq, t]);

  const blockedReason: MessageRewindController["blockedReason"] = hasQueuedMessages
    ? "queue"
    : hasActiveEdit
      ? "editing"
      : null;

  return useMemo<MessageRewindController>(
    () => ({
      targets: targetMap,
      openSeq,
      pendingSeq,
      blockedReason,
      error,
      sessionError,
      open(seq) {
        const target = targetMap.get(seq);
        if (pendingRef.current || blockedReason !== null || !target) return;
        setError(null);
        setSessionError(null);
        setConfirmation(openSeq === seq ? null : { sessionId, target });
      },
      close() {
        if (pendingRef.current) return;
        setConfirmation(null);
        setError(null);
      },
      dismissError() {
        setSessionError(null);
      },
      confirm(seq, fallbackText) {
        if (
          !rewindMessage ||
          pendingRef.current ||
          blockedReason !== null ||
          !opened ||
          openSeq !== seq
        )
          return;
        const epoch = epochRef.current;
        pendingRef.current = true;
        updatePendingSeq(seq);
        setError(null);
        setSessionError(null);
        void rewindMessage(seq, opened.rangeId)
          .then(
            (receipt) => {
              if (epoch !== epochRef.current) return;
              if (receipt.status === "rewound") {
                setConfirmation(null);
                setError(null);
                setSessionError(null);
                const text = receipt.text ?? fallbackText;
                restoreRewoundPrompt?.({
                  text,
                  ...(receipt.rpcId === undefined ? {} : { rpcId: receipt.rpcId }),
                });
              } else if (receipt.reason === "rangeChanged") {
                setConfirmation(null);
                setSessionError(t("message.rewind.rangeChanged"));
              } else {
                const failureMessage = receipt.message ?? "";
                setError(failureMessage);
                setSessionError(failureMessage);
              }
            },
            (err: unknown) => {
              if (epoch !== epochRef.current) return;
              const failureMessage = err instanceof Error ? err.message : String(err);
              setError(failureMessage);
              setSessionError(failureMessage);
            },
          )
          .finally(() => {
            if (epoch !== epochRef.current) return;
            pendingRef.current = false;
            updatePendingSeq(null);
          });
      },
    }),
    [
      targetMap,
      sessionId,
      opened,
      openSeq,
      t,
      pendingSeq,
      blockedReason,
      error,
      sessionError,
      rewindMessage,
      restoreRewoundPrompt,
      updatePendingSeq,
    ],
  );
}

interface PopoverCoords {
  readonly top: number;
  readonly left: number;
}

export function computeAnchoredPosition(
  triggerRect: DOMRect,
  popoverRect: { width: number; height: number },
  viewport: { width: number; height: number },
): PopoverCoords {
  const width = popoverRect.width || 236;
  const height = popoverRect.height || 68;
  // Right-align to the trigger button so the popover sits cleanly beneath the
  // action bar without extending past the right edge of the chat column.
  const rawLeft = triggerRect.right - width;
  const maxLeft = Math.max(VIEWPORT_EDGE_PX, viewport.width - width - VIEWPORT_EDGE_PX);
  const left = Math.min(Math.max(VIEWPORT_EDGE_PX, rawLeft), maxLeft);

  const belowTop = triggerRect.bottom + ANCHOR_GAP_PX;
  const aboveTop = triggerRect.top - ANCHOR_GAP_PX - height;
  const maxTop = Math.max(VIEWPORT_EDGE_PX, viewport.height - height - VIEWPORT_EDGE_PX);
  const fitsBelow = belowTop + height <= viewport.height - VIEWPORT_EDGE_PX;
  const fitsAbove = aboveTop >= VIEWPORT_EDGE_PX;
  // Prefer opening below the trigger to avoid covering the user message bubble above.
  let top: number;
  if (fitsBelow) {
    top = belowTop;
  } else if (fitsAbove) {
    top = aboveTop;
  } else {
    top = Math.min(Math.max(VIEWPORT_EDGE_PX, belowTop), maxTop);
  }
  return { top, left };
}

/**
 * Rewind icon button plus a cursor-adjacent confirmation popover rendered into the portal container.
 */
export function MessageRewindControl({
  seq,
  fallbackText,
  rewind,
  t,
}: {
  readonly seq: number;
  readonly fallbackText: string;
  readonly rewind: MessageRewindController;
  readonly t: ChatViewSlotProps["t"];
}) {
  const target = rewind.targets.get(seq);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const portalContainer = usePortalContainer();
  const promptId = useId();
  const [coords, setCoords] = useState<PopoverCoords | null>(null);

  const isOpen = rewind.openSeq === seq;
  const isPending = rewind.pendingSeq === seq;
  const anotherPending = rewind.pendingSeq !== null && rewind.pendingSeq !== seq;
  const disabled = rewind.blockedReason !== null || anotherPending;

  const reposition = useCallback(() => {
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover) return;
    const triggerRect = trigger.getBoundingClientRect();
    const popRect = popover.getBoundingClientRect();
    setCoords(
      computeAnchoredPosition(
        triggerRect,
        {
          // Prefer offsetWidth/offsetHeight so entry scale transforms do not skew alignment.
          width: popover.offsetWidth || popRect.width,
          height: popover.offsetHeight || popRect.height,
        },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    );
  }, []);

  const contentMeasureKey = `${rewind.error ?? ""}:${target?.turnsToDrop ?? 0}:${target?.active ? 1 : 0}`;
  useLayoutEffect(() => {
    if (!isOpen) {
      setCoords(null);
      return;
    }
    if (contentMeasureKey.length >= 0) reposition();
  }, [isOpen, contentMeasureKey, reposition]);

  const isPositioned = coords !== null;
  useEffect(() => {
    if (!isOpen || !isPositioned) return;
    confirmRef.current?.focus({ preventScroll: true });
  }, [isOpen, isPositioned]);

  useEffect(() => {
    if (!isOpen) return;
    const onResize = () => {
      reposition();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isPending) return;
      event.preventDefault();
      event.stopPropagation();
      rewind.close();
      triggerRef.current?.focus({ preventScroll: true });
    };
    const onPointerDown = (event: PointerEvent) => {
      if (isPending) return;
      const node = event.target instanceof Node ? event.target : null;
      if (node && (popoverRef.current?.contains(node) || triggerRef.current?.contains(node))) {
        return;
      }
      rewind.close();
    };
    const onScroll = (event: Event) => {
      const node = event.target instanceof Node ? event.target : null;
      if (node && popoverRef.current?.contains(node)) return;
      const trigger = triggerRef.current;
      if (!trigger || !trigger.isConnected) {
        if (!isPending) rewind.close();
        return;
      }
      const rect = trigger.getBoundingClientRect();
      const visible =
        (rect.width > 0 || rect.height > 0) &&
        rect.bottom > 0 &&
        rect.top < window.innerHeight &&
        rect.right > 0 &&
        rect.left < window.innerWidth;
      if (!visible) {
        if (!isPending) rewind.close();
        return;
      }
      // Keep the confirmation popover anchored to its button while the chat auto-follows streaming output.
      reposition();
    };
    window.addEventListener("resize", onResize);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", onResize);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [isOpen, isPending, rewind, reposition]);

  if (!target) return null;

  const tooltipLabel =
    rewind.blockedReason === "queue" ? t("message.rewind.queueBlocked") : t("message.rewind");

  const prompt = target.active
    ? target.turnsToDrop <= 1
      ? t("message.rewind.promptRunningSingle")
      : t("message.rewind.promptRunningMulti", { count: target.turnsToDrop })
    : target.turnsToDrop <= 1
      ? t("message.rewind.promptSingle")
      : t("message.rewind.promptMulti", { count: target.turnsToDrop });
  const confirmLabel = isPending
    ? t("message.rewind.rewinding")
    : target.active
      ? t("message.rewind.confirmRunning")
      : t("message.rewind.confirm");
  const errorText = rewind.error === null ? null : rewind.error || t("message.rewind.failed");

  const popover = isOpen
    ? createPortal(
        <div
          ref={popoverRef}
          className={css.popover}
          role="dialog"
          aria-modal="false"
          aria-labelledby={promptId}
          data-message-rewind-popover=""
          style={
            coords
              ? { top: `${coords.top}px`, left: `${coords.left}px` }
              : { top: "-9999px", left: "-9999px", visibility: "hidden" }
          }
        >
          <p id={promptId} className={css.prompt}>
            {prompt}
          </p>
          {errorText !== null && (
            <div role="alert" className={css.error}>
              {errorText}
            </div>
          )}
          <div className={css.footer}>
            <Button
              variant="outline"
              size="sm"
              className={css.actionButton}
              disabled={isPending}
              onClick={() => {
                rewind.close();
                triggerRef.current?.focus({ preventScroll: true });
              }}
            >
              {t("message.rewind.cancel")}
            </Button>
            <Button
              ref={confirmRef}
              variant="primary"
              size="sm"
              className={css.actionButton}
              disabled={isPending || disabled}
              data-message-rewind-confirm=""
              onClick={() => rewind.confirm(seq, fallbackText)}
            >
              {confirmLabel}
            </Button>
          </div>
        </div>,
        portalContainer,
      )
    : null;

  return (
    <>
      <Tooltip label={tooltipLabel} side="bottom" portal disabled={isOpen}>
        <button
          ref={triggerRef}
          type="button"
          className={css.action}
          aria-label={t("message.rewind")}
          aria-expanded={isOpen}
          aria-haspopup="dialog"
          aria-disabled={disabled || undefined}
          data-action-rewind=""
          data-open={isOpen || undefined}
          onClick={disabled ? undefined : () => rewind.open(seq)}
        >
          <UiIcon icon={UndoLeftIcon} />
        </button>
      </Tooltip>
      {popover}
    </>
  );
}

/** Session-level error banner kept visible even if Host history reconciliation unmounts the originating message row. */
export function MessageRewindErrorBanner({
  rewind,
  t,
}: {
  readonly rewind: MessageRewindController;
  readonly t: ChatViewSlotProps["t"];
}) {
  if (rewind.sessionError === null || rewind.openSeq !== null) return null;
  const text = rewind.sessionError || t("message.rewind.failed");
  return (
    <div role="alert" className={css.sessionErrorBanner} data-message-rewind-error-banner="">
      <span className={css.sessionErrorText}>{text}</span>
      <Button variant="outline" size="sm" onClick={rewind.dismissError}>
        {t("message.rewind.dismiss")}
      </Button>
    </div>
  );
}
