/** Running Turn clock isolated from the transcript's render cycle. */
import { memo, useEffect, useState } from "react";
import type { NativeThreadProgress } from "@codexhost/shared-contracts";
import { TextShimmer } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import { formatRunDuration, LIVE_RUN_CLOCK_INTERVAL_MS } from "./message-chrome.ts";
import { RunningIndicator } from "./RunningIndicator.tsx";
import { runningProgressView } from "./running-progress.ts";
import a11yCss from "./accessibility.module.css";
import css from "./ChatView.module.css";

interface RunningStatusProps {
  readonly startTime: number | undefined;
  readonly compacting?: boolean;
  readonly stale?: boolean;
  /** Last confirmed native Codex progress; absent for other Harnesses. */
  readonly progress?: NativeThreadProgress | null | undefined;
  readonly showDivider?: boolean | undefined;
  readonly t: ChatViewSlotProps["t"];
}

/**
 * Show live elapsed time after the current Turn's content without announcing ticks.
 * @param props - Current Turn start time, optional native progress, and localized copy.
 * @returns the blue running indicator; mount only while the Session is running.
 */
export const RunningStatus = memo(function RunningStatus({
  startTime,
  compacting,
  stale,
  progress,
  showDivider,
  t,
}: RunningStatusProps) {
  const [now, setNow] = useState(Date.now);
  // While the connection is unconfirmed, the age of the last confirmed progress must
  // still follow the real clock instead of freezing.
  const ticking = progress != null || (!stale && startTime !== undefined && !compacting);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      setNow(Date.now());
    }, LIVE_RUN_CLOCK_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [ticking, startTime, compacting]);
  const label = stale
    ? t("chat.statusUnconfirmed")
    : compacting
      ? t("message.compaction.running")
      : startTime === undefined
        ? t("chat.deepDiving")
        : t("chat.deepDivingFor", {
            duration: formatRunDuration(Math.max(1000, now - startTime), t)
              .map((part) => part.text)
              .join(""),
          });
  // `text` is stable between progress events; only `elapsed` changes every second.
  const progressView = progress == null ? undefined : runningProgressView(progress, now, t, stale);
  const statusLabel = stale
    ? t("chat.statusUnconfirmed")
    : compacting
      ? t("message.compaction.running")
      : t("chat.deepDiving");
  return (
    <div
      className={css.running}
      data-chat-running
      data-running-divider={showDivider === true ? "" : undefined}
    >
      <span className={a11yCss.visuallyHidden} role="status" aria-live="polite" aria-atomic="true">
        {progressView === undefined ? statusLabel : `${statusLabel} · ${progressView.text}`}
      </span>
      <span className={css.runningDivider} aria-hidden="true" />
      <span className={css.runningContent}>
        {stale ? null : <RunningIndicator />}
        <TextShimmer active={!stale} className={css.runningText}>
          {label}
        </TextShimmer>
      </span>
      {progressView !== undefined && (
        <span className={css.runningProgress} data-chat-progress={progressView.kind}>
          {progressView.text}
          {progressView.elapsed !== undefined && ` · ${progressView.elapsed}`}
        </span>
      )}
    </div>
  );
});
