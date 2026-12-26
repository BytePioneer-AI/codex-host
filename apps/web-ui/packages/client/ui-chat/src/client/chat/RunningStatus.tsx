/** Fallback Session-level running status shown only when no active timeline carrier holds focus. */
import { memo } from "react";
import type { NativeThreadProgress } from "@codexhost/shared-contracts";
import { TextShimmer } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import { LiveRunElapsed } from "./LiveRunElapsed.tsx";
import { RunningIndicator } from "./RunningIndicator.tsx";
import { RunningProgressNote } from "./RunningProgressNote.tsx";
import { runningProgressView } from "./running-progress.ts";
import a11yCss from "./accessibility.module.css";
import css from "./ChatView.module.css";

interface RunningStatusProps {
  readonly startTime: number | undefined;
  readonly compacting?: boolean | undefined;
  readonly stale?: boolean | undefined;
  /** Last confirmed native Codex progress; absent for other Harnesses. */
  readonly progress?: NativeThreadProgress | null | undefined;
  readonly t: ChatViewSlotProps["t"];
}

/**
 * Fallback running row for TTFT / inter-step gaps, automatic compaction, and
 * unconfirmed connection states. Renders a calm monochrome icon, a single
 * shimmer label, and (for working runs >= 5s) a static trailing elapsed timer
 * outside TextShimmer.
 */
export const RunningStatus = memo(function RunningStatus({
  startTime,
  compacting = false,
  stale = false,
  progress,
  t,
}: RunningStatusProps) {
  const mode = stale ? "stale" : compacting ? "compacting" : "working";
  const statusLabel =
    mode === "stale"
      ? t("chat.statusUnconfirmed")
      : mode === "compacting"
        ? t("message.compaction.running")
        : t("chat.deepDiving");
  const announcedProgress =
    progress == null ? undefined : runningProgressView(progress, Date.now(), t, stale);

  return (
    <div className={css.running} data-chat-running="" data-running-mode={mode}>
      <span className={a11yCss.visuallyHidden} role="status" aria-live="polite" aria-atomic="true">
        {announcedProgress === undefined
          ? statusLabel
          : `${statusLabel} · ${announcedProgress.text}`}
      </span>
      <span className={css.runningContent}>
        {mode === "stale" ? null : <RunningIndicator variant={mode} />}
        {mode === "stale" ? (
          <span className={css.runningText}>{statusLabel}</span>
        ) : (
          <TextShimmer active className={css.runningText}>
            {statusLabel}
          </TextShimmer>
        )}
        {mode === "working" ? <LiveRunElapsed startTime={startTime} t={t} /> : null}
      </span>
      {progress != null && <RunningProgressNote progress={progress} stale={stale} t={t} />}
    </div>
  );
});
