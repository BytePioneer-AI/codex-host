/** Lightweight 28px header toggle button for the Floating Summary Island. */
import { memo, type ReactNode } from "react";
import clsx from "clsx";
import { Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import css from "./SummaryIslandToggleButton.module.css";

/** Codex-style two-item outline list glyph for toggling the floating summary island. */
export function SummaryIslandToggleIcon({ size = 15 }: { readonly size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="4.25" cy="5.25" r="1.45" stroke="currentColor" strokeWidth="1.35" />
      <path d="M7.5 5.25h5.25" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      <circle cx="4.25" cy="10.75" r="1.45" stroke="currentColor" strokeWidth="1.35" />
      <path d="M7.5 10.75h5.25" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  );
}

export interface SummaryIslandToggleButtonProps {
  readonly open: boolean;
  readonly label: string;
  readonly onToggle: () => void;
  readonly className?: string | undefined;
  readonly surface?: "group" | "session" | undefined;
}

export const SummaryIslandToggleButton = memo(function SummaryIslandToggleButton({
  open,
  label,
  onToggle,
  className,
  surface = "session",
}: SummaryIslandToggleButtonProps): ReactNode {
  return (
    <Tooltip label={label} side="bottom" align="end" portal={surface === "group"}>
      <button
        type="button"
        className={clsx(css.toggleBtn, open && css.toggleBtnActive, className)}
        aria-label={label}
        aria-pressed={open}
        data-summary-island-toggle={surface}
        data-summary-island-open={open ? "true" : "false"}
        onClick={(event) => {
          event.stopPropagation();
          onToggle();
        }}
      >
        <SummaryIslandToggleIcon size={15} />
      </button>
    </Tooltip>
  );
});
