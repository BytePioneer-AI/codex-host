/**
 * Adapted from affectUI Empty Calendar (`affectui-empty-calendar`, MIT License).
 * Source: https://github.com/flohoeller/affectui/blob/24b2e1cf8104923642e807107576aba7c5ae4ce9/illustrations/empty-calendar.tsx
 * Copyright (c) 2026 Florian Höller (adfects).
 *
 * Three fanned miniature schedule cards with an amber badge, softly shimmering
 * placeholder lines, a breathing pastel halo, and tactile hover fan-out.
 */
import { useId, type ReactNode } from "react";
import clsx from "clsx";
import css from "./EmptyCalendarIllustration.module.css";

export interface EmptyCalendarIllustrationProps {
  readonly title?: string | undefined;
  readonly badge?: string | undefined;
  readonly actionLabel?: string | undefined;
  readonly label?: string | undefined;
  readonly className?: string | undefined;
}

interface CalendarCardProps {
  readonly shadow: string;
  readonly title: string;
  readonly badge: string;
  readonly actionLabel: string;
}

function CalendarCard({ shadow, title, badge, actionLabel }: CalendarCardProps): ReactNode {
  return (
    <>
      <rect
        className={css.card}
        x="40"
        y="20"
        width="240"
        height="140"
        rx="10"
        strokeWidth="0.6"
        filter={shadow}
      />
      <text className={css.title} x="56" y="48" fontSize="12.5" fontWeight="500">
        {title}
      </text>
      <g className={css.badgeGroup} transform="translate(216 34)">
        <rect className={css.badgeBg} width="48" height="18" rx="5" />
        <rect className={css.badgeBgPhone} width="68" height="22" rx="6" />
        <text
          className={css.badgeText}
          x="24"
          y="12"
          textAnchor="middle"
          fontSize="9"
          fontWeight="600"
          letterSpacing="0.06em"
        >
          {badge}
        </text>
      </g>
      <rect className={css.bar} x="56" y="64" width="208" height="7" rx="2.5" />
      <rect className={css.bar} x="56" y="75" width="208" height="7" rx="2.5" />
      <rect className={css.bar} x="56" y="86" width="164" height="7" rx="2.5" />
      <g transform="translate(56 105)">
        <rect className={css.btn} width="208" height="38" rx="8" strokeWidth="0.6" />
        <g
          className={css.btnInk}
          transform="translate(66 13)"
          fill="none"
          strokeWidth="1.3"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="6" cy="6" r="5" />
          <path d="M6 3.3V6l1.8 1.2" />
        </g>
        <text className={css.btnLabel} x="84" y="23" fontSize="10" fontWeight="500">
          {actionLabel}
        </text>
      </g>
    </>
  );
}

export function EmptyCalendarIllustration({
  title = "Schedules",
  badge = "EMPTY",
  actionLabel = "No tasks yet",
  label = "Stacked schedule cards illustration",
  className,
}: EmptyCalendarIllustrationProps): ReactNode {
  const id = `dsh-ec-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  return (
    <div className={clsx(css.root, className)} role="img" aria-label={label}>
      <svg className={css.art} viewBox="0 0 320 220" aria-hidden="true">
        <defs>
          <filter id={`${id}-blur`} x="-30%" y="-100%" width="160%" height="300%">
            <feGaussianBlur stdDeviation="14" />
          </filter>
          <filter id={`${id}-shadow`} x="-20%" y="-20%" width="140%" height="140%">
            {/* ui-style-allow: affectui-empty-calendar SVG drop shadow */}
            <feDropShadow
              className={css.drop}
              dx="0"
              dy="3"
              stdDeviation="4"
              floodColor="#000000"
              floodOpacity="0.06"
            />
          </filter>
          {/* ui-style-allow: affectui-empty-calendar expressive pastel halo gradient */}
          <linearGradient id={`${id}-blob`} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#FFA0AB" stopOpacity="0.26" />
            <stop offset="33%" stopColor="#FFB89E" stopOpacity="0.26" />
            <stop offset="66%" stopColor="#C8A8E5" stopOpacity="0.26" />
            <stop offset="100%" stopColor="#A8B5FF" stopOpacity="0.26" />
          </linearGradient>
          {/* ui-style-allow: affectui-empty-calendar expressive iridescent edge gradient */}
          <linearGradient id={`${id}-stroke`} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop className={css.edge} offset="0%" />
            <stop offset="18%" stopColor="#FFB5BC" />
            <stop offset="40%" stopColor="#FFC5AB" />
            <stop offset="60%" stopColor="#D5BBEF" />
            <stop offset="82%" stopColor="#B5C0FF" />
            <stop className={css.edge} offset="100%" />
          </linearGradient>
        </defs>

        <g className={css.scene} transform="translate(30 34) scale(0.814)">
          <g className={clsx(css.back, css.backLeft)}>
            <CalendarCard
              shadow={`url(#${id}-shadow)`}
              title={title}
              badge={badge}
              actionLabel={actionLabel}
            />
          </g>
          <g className={clsx(css.back, css.backRight)}>
            <CalendarCard
              shadow={`url(#${id}-shadow)`}
              title={title}
              badge={badge}
              actionLabel={actionLabel}
            />
          </g>

          <g className={css.front}>
            <ellipse
              className={css.blob}
              cx="160"
              cy="152"
              rx="125"
              ry="34"
              fill={`url(#${id}-blob)`}
              filter={`url(#${id}-blur)`}
            />
            <CalendarCard
              shadow={`url(#${id}-shadow)`}
              title={title}
              badge={badge}
              actionLabel={actionLabel}
            />
            <path
              d="M40 150 A 10 10 0 0 0 50 160 L270 160 A 10 10 0 0 0 280 150"
              fill="none"
              stroke={`url(#${id}-stroke)`}
              strokeWidth="0.6"
            />
          </g>
        </g>
      </svg>
    </div>
  );
}
