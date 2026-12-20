/** Running Turn clock isolated from the transcript's render cycle. */
import { memo, useEffect, useState } from "react";
import { TextShimmer } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import { formatRunDuration, LIVE_RUN_CLOCK_INTERVAL_MS } from "./message-chrome.ts";
import { RunningIndicator } from "./RunningIndicator.tsx";
import a11yCss from "./accessibility.module.css";
import css from "./ChatView.module.css";

interface RunningStatusProps {
  readonly startTime: number | undefined;
  readonly compacting?: boolean;
  readonly stale?: boolean;
  readonly showDivider?: boolean | undefined;
  readonly t: ChatViewSlotProps["t"];
}

/**
 * Show live elapsed time after the current Turn's content without announcing ticks.
 * @param props - Current Turn start time and localized copy.
 * @returns the blue running indicator; mount only while the Session is running.
 */
export const RunningStatus = memo(function RunningStatus({
  startTime,
  compacting,
  stale,
  showDivider,
  t,
}: RunningStatusProps) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (startTime === undefined || compacting || stale) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      setNow(Date.now());
    }, LIVE_RUN_CLOCK_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [startTime, compacting, stale]);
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
  return (
    <div
      className={css.running}
      data-chat-running
      data-running-divider={showDivider === true ? "" : undefined}
    >
      <span className={a11yCss.visuallyHidden} role="status" aria-live="polite" aria-atomic="true">
        {stale
          ? t("chat.statusUnconfirmed")
          : compacting
            ? t("message.compaction.running")
            : t("chat.deepDiving")}
      </span>
      <span className={css.runningDivider} aria-hidden="true" />
      <span className={css.runningContent}>
        {stale ? null : <RunningIndicator />}
        <TextShimmer active={!stale} className={css.runningText}>
          {label}
        </TextShimmer>
      </span>
    </div>
  );
});
