import type { CSSProperties, SVGProps } from "react";
import { DEFAULT_UI_ICON_STROKE_WIDTH, UiIcon, type UiIconData } from "../UiIcon.tsx";
import type { IconProps } from "./props.ts";

/** Emphasized stroke width for Medium variants in the Hugeicons-backed product icon set. */
export const UI_ICON_MEDIUM_STROKE_WIDTH = 1.85;

/** Props accepted by Hugeicons-backed product icons (compatible with {@link IconProps} and standard SVG attrs). */
export type ProductIconProps = IconProps &
  Omit<SVGProps<SVGSVGElement>, "ref" | "color" | "size" | "className" | "strokeWidth">;

export interface CreateUiIconDefaults {
  size?: number;
  strokeWidth?: number;
  fill?: string;
  style?: CSSProperties;
}

/**
 * Create a product icon component backed by Hugeicons Free via {@link UiIcon},
 * preserving {@link IconProps} defaults and forwarding standard SVG attributes.
 */
export function createUiIcon(icon: UiIconData, defaults: CreateUiIconDefaults = {}) {
  const {
    size: defaultSize = 16,
    strokeWidth = DEFAULT_UI_ICON_STROKE_WIDTH,
    fill,
    style: defaultStyle,
  } = defaults;

  return function ProductUiIcon({ size, className, style, ...rest }: ProductIconProps) {
    const mergedStyle =
      defaultStyle === undefined
        ? style
        : style === undefined
          ? defaultStyle
          : { ...defaultStyle, ...style };
    return (
      <UiIcon
        icon={icon}
        size={size ?? defaultSize}
        strokeWidth={strokeWidth}
        {...(fill !== undefined ? { fill } : {})}
        {...(className !== undefined ? { className } : {})}
        {...(mergedStyle !== undefined ? { style: mergedStyle } : {})}
        {...rest}
      />
    );
  };
}
