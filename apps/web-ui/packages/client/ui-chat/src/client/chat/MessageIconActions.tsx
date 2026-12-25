// Shared IconActions chrome for user and assistant messages: copy
// live, optional branch wiring, and an optional date-aware clock.

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { CornerDownLeftIcon } from "@hugeicons/core-free-icons";
import {
  IconBranchOutlineMedium,
  IconCheckOutlineMedium,
  IconCopyOutlineMedium,
  StateDot,
  Tooltip,
  writeClipboard,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import { formatMessageClock } from "./message-chrome.ts";
import { HandoffSwapIcon } from "./handoff-utils.tsx";
import { useCalendarDay } from "./use-calendar-day.ts";
import css from "./MessageIconActions.module.css";

export interface MessageIconActionsProps {
  /** Plain text the copy action writes; omission hides the copy button. */
  text?: string | undefined;
  /** Unix epoch ms for the clock label; omitted for transient messages. */
  time?: number | undefined;
  /** Clock before icons (user) or after (assistant). */
  clock: "start" | "end";
  /** Fork the session at this message; omission hides the branch action. */
  onBranch?: (() => void) | undefined;
  /** Fork is actively running for this message; replaces the branch glyph with an inline spinner. */
  branchPending?: boolean | undefined;
  /** Another message in the same session is currently forking; disables concurrent branch clicks. */
  branchDisabled?: boolean | undefined;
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
  branchPending = false,
  branchDisabled = false,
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
    if (text === undefined || copied || copyPending.current) return;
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
  const branchBlocked = branchPending || branchDisabled || branchUnavailable;
  const branchTooltipLabel =
    branchPending || branchDisabled
      ? t("message.branching")
      : branchUnavailable
        ? t("message.branchUnavailable")
        : t("message.branch");
  const branchAriaLabel = branchPending ? t("message.branching") : t("message.branch");
  const showBranchUnavailableReason = !branchPending && !branchDisabled && branchUnavailable;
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
      data-actions-busy={branchPending || undefined}
    >
      {clock === "start" ? clockEl : null}
      {text !== undefined && (
        <Tooltip label={copied ? t("copied") : t("copy")} side="bottom" portal>
          <button
            type="button"
            className={css.action}
            data-copied={copied || undefined}
            aria-label={copied ? t("copied") : t("copy")}
            onClick={onCopy}
          >
            <span className={css.glyphStack} aria-hidden="true">
              <span className={css.primaryGlyph}>
                <IconCopyOutlineMedium aria-hidden="true" />
              </span>
              <span className={css.secondaryGlyph}>
                <IconCheckOutlineMedium aria-hidden="true" />
              </span>
            </span>
          </button>
        </Tooltip>
      )}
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
            <span className={css.glyphStack} aria-hidden="true">
              <span className={css.primaryGlyph}>
                <UiIcon icon={CornerDownLeftIcon} />
              </span>
              <span className={css.secondaryGlyph}>
                <IconCheckOutlineMedium aria-hidden="true" />
              </span>
            </span>
          </button>
        </Tooltip>
      )}
      {extraActions}
      {onBranch !== undefined && (
        <Tooltip label={branchTooltipLabel} side="bottom" portal>
          {/* Native disabled buttons do not deliver the hover/focus events Tooltip needs. */}
          <button
            type="button"
            className={css.action}
            data-action-branch=""
            aria-label={branchAriaLabel}
            aria-busy={branchPending || undefined}
            aria-disabled={branchBlocked || undefined}
            aria-describedby={showBranchUnavailableReason ? reasonId : undefined}
            data-pending={branchPending || undefined}
            data-unavailable={
              (!branchPending && (branchUnavailable || branchDisabled)) || undefined
            }
            onClick={branchBlocked ? undefined : onBranch}
          >
            <span className={css.glyphStack} aria-hidden="true">
              <span className={css.primaryGlyph}>
                <IconBranchOutlineMedium aria-hidden="true" />
              </span>
              <span className={css.secondaryGlyph}>
                {branchPending ? (
                  <StateDot state="ongoing" size={16} inheritColor className={css.branchSpinner} />
                ) : null}
              </span>
            </span>
          </button>
        </Tooltip>
      )}
      {onBranch !== undefined && showBranchUnavailableReason && (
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
            <span className={css.glyph}>
              <HandoffSwapIcon size={16} />
            </span>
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
