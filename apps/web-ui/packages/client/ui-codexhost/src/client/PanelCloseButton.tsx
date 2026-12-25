/** Quiet top-right icon buttons shared by standalone main panels. */
import type { ReactNode } from "react";
import clsx from "clsx";
import {
  IconCloseOutlineRegular,
  Tooltip,
  type TooltipSide,
} from "@deepseek-ai/dsh-client-ui-primitives";
import css from "./PanelCloseButton.module.css";

export interface PanelIconButtonProps {
  /** Localized accessible label and hover tooltip text. */
  readonly label: string;
  readonly onClick: () => void;
  readonly icon: ReactNode;
  readonly className?: string | undefined;
  readonly tooltipSide?: TooltipSide | undefined;
  /** Attributes by which the host page's tests and automation look up the button. */
  readonly attributes?: Readonly<Record<string, string>> | undefined;
}

/** Ghost icon button with the size, radius, and states of the panel close control. */
export function PanelIconButton({
  label,
  onClick,
  icon,
  className,
  tooltipSide = "bottom",
  attributes,
}: PanelIconButtonProps): ReactNode {
  return (
    <Tooltip label={label} side={tooltipSide} align="end" delayMs={350} portal>
      <button
        {...attributes}
        type="button"
        className={clsx(css.button, className)}
        aria-label={label}
        onClick={onClick}
      >
        {icon}
      </button>
    </Tooltip>
  );
}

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
    <PanelIconButton
      label={label}
      onClick={onClose}
      icon={<IconCloseOutlineRegular size={iconSize} />}
      className={className}
      tooltipSide={tooltipSide}
      attributes={{ "data-panel-close": "" }}
    />
  );
}
