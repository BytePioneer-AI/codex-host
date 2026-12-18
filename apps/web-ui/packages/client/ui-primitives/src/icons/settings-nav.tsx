/**
 * Exclusive 16px linear outline icons (1.5px stroke, currentColor) for the
 * Settings navigation rail so every top-level section carries a distinct,
 * optically uniform glyph.
 */
import type { ReactNode } from "react";
import type { IconProps } from "./props.ts";

const SETTINGS_NAV_STROKE = 1.5;

function SettingsNavSvg({ size = 16, className, children }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      stroke="currentColor"
      strokeWidth={SETTINGS_NAV_STROKE}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

/** Contrast / half-filled circle glyph for Appearance & display settings. */
export const IconSettingsAppearanceOutline = (props: IconProps) => (
  <SettingsNavSvg {...props}>
    <circle cx="8" cy="8" r="5.75" />
    <path d="M8 2.25A5.75 5.75 0 0 1 8 13.75Z" fill="currentColor" stroke="none" />
  </SettingsNavSvg>
);

/** Plug-zap glyph for Agents & Harness engines settings. */
export const IconSettingsAgentsOutline = (props: IconProps) => (
  <SettingsNavSvg {...props}>
    <path d="M5.5 2V4.75" />
    <path d="M10.5 2V4.75" />
    <path d="M3.75 4.75H12.25V7.5C12.25 9.57 10.57 11.25 8.5 11.25H7.5C5.43 11.25 3.75 9.57 3.75 7.5V4.75Z" />
    <path d="M8 11.25V14" />
  </SettingsNavSvg>
);

/** Multi-agent collaboration workflow glyph. */
export const IconSettingsDelegationOutline = (props: IconProps) => (
  <SettingsNavSvg {...props}>
    <rect x="2" y="2.25" width="4.5" height="4.5" rx="1.25" />
    <rect x="9.5" y="9.25" width="4.5" height="4.5" rx="1.25" />
    <path d="M6.5 4.5H9.75C10.85 4.5 11.75 5.4 11.75 6.5V9.25" />
    <path d="M9.5 11.5H6.25C5.15 11.5 4.25 10.6 4.25 9.5V6.75" />
  </SettingsNavSvg>
);

/** User account & quota glyph. */
export const IconSettingsAccountsOutline = (props: IconProps) => (
  <SettingsNavSvg {...props}>
    <circle cx="8" cy="5.25" r="2.75" />
    <path d="M2.75 13.5C3.4 11.15 5.45 9.75 8 9.75C10.55 9.75 12.6 11.15 13.25 13.5" />
  </SettingsNavSvg>
);

/** Column chart glyph for Usage statistics. */
export const IconSettingsUsageOutline = (props: IconProps) => (
  <SettingsNavSvg {...props}>
    <path d="M2.25 13.5H13.75" />
    <path d="M4.5 13.5V9" />
    <path d="M8 13.5V4" />
    <path d="M11.5 13.5V6.75" />
  </SettingsNavSvg>
);

/** Horizontal sliders glyph for Resources / background session management. */
export const IconSettingsResourcesOutline = (props: IconProps) => (
  <SettingsNavSvg {...props}>
    <path d="M2.25 4.25H6.5" />
    <path d="M9.5 4.25H13.75" />
    <circle cx="8" cy="4.25" r="1.5" />
    <path d="M2.25 8H10" />
    <path d="M13 8H13.75" />
    <circle cx="11.5" cy="8" r="1.5" />
    <path d="M2.25 11.75H3.5" />
    <path d="M6.5 11.75H13.75" />
    <circle cx="5" cy="11.75" r="1.5" />
  </SettingsNavSvg>
);

/** Globe glyph for Remote access & multi-host connectivity. */
export const IconSettingsRemoteOutline = (props: IconProps) => (
  <SettingsNavSvg {...props}>
    <circle cx="8" cy="8" r="5.75" />
    <ellipse cx="8" cy="8" rx="2.5" ry="5.75" />
    <path d="M2.5 8H13.5" />
  </SettingsNavSvg>
);

/** Circular refresh/update arrow glyph for Updates. */
export const IconSettingsUpdatesOutline = (props: IconProps) => (
  <SettingsNavSvg {...props}>
    <path d="M13.5 8A5.5 5.5 0 1 1 11.88 4.11L13.5 5.5" />
    <path d="M13.5 2.5V5.5H10.5" />
  </SettingsNavSvg>
);

/** Info circle glyph for About. */
export const IconSettingsAboutOutline = (props: IconProps) => (
  <SettingsNavSvg {...props}>
    <circle cx="8" cy="8" r="5.75" />
    <path d="M8 7.5V11" />
    <circle cx="8" cy="5.1" r="0.65" fill="currentColor" stroke="none" />
  </SettingsNavSvg>
);

/** Heart glyph for Sponsor. */
export const IconSettingsSponsorOutline = (props: IconProps) => (
  <SettingsNavSvg {...props}>
    <path d="M8 13.5S2.75 10.1 2.75 6.35A3.1 3.1 0 0 1 8 4.2a3.1 3.1 0 0 1 5.25 2.15C13.25 10.1 8 13.5 8 13.5Z" />
  </SettingsNavSvg>
);

/** Puzzle piece glyph for dynamic extension settings pages. */
export const IconSettingsExtensionsOutline = (props: IconProps) => (
  <SettingsNavSvg {...props}>
    <path d="M6.5 2.75A1.25 1.25 0 1 1 9 2.75H11.5C12.05 2.75 12.5 3.2 12.5 3.75V6.25A1.25 1.25 0 1 1 12.5 8.75V11.25C12.5 11.8 12.05 12.25 11.5 12.25H9A1.25 1.25 0 1 0 6.5 12.25H4C3.45 12.25 3 11.8 3 11.25V8.75A1.25 1.25 0 1 0 3 6.25V3.75C3 3.2 3.45 2.75 4 2.75H6.5Z" />
  </SettingsNavSvg>
);
