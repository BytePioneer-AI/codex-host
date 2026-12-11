import { useEffect, useState } from "react";

/** Relative-time tick cadence shared by sidebar row lists so memoized rows stay stable between ticks. */
export const RELATIVE_TIME_TICK_MS = 30_000;

export function useRelativeTimeNow(intervalMs = RELATIVE_TIME_TICK_MS, enabled = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const id = window.setInterval(() => {
      setNow(Date.now());
    }, intervalMs);
    return () => {
      window.clearInterval(id);
    };
  }, [enabled, intervalMs]);
  return now;
}
