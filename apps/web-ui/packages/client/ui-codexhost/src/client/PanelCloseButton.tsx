/** Quiet top-right close icon button shared by standalone main panels. */
import type { ReactNode } from "react";
import clsx from "clsx";
import {
  IconCloseOutlineRegular,
  Tooltip,
  type TooltipSide,
} from "@deepseek-ai/dsh-client-ui-primitives";
import css from "./PanelCloseButton.module.css";

export interface PanelCloseButtonProps {
  /** Localized accessible label and hover tooltip text. */
  readonly label: string;
  /** Called when the user activates the close button. */
  readonly onClose: () => void;
  readonly className?: string | undefined;
  readonly iconSize?: number | undefined;
  readonly tooltipSide?: TooltipSide | undefined;
}

export function PanelCloseButton({
  label,
  onClose,
  className,
  iconSize = 15,
  tooltipSide = "bottom",
}: PanelCloseButtonProps): ReactNode {
  return (
    <Tooltip label={label} side={tooltipSide} align="end" delayMs={350} portal>
      <button
        type="button"
        className={clsx(css.button, className)}
        aria-label={label}
        data-panel-close=""
        onClick={onClose}
      >
        <IconCloseOutlineRegular size={iconSize} />
      </button>
    </Tooltip>
  );
}
