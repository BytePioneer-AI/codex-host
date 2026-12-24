/** Shimmer placeholder block styled with `--dsw-*` tokens. */
import type { CSSProperties, ReactNode } from "react";
import clsx from "clsx";
import css from "./Skeleton.module.css";
import { observeOffscreenAnimation } from "./offscreen-animation.ts";

export interface SkeletonProps {
  /** Block width (number in px or CSS length). */
  width?: number | string | undefined;
  /** Block height (number in px or CSS length). */
  height?: number | string | undefined;
  /** Corner radius (number in px or CSS length / `--dsw-radius-*` token). */
  radius?: number | string | undefined;
  className?: string | undefined;
}

function toCssLength(value: number | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "number" ? `${value}px` : value;
}

export function Skeleton({ width, height, radius, className }: SkeletonProps): ReactNode {
  const style: CSSProperties = {
    ...(width !== undefined ? { width: toCssLength(width) } : {}),
    ...(height !== undefined ? { height: toCssLength(height) } : {}),
    ...(radius !== undefined ? { borderRadius: toCssLength(radius) } : {}),
  };

  return (
    <span
      ref={observeOffscreenAnimation}
      aria-hidden="true"
      className={clsx(css.root, className)}
      style={style}
    />
  );
}
