/** Static muted native-Codex heartbeat / scheduled-sleep note, never swept by shimmer. */
import { memo, useEffect, useState } from "react";
import type { NativeThreadProgress } from "@codexhost/shared-contracts";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import { LIVE_RUN_CLOCK_INTERVAL_MS } from "./message-chrome.ts";
import { runningProgressView } from "./running-progress.ts";
import css from "./ChatView.module.css";

export interface RunningProgressNoteProps {
  readonly progress: NativeThreadProgress | null | undefined;
  readonly stale?: boolean | undefined;
  readonly t: ChatViewSlotProps["t"];
}

/**
 * Render the quiet secondary heartbeat line for native Codex threads (>60s quiet,
 * awaiting input, scheduled sleep wake time, or unconfirmed history).
 */
export const RunningProgressNote = memo(function RunningProgressNote({
  progress,
  stale = false,
  t,
}: RunningProgressNoteProps) {
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (progress == null) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      setNow(Date.now());
    }, LIVE_RUN_CLOCK_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [progress]);

  const view = progress == null ? undefined : runningProgressView(progress, now, t, stale);
  if (view === undefined) return null;

  return (
    <span className={css.runningProgress} data-chat-progress={view.kind}>
      {view.text}
      {view.elapsed !== undefined && ` · ${view.elapsed}`}
    </span>
  );
});
