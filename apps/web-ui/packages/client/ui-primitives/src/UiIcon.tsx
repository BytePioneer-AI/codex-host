import { forwardRef, type ComponentPropsWithoutRef, type RefAttributes } from "react";
import type { DynamicIconProps, Icon } from "@solar-icons/react/lib/index";

/** React 19 forwards refs through Solar's dynamic function components. */
type DynamicIcon = (props: DynamicIconProps & RefAttributes<SVGSVGElement>) => React.JSX.Element;
export type UiIconData = Icon | DynamicIcon;

/** Import from @solar-icons/react/dynamic/<name> only when switching weights. */
export type UiIconProps = ComponentPropsWithoutRef<"svg"> &
  ({ icon: UiIconData; weight?: never } | { icon: DynamicIcon }) &
  DynamicIconProps;

export const DEFAULT_UI_ICON_STROKE_WIDTH = 1.5;

export const UiIcon = forwardRef<SVGSVGElement, UiIconProps>(function UiIcon(
  {
    icon: Glyph,
    size = 16,
    strokeWidth = DEFAULT_UI_ICON_STROKE_WIDTH,
    color,
    "aria-hidden": ariaHidden = true,
    ...rest
  },
  ref,
) {
  return (
    <Glyph
      ref={ref}
      isolated
      {...(color !== undefined ? { color } : {})}
      size={size}
      strokeWidth={strokeWidth}
      aria-hidden={ariaHidden}
      {...rest}
    />
  );
});
