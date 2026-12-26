/** Static, muted elapsed run timer that stays outside TextShimmer and appears after 5 seconds. */
import { memo, useEffect, useState } from "react";
import {
  formatRunDuration,
  LIVE_RUN_CLOCK_INTERVAL_MS,
  type RunDurationTranslate,
} from "./message-chrome.ts";
import css from "./LiveRunElapsed.module.css";

/** Minimum elapsed runtime before showing the inline duration (avoids short-task flicker). */
export const LIVE_RUN_ELAPSED_THRESHOLD_MS = 5_000;

/**
 * Format the live run elapsed string once it reaches the 5-second threshold.
 * Returns `null` while `startTime` is absent or elapsed runtime is under 5 seconds.
 */
export function formatLiveRunElapsed(
  startTime: number | undefined,
  now: number,
  t: RunDurationTranslate,
): string | null {
  if (startTime === undefined || !Number.isFinite(startTime)) return null;
  const elapsedMs = now - startTime;
  if (elapsedMs < LIVE_RUN_ELAPSED_THRESHOLD_MS) return null;
  return formatRunDuration(elapsedMs, t)
    .map((part) => part.text)
    .join("");
}

export interface LiveRunElapsedProps {
  readonly startTime: number | undefined;
  readonly t: RunDurationTranslate;
}

/**
 * Render a quiet inline elapsed duration (`· 5s` / `· 1分40秒`) outside any shimmer sweep.
 * Hidden during the first 5 seconds so fast tasks stay visually calm.
 */
export const LiveRunElapsed = memo(function LiveRunElapsed({ startTime, t }: LiveRunElapsedProps) {
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (startTime === undefined || !Number.isFinite(startTime)) return;
    const current = Date.now();
    setNow(current);
    const remaining = LIVE_RUN_ELAPSED_THRESHOLD_MS - (current - startTime);
    let intervalId: ReturnType<typeof setInterval> | undefined;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const startInterval = (): void => {
      setNow(Date.now());
      intervalId = setInterval(() => {
        setNow(Date.now());
      }, LIVE_RUN_CLOCK_INTERVAL_MS);
    };

    if (remaining > 0) {
      timeoutId = setTimeout(startInterval, remaining);
    } else {
      intervalId = setInterval(() => {
        setNow(Date.now());
      }, LIVE_RUN_CLOCK_INTERVAL_MS);
    }

    return () => {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (intervalId !== undefined) clearInterval(intervalId);
    };
  }, [startTime]);

  const duration = formatLiveRunElapsed(startTime, now, t);
  if (duration === null) return null;

  return (
    <span className={css.root} data-live-run-elapsed="" aria-hidden="true">
      <span className={css.dot}>·</span>
      <span className={css.value}>{duration}</span>
    </span>
  );
});
