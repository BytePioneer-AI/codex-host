/** Static 14px monochrome outline icon for the fallback running Chat status. */
import {
  IconCompactOutlineRegular,
  IconThinkOutlineRegular,
} from "@deepseek-ai/dsh-client-ui-primitives";
import css from "./ChatView.module.css";

export interface RunningIndicatorProps {
  readonly variant?: "working" | "compacting" | undefined;
}

/** Render a calm monochrome semantic icon; the status text supplies its accessible label. */
export function RunningIndicator({ variant = "working" }: RunningIndicatorProps) {
  return (
    <span className={css.runningIcon} aria-hidden="true">
      {variant === "compacting" ? (
        <IconCompactOutlineRegular size={14} />
      ) : (
        <IconThinkOutlineRegular size={14} />
      )}
    </span>
  );
}
