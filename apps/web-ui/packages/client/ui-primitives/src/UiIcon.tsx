import { forwardRef } from "react";
import { HugeiconsIcon, type HugeiconsIconProps, type IconSvgElement } from "@hugeicons/react";

/** Static SVG data exported by `@hugeicons/core-free-icons`. */
export type UiIconData = IconSvgElement;

/** Props for {@link UiIcon}, inheriting all Hugeicons and SVG attributes. */
export type UiIconProps = HugeiconsIconProps;

/** Default stroke width shared across `apps/web-ui` UI icons. */
export const DEFAULT_UI_ICON_STROKE_WIDTH = 1.65;

/**
 * Thin wrapper around Hugeicons Free locking repository icon defaults
 * (`size = 16`, `strokeWidth = 1.65`, `color = "currentColor"`, `aria-hidden = true`).
 */
export const UiIcon = forwardRef<SVGSVGElement, UiIconProps>(function UiIcon(
  {
    size = 16,
    strokeWidth = DEFAULT_UI_ICON_STROKE_WIDTH,
    color = "currentColor",
    "aria-hidden": ariaHidden = true,
    ...rest
  },
  ref,
) {
  return (
    <HugeiconsIcon
      ref={ref}
      size={size}
      strokeWidth={strokeWidth}
      color={color}
      aria-hidden={ariaHidden}
      {...rest}
    />
  );
});
