// Shared IconActions chrome for user and assistant messages: copy
// live, optional branch wiring, and an optional date-aware clock.

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  IconBranchOutlineRegular,
  IconCheckOutlineRegular,
  IconCopyOutlineRegular,
  Tooltip,
  writeClipboard,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import { formatMessageClock } from "./message-chrome.ts";
import { HandoffSwapIcon } from "./handoff-utils.tsx";
import { useCalendarDay } from "./use-calendar-day.ts";
import css from "./MessageIconActions.module.css";

export interface MessageIconActionsProps {
  /** Plain text the copy action writes. */
  text: string;
  /** Unix epoch ms for the clock label; omitted for transient messages. */
  time?: number | undefined;
  /** Clock before icons (user) or after (assistant). */
  clock: "start" | "end";
  /** Fork the session at this message; omission hides the branch action. */
  onBranch?: (() => void) | undefined;
  /** The message is not a completed transcript tail, so branch stays visible but unavailable. */
  branchUnavailable?: boolean | undefined;
  /** Hand off conversation context from this message; omission hides the handoff action. */
  onHandoff?: (() => void) | undefined;
  /** The message is not a completed transcript tail, so handoff stays visible but unavailable. */
  handoffUnavailable?: boolean | undefined;
  /** Append this completed reply into the parent main session draft; omission hides the action. */
  onBringToMain?: (() => boolean) | undefined;
  /** Parent layout class composed onto the actions row. */
  className?: string | undefined;
  /**
   * Slot-rendered actions owned by independent plugins, placed between the
   * built-in copy and branch controls.
   */
  extraActions?: ReactNode;
  /** The owning view's locale seat, passed down as a plain prop. */
  t: ChatViewSlotProps["t"];
}

function BringToMainIcon() {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M13.5 2.75v5.5a2 2 0 0 1-2 2h-9" />
      <path d="M6 6.75l-3.5 3.5 3.5 3.5" />
    </svg>
  );
}

/**
 * Copy / branch (/ clock) IconActions row shared by user and assistant chrome.
 * @param props - Copy text, event time, clock side, branch callback, className.
 * @returns The actions row element.
 */
export function MessageIconActions({
  text,
  time,
  clock,
  onBranch,
  branchUnavailable = false,
  onHandoff,
  handoffUnavailable = false,
  onBringToMain,
  className,
  extraActions,
  t,
}: MessageIconActionsProps) {
  const day = useCalendarDay();
  const reasonId = useId();
  const handoffReasonId = useId();
  // Same success chrome as CodeBlock: a short check swap after the write,
  // gated so re-clicks during the window neither re-copy nor stack timers.
  const [copied, setCopied] = useState(false);
  const copyPending = useRef(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyEpoch = useRef(0);
  const [bringState, setBringState] = useState<"idle" | "added" | "failed">("idle");
  const bringTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      copyEpoch.current += 1;
      copyPending.current = false;
      if (copyTimer.current !== null) clearTimeout(copyTimer.current);
      if (bringTimer.current !== null) clearTimeout(bringTimer.current);
    },
    [],
  );
  const onCopy = useCallback(() => {
    if (copied || copyPending.current) return;
    const epoch = copyEpoch.current;
    copyPending.current = true;
    void writeClipboard(text).then((ok) => {
      if (epoch !== copyEpoch.current) return;
      copyPending.current = false;
      if (!ok) return;
      setCopied(true);
      copyTimer.current = window.setTimeout(() => {
        copyTimer.current = null;
        setCopied(false);
      }, 1000);
    });
  }, [copied, text]);
  const handleBringToMain = useCallback(() => {
    if (onBringToMain === undefined || bringState === "added") return;
    const ok = onBringToMain();
    setBringState(ok ? "added" : "failed");
    if (bringTimer.current !== null) clearTimeout(bringTimer.current);
    bringTimer.current = window.setTimeout(() => {
      bringTimer.current = null;
      setBringState("idle");
    }, 1000);
  }, [bringState, onBringToMain]);
  const bringLabel =
    bringState === "added"
      ? t("message.bringToMainAdded")
      : bringState === "failed"
        ? t("message.bringToMainFailed")
        : t("message.bringToMain");
  const clockEl =
    time === undefined ? null : (
      <span className={clock === "start" ? css.timeStart : css.timeEnd}>
        {formatMessageClock(time, t, day)}
      </span>
    );
  return (
    <div
      className={className === undefined ? css.actions : `${css.actions} ${className}`}
      data-clock={clock}
    >
      {clock === "start" ? clockEl : null}
      <Tooltip label={copied ? t("copied") : t("copy")} side="bottom" portal>
        <button
          type="button"
          className={css.action}
          data-copied={copied || undefined}
          aria-label={copied ? t("copied") : t("copy")}
          onClick={onCopy}
        >
          <span className={css.copyGlyphStack} aria-hidden="true">
            <span className={css.copyGlyph}>
              <IconCopyOutlineRegular />
            </span>
            <span className={css.checkGlyph}>
              <IconCheckOutlineRegular />
            </span>
          </span>
        </button>
      </Tooltip>
      {onBringToMain !== undefined && (
        <Tooltip label={bringLabel} side="bottom" portal>
          <button
            type="button"
            className={css.action}
            data-copied={bringState === "added" || undefined}
            data-action-bring-to-main=""
            aria-label={bringLabel}
            onClick={handleBringToMain}
          >
            <span className={css.copyGlyphStack} aria-hidden="true">
              <span className={css.copyGlyph}>
                <BringToMainIcon />
              </span>
              <span className={css.checkGlyph}>
                <IconCheckOutlineRegular />
              </span>
            </span>
          </button>
        </Tooltip>
      )}
      {extraActions}
      {onBranch !== undefined && (
        <Tooltip
          label={branchUnavailable ? t("message.branchUnavailable") : t("message.branch")}
          side="bottom"
          portal
        >
          {/* Native disabled buttons do not deliver the hover/focus events Tooltip needs. */}
          <button
            type="button"
            className={css.action}
            aria-label={t("message.branch")}
            aria-disabled={branchUnavailable || undefined}
            aria-describedby={branchUnavailable ? reasonId : undefined}
            data-unavailable={branchUnavailable || undefined}
            onClick={branchUnavailable ? undefined : onBranch}
          >
            <IconBranchOutlineRegular />
          </button>
        </Tooltip>
      )}
      {onBranch !== undefined && branchUnavailable && (
        <span id={reasonId} className={css.visuallyHidden}>
          {t("message.branchUnavailable")}
        </span>
      )}
      {onHandoff !== undefined && (
        <Tooltip
          label={handoffUnavailable ? t("message.handoffUnavailable") : t("message.handoff")}
          side="bottom"
          portal
        >
          <button
            type="button"
            className={css.action}
            aria-label={t("message.handoff")}
            aria-disabled={handoffUnavailable || undefined}
            aria-describedby={handoffUnavailable ? handoffReasonId : undefined}
            data-unavailable={handoffUnavailable || undefined}
            data-action-handoff=""
            onClick={handoffUnavailable ? undefined : onHandoff}
          >
            <HandoffSwapIcon />
          </button>
        </Tooltip>
      )}
      {onHandoff !== undefined && handoffUnavailable && (
        <span id={handoffReasonId} className={css.visuallyHidden}>
          {t("message.handoffUnavailable")}
        </span>
      )}
      {clock === "end" ? <span className={css.endInfo}>{clockEl}</span> : null}
    </div>
  );
}
