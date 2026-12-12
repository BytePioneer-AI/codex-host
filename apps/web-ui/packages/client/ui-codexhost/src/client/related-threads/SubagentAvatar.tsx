import { memo, type ReactNode } from "react";
import clsx from "clsx";
import css from "./SubagentAvatar.module.css";

export const SUBAGENT_AVATAR_COUNT = 12;

export type SubagentAvatarSize = 14 | 16 | 24;

export interface SubagentAvatarProps {
  readonly seed: string;
  readonly size?: SubagentAvatarSize;
  readonly className?: string;
}

/**
 * Deterministic variant index matching Codex Desktop's hash formula:
 * `h = (31 * h + charCode) % 0x7fffffff`, mapped into `[0, count)`.
 */
export function subagentAvatarIndex(seed: string, count = SUBAGENT_AVATAR_COUNT): number {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) {
    h = (31 * h + seed.charCodeAt(i)) % 0x7fffffff;
  }
  return Math.abs(h) % count;
}

const PALETTE_CLASSES = [
  css.p0,
  css.p1,
  css.p2,
  css.p3,
  css.p4,
  css.p5,
  css.p6,
  css.p7,
  css.p8,
  css.p9,
  css.p10,
  css.p11,
] as const;

function renderGlyph(variant: number): ReactNode {
  switch (variant) {
    // 0: 4-diamond mosaic (purple glass diamond grid)
    case 0:
      return (
        <>
          <rect
            x="9.3"
            y="2.8"
            width="5.4"
            height="5.4"
            rx="1.2"
            transform="rotate(45 12 5.5)"
            fill="var(--sa-2)"
          />
          <rect
            x="3.5"
            y="8.6"
            width="5.4"
            height="5.4"
            rx="1.2"
            transform="rotate(45 6.2 11.3)"
            fill="var(--sa-1)"
          />
          <rect
            x="15.1"
            y="8.6"
            width="5.4"
            height="5.4"
            rx="1.2"
            transform="rotate(45 17.8 11.3)"
            fill="var(--sa-1)"
            fillOpacity="0.88"
          />
          <rect
            x="9.3"
            y="14.4"
            width="5.4"
            height="5.4"
            rx="1.2"
            transform="rotate(45 12 17.1)"
            fill="var(--sa-3)"
            fillOpacity="0.9"
          />
        </>
      );
    // 1: 6-petal blossom (soft rose/pink flower)
    case 1:
      return (
        <>
          <ellipse cx="12" cy="6.2" rx="2.7" ry="4.1" fill="var(--sa-2)" />
          <ellipse cx="12" cy="17.8" rx="2.7" ry="4.1" fill="var(--sa-1)" />
          <ellipse
            cx="12"
            cy="6.2"
            rx="2.7"
            ry="4.1"
            transform="rotate(60 12 12)"
            fill="var(--sa-1)"
            fillOpacity="0.88"
          />
          <ellipse
            cx="12"
            cy="6.2"
            rx="2.7"
            ry="4.1"
            transform="rotate(120 12 12)"
            fill="var(--sa-3)"
            fillOpacity="0.82"
          />
          <ellipse
            cx="12"
            cy="6.2"
            rx="2.7"
            ry="4.1"
            transform="rotate(240 12 12)"
            fill="var(--sa-1)"
            fillOpacity="0.85"
          />
          <ellipse
            cx="12"
            cy="6.2"
            rx="2.7"
            ry="4.1"
            transform="rotate(300 12 12)"
            fill="var(--sa-2)"
            fillOpacity="0.92"
          />
          <circle cx="12" cy="12" r="2.3" fill="var(--sa-3)" fillOpacity="0.5" />
        </>
      );
    // 2: Rounded hash lattice (`#`)
    case 2:
      return (
        <>
          <rect
            x="7.4"
            y="3.2"
            width="2.8"
            height="17.6"
            rx="1.4"
            fill="var(--sa-1)"
            fillOpacity="0.82"
          />
          <rect
            x="13.8"
            y="3.2"
            width="2.8"
            height="17.6"
            rx="1.4"
            fill="var(--sa-2)"
            fillOpacity="0.95"
          />
          <rect
            x="3.2"
            y="7.4"
            width="17.6"
            height="2.8"
            rx="1.4"
            fill="var(--sa-2)"
            fillOpacity="0.85"
          />
          <rect
            x="3.2"
            y="13.8"
            width="17.6"
            height="2.8"
            rx="1.4"
            fill="var(--sa-3)"
            fillOpacity="0.85"
          />
        </>
      );
    // 3: Sphere with curved orbital seams (globe / tennis)
    case 3:
      return (
        <>
          <circle cx="12" cy="12" r="9.2" fill="var(--sa-1)" />
          <circle cx="9.6" cy="9.2" r="5.6" fill="var(--sa-2)" fillOpacity="0.5" />
          <path
            d="M4.6 7.8C7.4 9.5 7.4 14.5 4.6 16.2M19.4 7.8C16.6 9.5 16.6 14.5 19.4 16.2"
            stroke="var(--sa-2)"
            strokeWidth="1.65"
            strokeLinecap="round"
            fill="none"
            strokeOpacity="0.95"
          />
          <path d="M12 2.9V21.1" stroke="var(--sa-3)" strokeWidth="1.3" strokeOpacity="0.45" />
        </>
      );
    // 4: 8-ray starburst (warm gold rays)
    case 4:
      return (
        <>
          <rect x="10.7" y="2.4" width="2.6" height="19.2" rx="1.3" fill="var(--sa-1)" />
          <rect
            x="10.7"
            y="2.4"
            width="2.6"
            height="19.2"
            rx="1.3"
            transform="rotate(45 12 12)"
            fill="var(--sa-2)"
          />
          <rect
            x="10.7"
            y="2.4"
            width="2.6"
            height="19.2"
            rx="1.3"
            transform="rotate(90 12 12)"
            fill="var(--sa-1)"
            fillOpacity="0.9"
          />
          <rect
            x="10.7"
            y="2.4"
            width="2.6"
            height="19.2"
            rx="1.3"
            transform="rotate(135 12 12)"
            fill="var(--sa-3)"
            fillOpacity="0.82"
          />
          <circle cx="12" cy="12" r="2.6" fill="var(--sa-2)" />
        </>
      );
    // 5: 4-leaf quatrefoil clover
    case 5:
      return (
        <>
          <circle cx="8.6" cy="8.6" r="4.6" fill="var(--sa-2)" fillOpacity="0.92" />
          <circle cx="15.4" cy="8.6" r="4.6" fill="var(--sa-1)" fillOpacity="0.86" />
          <circle cx="8.6" cy="15.4" r="4.6" fill="var(--sa-1)" fillOpacity="0.86" />
          <circle cx="15.4" cy="15.4" r="4.6" fill="var(--sa-3)" fillOpacity="0.86" />
          <circle cx="12" cy="12" r="2.2" fill="var(--sa-2)" fillOpacity="0.7" />
        </>
      );
    // 6: Layered hexagon prism
    case 6:
      return (
        <>
          <polygon
            points="12,2.4 20.3,7.2 20.3,16.8 12,21.6 3.7,16.8 3.7,7.2"
            fill="var(--sa-1)"
            fillOpacity="0.88"
          />
          <polygon points="12,2.4 20.3,7.2 12,12 3.7,7.2" fill="var(--sa-2)" fillOpacity="0.92" />
          <polygon
            points="12,12 20.3,7.2 20.3,16.8 12,21.6"
            fill="var(--sa-3)"
            fillOpacity="0.72"
          />
        </>
      );
    // 7: Overlapping coral circles (tri-lobe cluster)
    case 7:
      return (
        <>
          <circle cx="12" cy="8.2" r="5.1" fill="var(--sa-2)" fillOpacity="0.92" />
          <circle cx="8.4" cy="14.6" r="5.1" fill="var(--sa-1)" fillOpacity="0.86" />
          <circle cx="15.6" cy="14.6" r="5.1" fill="var(--sa-3)" fillOpacity="0.82" />
        </>
      );
    // 8: 4-point sparkle star
    case 8:
      return (
        <>
          <path
            d="M12 2.2C13 8.1 15.9 11 21.8 12C15.9 13 13 15.9 12 21.8C11 15.9 8.1 13 2.2 12C8.1 11 11 8.1 12 2.2Z"
            fill="var(--sa-1)"
          />
          <path
            d="M12 5.4C12.7 9.1 14.9 11.3 18.6 12C14.9 12.7 12.7 14.9 12 18.6C11.3 14.9 9.1 12.7 5.4 12C9.1 11.3 11.3 9.1 12 5.4Z"
            fill="var(--sa-2)"
            fillOpacity="0.75"
          />
        </>
      );
    // 9: Rotated nested rounded squares (pinwheel)
    case 9:
      return (
        <>
          <rect
            x="4.5"
            y="4.5"
            width="15"
            height="15"
            rx="3.4"
            fill="var(--sa-2)"
            fillOpacity="0.85"
          />
          <rect
            x="4.8"
            y="4.8"
            width="14.4"
            height="14.4"
            rx="3.2"
            transform="rotate(45 12 12)"
            fill="var(--sa-1)"
            fillOpacity="0.82"
          />
          <circle cx="12" cy="12" r="2.8" fill="var(--sa-3)" fillOpacity="0.7" />
        </>
      );
    // 10: Concentric orbital rings
    case 10:
      return (
        <>
          <circle cx="12" cy="12" r="9" fill="var(--sa-2)" fillOpacity="0.55" />
          <circle cx="12" cy="12" r="6.2" fill="var(--sa-1)" fillOpacity="0.85" />
          <circle cx="12" cy="12" r="3" fill="var(--sa-3)" fillOpacity="0.92" />
          <circle cx="10.4" cy="10.2" r="1.4" fill="var(--sa-2)" fillOpacity="0.8" />
        </>
      );
    // 11: Stepped 3x3 mosaic blocks
    default:
      return (
        <>
          <rect x="3.5" y="3.5" width="5" height="5" rx="1.4" fill="var(--sa-2)" />
          <rect
            x="9.5"
            y="3.5"
            width="5"
            height="5"
            rx="1.4"
            fill="var(--sa-1)"
            fillOpacity="0.85"
          />
          <rect
            x="3.5"
            y="9.5"
            width="5"
            height="5"
            rx="1.4"
            fill="var(--sa-1)"
            fillOpacity="0.85"
          />
          <rect
            x="9.5"
            y="9.5"
            width="5"
            height="5"
            rx="1.4"
            fill="var(--sa-2)"
            fillOpacity="0.9"
          />
          <rect
            x="15.5"
            y="9.5"
            width="5"
            height="5"
            rx="1.4"
            fill="var(--sa-3)"
            fillOpacity="0.85"
          />
          <rect
            x="9.5"
            y="15.5"
            width="5"
            height="5"
            rx="1.4"
            fill="var(--sa-3)"
            fillOpacity="0.85"
          />
          <rect x="15.5" y="15.5" width="5" height="5" rx="1.4" fill="var(--sa-1)" />
        </>
      );
  }
}

export const SubagentAvatar = memo(function SubagentAvatar({
  seed,
  size = 16,
  className,
}: SubagentAvatarProps): ReactNode {
  const variant = subagentAvatarIndex(seed);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      data-subagent-avatar={variant}
      className={clsx(css.avatar, PALETTE_CLASSES[variant], className)}
    >
      {renderGlyph(variant)}
    </svg>
  );
});
