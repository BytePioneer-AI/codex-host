/** Theme preferences stored in the Host user-settings document. */

import z from "@deepseek-ai/schemastery";
import { APP_ICON_DATA_URIS, MENU_BAR_SILHOUETTE_DATA_URIS } from "./app-icon-data.ts";

/** Built-in preferences accepted at the registry and settings boundaries. */
export const THEME_PREFERENCES = ["light", "dark", "system"] as const;

/** Settings namespace owned by the theme plugin. */
export const THEME_SETTINGS_NAMESPACE = "ui-theme";

/** Field carrying the selected built-in theme preference. */
export const THEME_PREFERENCE_FIELD = "preference";

/** Field carrying the conversation content font size. */
export const FONT_SIZE_FIELD = "fontSize";

/** Field carrying the optional local interface font family name. */
export const UI_FONT_FIELD = "uiFont";

/** Field carrying the optional local code font family name. */
export const CODE_FONT_FIELD = "codeFont";

/** Field carrying the accent color preset or custom 6-digit hex. */
export const ACCENT_COLOR_FIELD = "accentColor";

/** Field carrying the selected application brand icon preset. */
export const APP_ICON_FIELD = "appIcon";

/** Built-in selectable application brand icons. */
export const APP_ICON_PRESETS = [
  "obsidian",
  "otter-white",
  "otter-wave",
  "otter-midnight",
] as const;

/** Built-in application icon preset id. */
export type AppIconPreset = (typeof APP_ICON_PRESETS)[number];

/** Default application icon when the user-settings document has no override. */
export const DEFAULT_APP_ICON: AppIconPreset = "obsidian";

/** Field carrying the selected menu bar / tray icon rendering style. */
export const MENU_BAR_ICON_STYLE_FIELD = "menuBarIconStyle";

/** Built-in menu bar icon rendering styles. */
export const MENU_BAR_ICON_STYLES = ["auto", "color", "white", "black"] as const;

/** Built-in menu bar icon rendering style id. */
export type MenuBarIconStyle = (typeof MENU_BAR_ICON_STYLES)[number];

/** Default menu bar icon style (macOS native monochrome template auto-inversion). */
export const DEFAULT_MENU_BAR_ICON_STYLE: MenuBarIconStyle = "auto";

export { APP_ICON_DATA_URIS, MENU_BAR_SILHOUETTE_DATA_URIS };

/** Built-in accent color presets matching Codex Desktop's Appearance picker. */
export const ACCENT_COLOR_PRESETS = [
  "default",
  "blue",
  "green",
  "yellow",
  "pink",
  "orange",
  "purple",
  "black",
] as const;

/** Built-in accent preset id. */
export type AccentColorPreset = (typeof ACCENT_COLOR_PRESETS)[number];

/** Persisted accent color: a named preset or a normalized `#rrggbb` hex string. */
export type AccentColorPreference = AccentColorPreset | `#${string}`;

/** Default accent color when the user-settings document has no override. */
export const DEFAULT_ACCENT_COLOR: AccentColorPreset = "default";

/** Validation pattern for persisted accent color values. */
export const ACCENT_COLOR_PATTERN =
  /^(?:default|blue|green|yellow|pink|orange|purple|black|#[0-9a-fA-F]{6})$/u;

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/u;

/** Soft accent ramps aligned with Codex Desktop's accent palette. */
interface AccentRamp {
  readonly swatch: string;
  readonly light: {
    readonly primary: string;
    readonly link: string;
    readonly soft: string;
    readonly buttonFill: string;
    readonly buttonHover: string;
    readonly submitFill: string;
    readonly submitHover: string;
    readonly submitText: string;
    readonly bubble: string;
    readonly bubbleHighlight: string;
    readonly bubbleText: string;
  };
  readonly dark: {
    readonly primary: string;
    readonly link: string;
    readonly soft: string;
    readonly buttonFill: string;
    readonly buttonHover: string;
    readonly submitFill: string;
    readonly submitHover: string;
    readonly submitText: string;
    readonly bubble: string;
    readonly bubbleHighlight: string;
    readonly bubbleText: string;
  };
}

const BLUE_RAMP: AccentRamp = {
  swatch: "#3a83f7",
  light: {
    primary: "#3a83f7",
    link: "#2c67c5",
    soft: "#e8f3fe",
    buttonFill: "#2c67c5",
    buttonHover: "#1f4e94",
    submitFill: "#2c67c5",
    submitHover: "#1f4e94",
    submitText: "#ffffff",
    bubble: "#e8f3fe",
    bubbleHighlight: "#d1e5fd",
    bubbleText: "#0c274a",
  },
  dark: {
    primary: "#63a8f8",
    link: "#63a8f8",
    soft: "#133463",
    buttonFill: "#539af8",
    buttonHover: "#63a8f8",
    submitFill: "#3a83f7",
    submitHover: "#539af8",
    submitText: "#ffffff",
    bubble: "#173e76",
    bubbleHighlight: "#1f4e94",
    bubbleText: "#f6fafe",
  },
};

const ACCENT_RAMPS: Readonly<Record<AccentColorPreset, AccentRamp>> = {
  default: BLUE_RAMP,
  blue: BLUE_RAMP,
  green: {
    swatch: "#53b559",
    light: {
      primary: "#48a04c",
      link: "#3a843f",
      soft: "#def3e5",
      buttonFill: "#3a843f",
      buttonHover: "#2c6732",
      submitFill: "#53b559",
      submitHover: "#48a04c",
      submitText: "#ffffff",
      bubble: "#def3e5",
      bubbleHighlight: "#c6ebd2",
      bubbleText: "#14361a",
    },
    dark: {
      primary: "#6bc67f",
      link: "#83d197",
      soft: "#1f4e25",
      buttonFill: "#53b559",
      buttonHover: "#6bc67f",
      submitFill: "#48a04c",
      submitHover: "#53b559",
      submitText: "#ffffff",
      bubble: "#2c6732",
      bubbleHighlight: "#3a843f",
      bubbleText: "#effaf3",
    },
  },
  yellow: {
    swatch: "#f6c543",
    light: {
      primary: "#d9a337",
      link: "#95611f",
      soft: "#fdf6dc",
      buttonFill: "#b8802b",
      buttonHover: "#95611f",
      submitFill: "#f6c543",
      submitHover: "#d9a337",
      submitText: "#1a1c1f",
      bubble: "#fdf6dc",
      bubbleHighlight: "#faecc0",
      bubbleText: "#51300c",
    },
    dark: {
      primary: "#f6c543",
      link: "#f9dc78",
      soft: "#734615",
      buttonFill: "#d9a337",
      buttonHover: "#f6c543",
      submitFill: "#d9a337",
      submitHover: "#f6c543",
      submitText: "#1a1c1f",
      bubble: "#734615",
      bubbleHighlight: "#95611f",
      bubbleText: "#fefbee",
    },
  },
  pink: {
    swatch: "#f077af",
    light: {
      primary: "#cf6194",
      link: "#ab4f7a",
      soft: "#fdedf4",
      buttonFill: "#ab4f7a",
      buttonHover: "#873e60",
      submitFill: "#f077af",
      submitHover: "#cf6194",
      submitText: "#ffffff",
      bubble: "#fdedf4",
      bubbleHighlight: "#fbd7e7",
      bubbleText: "#462132",
    },
    dark: {
      primary: "#f68ebc",
      link: "#f8a6c8",
      soft: "#663049",
      buttonFill: "#f077af",
      buttonHover: "#f68ebc",
      submitFill: "#f077af",
      submitHover: "#f68ebc",
      submitText: "#ffffff",
      bubble: "#873e60",
      bubbleHighlight: "#ab4f7a",
      bubbleText: "#fef8fb",
    },
  },
  orange: {
    swatch: "#ee7c37",
    light: {
      primary: "#d25e28",
      link: "#ac4f23",
      soft: "#fbe8db",
      buttonFill: "#ac4f23",
      buttonHover: "#87401d",
      submitFill: "#ee7c37",
      submitHover: "#d25e28",
      submitText: "#ffffff",
      bubble: "#fbe8db",
      bubbleHighlight: "#f6d4be",
      bubbleText: "#45240d",
    },
    dark: {
      primary: "#ef8b57",
      link: "#f1a275",
      soft: "#653218",
      buttonFill: "#ee7c37",
      buttonHover: "#ef8b57",
      submitFill: "#d25e28",
      submitHover: "#ee7c37",
      submitText: "#ffffff",
      bubble: "#87401d",
      bubbleHighlight: "#ac4f23",
      bubbleText: "#fdf5f1",
    },
  },
  purple: {
    swatch: "#8952ee",
    light: {
      primary: "#7849d1",
      link: "#643cae",
      soft: "#ede5fc",
      buttonFill: "#7849d1",
      buttonHover: "#643cae",
      submitFill: "#8952ee",
      submitHover: "#7849d1",
      submitText: "#ffffff",
      bubble: "#ede5fc",
      bubbleHighlight: "#ded0fa",
      bubbleText: "#291947",
    },
    dark: {
      primary: "#a67df2",
      link: "#b897f4",
      soft: "#3b2366",
      buttonFill: "#8952ee",
      buttonHover: "#a67df2",
      submitFill: "#7849d1",
      submitHover: "#8952ee",
      submitText: "#ffffff",
      bubble: "#4e2f88",
      bubbleHighlight: "#643cae",
      bubbleText: "#f8f5fd",
    },
  },
  black: {
    swatch: "#1a1c1f",
    light: {
      primary: "#1a1c1f",
      link: "#2c67c5",
      soft: "#ededed",
      buttonFill: "#1a1c1f",
      buttonHover: "#393939",
      submitFill: "#1a1c1f",
      submitHover: "#393939",
      submitText: "#ffffff",
      bubble: "#f3f3f3",
      bubbleHighlight: "#e5e5e5",
      bubbleText: "#1a1c1f",
    },
    dark: {
      primary: "#e5e5e5",
      link: "#63a8f8",
      soft: "#303030",
      buttonFill: "#e5e5e5",
      buttonHover: "#ffffff",
      submitFill: "#f2f2f2",
      submitHover: "#dcdcdc",
      submitText: "#1a1c1f",
      bubble: "rgb(50 50 50 / 85%)",
      bubbleHighlight: "#3f3f3f",
      bubbleText: "#ffffff",
    },
  },
};

/** CSS variable names written by the accent color engine. */
export const ACCENT_COLOR_TOKEN_NAMES = [
  "--dsw-alias-brand-primary",
  "--dsw-alias-brand-primary-new-colorprimary-new-color",
  "--dsw-alias-button-primary-fill",
  "--dsw-alias-button-primary-hover",
  "--dsw-alias-button-tinted-label",
  "--dsw-alias-label-primary-foreground",
  "--dsw-alias-state-business-primary",
  "--dsw-alias-state-business-tertiary",
  "--dsw-alias-link",
  "--dsw-alias-button-info-fill",
  "--dsw-alias-button-info-hover",
  "--dsw-specific-bubble",
  "--dsw-specific-bubble-highlight",
  "--dsw-specific-bubble-text",
] as const;

type SrgbTuple = readonly [number, number, number];

const LIGHT_SURFACE_RGB: SrgbTuple = [1, 1, 1];
const DARK_SURFACE_RGB: SrgbTuple = [0x24 / 255, 0x24 / 255, 0x24 / 255];
const BLACK_RGB: SrgbTuple = [0, 0, 0];
const WHITE_RGB: SrgbTuple = [1, 1, 1];
const MIN_TINTED_CONTRAST = 4.5;

function parseHexRgb(hex: string): SrgbTuple {
  return [
    Number.parseInt(hex.slice(1, 3), 16) / 255,
    Number.parseInt(hex.slice(3, 5), 16) / 255,
    Number.parseInt(hex.slice(5, 7), 16) / 255,
  ];
}

function formatHexRgb([r, g, b]: SrgbTuple): `#${string}` {
  const channel = (value: number) =>
    Math.max(0, Math.min(255, Math.round(value * 255)))
      .toString(16)
      .padStart(2, "0");
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}

function relativeLuminance([r, g, b]: SrgbTuple): number {
  const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function contrastRatio(a: SrgbTuple, b: SrgbTuple): number {
  const lumA = relativeLuminance(a);
  const lumB = relativeLuminance(b);
  return (Math.max(lumA, lumB) + 0.05) / (Math.min(lumA, lumB) + 0.05);
}

function mixSrgb(a: SrgbTuple, b: SrgbTuple, weightA: number): SrgbTuple {
  const weightB = 1 - weightA;
  return [
    a[0] * weightA + b[0] * weightB,
    a[1] * weightA + b[1] * weightB,
    a[2] * weightA + b[2] * weightB,
  ];
}

function hexNeedsDarkForeground(hex: string): boolean {
  return relativeLuminance(parseHexRgb(hex)) > 0.36;
}

/**
 * Derive a legible link/tinted-button label color for a custom `#rrggbb` accent.
 * Starts from the standard light/dark link mix and darkens (light) or lightens
 * (dark) only as far as needed to guarantee WCAG AA (>= 4.5:1) contrast on the
 * tinted button's resting and hover surfaces.
 */
function resolveCustomAccentLink(hex: string, scheme: "light" | "dark"): `#${string}` {
  const rgb = parseHexRgb(hex);
  const target = scheme === "light" ? BLACK_RGB : WHITE_RGB;
  const baseWeight = scheme === "light" ? 0.82 : 0.72;
  const surface = scheme === "light" ? LIGHT_SURFACE_RGB : DARK_SURFACE_RGB;
  const restBg = mixSrgb(rgb, surface, scheme === "light" ? 0.1 : 0.16);
  const hoverBg = mixSrgb(rgb, surface, scheme === "light" ? 0.15 : 0.23);
  const meetsContrast = (weight: number): boolean => {
    const quantized = parseHexRgb(formatHexRgb(mixSrgb(rgb, target, weight)));
    return (
      contrastRatio(quantized, restBg) >= MIN_TINTED_CONTRAST &&
      contrastRatio(quantized, hoverBg) >= MIN_TINTED_CONTRAST
    );
  };
  if (meetsContrast(baseWeight)) {
    return formatHexRgb(mixSrgb(rgb, target, baseWeight));
  }
  let lo = 0;
  let hi = baseWeight;
  for (let i = 0; i < 16; i += 1) {
    const mid = (lo + hi) / 2;
    if (meetsContrast(mid)) lo = mid;
    else hi = mid;
  }
  return formatHexRgb(mixSrgb(rgb, target, lo));
}

/** CSS custom property carrying the interface font stack. */
export const UI_FONT_VARIABLE = "--dsw-font-family";

/**
 * CSS custom property set only while a custom interface font is active, so
 * components whose default stack prepends another family (e.g. `Inter`) let
 * the user's choice take precedence and restore their original stack on clear.
 */
export const UI_FONT_OVERRIDE_VARIABLE = "--dsh-ui-font-family";

/** CSS custom property carrying the canonical monospace / code font stack. */
export const MONO_FONT_VARIABLE = "--dsw-font-mono";

/** CSS custom property carrying the code font stack. */
export const CODE_FONT_VARIABLE = "--ds-font-family-code";

/** Theme preference persisted by the product Appearance row. */
export type ThemePreference = (typeof THEME_PREFERENCES)[number];

/** Default preference when the user-settings document has no override. */
export const DEFAULT_PREFERENCE: ThemePreference = "system";

/** Smallest accepted content font size (px). */
export const FONT_SIZE_MIN = 10;

/** Largest accepted content font size (px). */
export const FONT_SIZE_MAX = 22;

/** Content font size when the user-settings document has no override (px). */
export const DEFAULT_FONT_SIZE = 14;

/** Default interface font override (empty string = built-in stack). */
export const DEFAULT_UI_FONT = "";

/** Default code font override (empty string = built-in stack). */
export const DEFAULT_CODE_FONT = "";

/** Maximum accepted length for a single local font family name. */
export const FONT_NAME_MAX_LENGTH = 100;

/**
 * Pattern accepted for one normalized local font family name (or empty string
 * to restore the built-in stack). Rejects control characters, quotes,
 * backslashes, angle brackets, commas (multi-family lists), and CSS delimiters
 * (`;`, `{`, `}`).
 */
export const FONT_NAME_PATTERN = /^[^\u0000-\u001f\u007f;{},\\"'><]*$/u;

/** Built-in interface font fallback stack (mirrors styles/base.css). */
export const DEFAULT_UI_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI Variable", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Helvetica Neue", Helvetica, Arial, sans-serif';

/** Built-in code font fallback stack (mirrors styles/base.css, preserves CJK fallback). */
export const DEFAULT_CODE_FONT_STACK =
  '"JetBrains Mono", "Cascadia Mono", Consolas, "SF Mono", "SFMono-Regular", Menlo, "Liberation Mono", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei"';

/** Durable theme section shared by the Host schema and the browser scope. */
export interface ThemeSettings {
  /** Selected built-in preference. */
  preference: ThemePreference;
  /** Conversation content font size in px (integer within {@link FONT_SIZE_MIN}..{@link FONT_SIZE_MAX}). */
  fontSize: number;
  /** Optional single local interface font name (empty string restores default). */
  uiFont: string;
  /** Optional single local code font name (empty string restores default). */
  codeFont: string;
  /** Accent color preset id or normalized `#rrggbb` custom hex. */
  accentColor: AccentColorPreference;
  /** Selected application icon preset id. */
  appIcon: AppIconPreset;
  /** Selected menu bar / tray icon rendering style. */
  menuBarIconStyle: MenuBarIconStyle;
}

const fontFieldSchema = z
  .string()
  .max(FONT_NAME_MAX_LENGTH)
  .pattern(FONT_NAME_PATTERN)
  .default(DEFAULT_UI_FONT);

const accentColorFieldSchema = z
  .string()
  .pattern(ACCENT_COLOR_PATTERN)
  .default(DEFAULT_ACCENT_COLOR) as unknown as z<AccentColorPreference>;

/** Durable theme schema; also the wire envelope the browser scope validates against. */
export const ThemeSettingsSchema: z<ThemeSettings> = z.object({
  [THEME_PREFERENCE_FIELD]: z.union([...THEME_PREFERENCES]).default(DEFAULT_PREFERENCE),
  [FONT_SIZE_FIELD]: z
    .number()
    .step(1)
    .min(FONT_SIZE_MIN)
    .max(FONT_SIZE_MAX)
    .default(DEFAULT_FONT_SIZE),
  [UI_FONT_FIELD]: fontFieldSchema,
  [CODE_FONT_FIELD]: fontFieldSchema,
  [ACCENT_COLOR_FIELD]: accentColorFieldSchema,
  [APP_ICON_FIELD]: z.union([...APP_ICON_PRESETS]).default(DEFAULT_APP_ICON),
  [MENU_BAR_ICON_STYLE_FIELD]: z
    .union([...MENU_BAR_ICON_STYLES])
    .default(DEFAULT_MENU_BAR_ICON_STYLE),
});

/** Return whether a candidate value is a built-in application icon preset id. */
export function isAppIconPreset(value: unknown): value is AppIconPreset {
  return APP_ICON_PRESETS.some((preset) => preset === value);
}

/**
 * Normalize one application icon preset id from storage, DOM bootstrap, or
 * user input; invalid values fall back to {@link DEFAULT_APP_ICON}.
 */
export function normalizeAppIcon(value: unknown): AppIconPreset {
  if (typeof value !== "string") return DEFAULT_APP_ICON;
  const trimmed = value.trim().toLowerCase();
  return isAppIconPreset(trimmed) ? trimmed : DEFAULT_APP_ICON;
}

/** Return the compact lossless PNG data URI for a built-in application icon. */
export function getAppIconDataUri(value: unknown): string {
  return APP_ICON_DATA_URIS[normalizeAppIcon(value)];
}

/** Return whether a candidate value is a built-in menu bar icon style id. */
export function isMenuBarIconStyle(value: unknown): value is MenuBarIconStyle {
  return MENU_BAR_ICON_STYLES.some((style) => style === value);
}

/**
 * Normalize one menu bar icon style id from storage, DOM bootstrap, or user
 * input; invalid values fall back to {@link DEFAULT_MENU_BAR_ICON_STYLE}.
 */
export function normalizeMenuBarIconStyle(value: unknown): MenuBarIconStyle {
  if (typeof value !== "string") return DEFAULT_MENU_BAR_ICON_STYLE;
  const trimmed = value.trim().toLowerCase();
  return isMenuBarIconStyle(trimmed) ? trimmed : DEFAULT_MENU_BAR_ICON_STYLE;
}

/** Return whether a candidate value is a built-in accent preset id. */
export function isAccentColorPreset(value: unknown): value is AccentColorPreset {
  return ACCENT_COLOR_PRESETS.some((preset) => preset === value);
}

/**
 * Normalize one accent color value from storage, settings, or user input.
 * Accepts built-in preset ids and 6-digit `#rrggbb` hex strings (lowercased);
 * invalid values fall back to {@link DEFAULT_ACCENT_COLOR}.
 */
export function normalizeAccentColor(value: unknown): AccentColorPreference {
  if (typeof value !== "string") return DEFAULT_ACCENT_COLOR;
  const trimmed = value.trim().toLowerCase();
  if (isAccentColorPreset(trimmed)) return trimmed;
  if (HEX_COLOR_PATTERN.test(trimmed)) return trimmed as `#${string}`;
  return DEFAULT_ACCENT_COLOR;
}

/**
 * Parse and validate one raw accent color input.
 * @returns normalized accent color when valid, or `{ ok: false }` when invalid.
 */
export function parseAccentColorInput(
  raw: string,
): { readonly ok: true; readonly value: AccentColorPreference } | { readonly ok: false } {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "") return { ok: true, value: DEFAULT_ACCENT_COLOR };
  if (isAccentColorPreset(trimmed)) return { ok: true, value: trimmed };
  if (HEX_COLOR_PATTERN.test(trimmed)) return { ok: true, value: trimmed as `#${string}` };
  return { ok: false };
}

/** Return the preview swatch hex color for a preset or custom `#rrggbb` accent. */
export function getAccentSwatchColor(value: unknown): string {
  const normalized = normalizeAccentColor(value);
  return isAccentColorPreset(normalized) ? ACCENT_RAMPS[normalized].swatch : normalized;
}

/**
 * Resolve CSS token overrides for one accent color and active color scheme.
 * Built-in presets map to Codex Desktop's calibrated ramps; custom `#rrggbb`
 * values derive legible light and dark tints via `color-mix`.
 */
export function resolveAccentColorTokens(
  accentColor: unknown,
  scheme: "light" | "dark",
): Record<string, string> {
  const normalized = normalizeAccentColor(accentColor);
  if (isAccentColorPreset(normalized)) {
    const mode = ACCENT_RAMPS[normalized][scheme];
    return {
      "--dsw-alias-brand-primary": mode.submitFill,
      "--dsw-alias-brand-primary-new-colorprimary-new-color": mode.primary,
      "--dsw-alias-button-primary-fill": mode.submitFill,
      "--dsw-alias-button-primary-hover": mode.submitHover,
      "--dsw-alias-button-tinted-label": normalized === "black" ? mode.primary : mode.link,
      "--dsw-alias-label-primary-foreground": mode.submitText,
      "--dsw-alias-state-business-primary": mode.primary,
      "--dsw-alias-state-business-tertiary": mode.soft,
      "--dsw-alias-link": mode.link,
      "--dsw-alias-button-info-fill": mode.buttonFill,
      "--dsw-alias-button-info-hover": mode.buttonHover,
      "--dsw-specific-bubble": mode.bubble,
      "--dsw-specific-bubble-highlight": mode.bubbleHighlight,
      "--dsw-specific-bubble-text": mode.bubbleText,
    };
  }
  const hex = normalized;
  const foreground = hexNeedsDarkForeground(hex) ? "#1a1c1f" : "#ffffff";
  const link = resolveCustomAccentLink(hex, scheme);
  if (scheme === "light") {
    return {
      "--dsw-alias-brand-primary": hex,
      "--dsw-alias-brand-primary-new-colorprimary-new-color": hex,
      "--dsw-alias-button-primary-fill": hex,
      "--dsw-alias-button-primary-hover": `color-mix(in srgb, ${hex} 86%, #000000)`,
      "--dsw-alias-button-tinted-label": link,
      "--dsw-alias-label-primary-foreground": foreground,
      "--dsw-alias-state-business-primary": hex,
      "--dsw-alias-state-business-tertiary": `color-mix(in srgb, ${hex} 12%, #ffffff)`,
      "--dsw-alias-link": link,
      "--dsw-alias-button-info-fill": `color-mix(in srgb, ${hex} 88%, #000000)`,
      "--dsw-alias-button-info-hover": `color-mix(in srgb, ${hex} 76%, #000000)`,
      "--dsw-specific-bubble": `color-mix(in srgb, ${hex} 12%, #ffffff)`,
      "--dsw-specific-bubble-highlight": `color-mix(in srgb, ${hex} 20%, #ffffff)`,
      "--dsw-specific-bubble-text": `color-mix(in srgb, ${hex} 40%, #0d0d0d)`,
    };
  }
  return {
    "--dsw-alias-brand-primary": hex,
    "--dsw-alias-brand-primary-new-colorprimary-new-color": `color-mix(in srgb, ${hex} 76%, #ffffff)`,
    "--dsw-alias-button-primary-fill": hex,
    "--dsw-alias-button-primary-hover": `color-mix(in srgb, ${hex} 86%, #ffffff)`,
    "--dsw-alias-button-tinted-label": link,
    "--dsw-alias-label-primary-foreground": foreground,
    "--dsw-alias-state-business-primary": `color-mix(in srgb, ${hex} 76%, #ffffff)`,
    "--dsw-alias-state-business-tertiary": `color-mix(in srgb, ${hex} 24%, #181818)`,
    "--dsw-alias-link": link,
    "--dsw-alias-button-info-fill": `color-mix(in srgb, ${hex} 84%, #ffffff)`,
    "--dsw-alias-button-info-hover": `color-mix(in srgb, ${hex} 74%, #ffffff)`,
    "--dsw-specific-bubble": `color-mix(in srgb, ${hex} 34%, #181818)`,
    "--dsw-specific-bubble-highlight": `color-mix(in srgb, ${hex} 44%, #181818)`,
    "--dsw-specific-bubble-text": `color-mix(in srgb, ${hex} 10%, #ffffff)`,
  };
}

/**
 * Narrow one wire or registry value to a persistable preference.
 * @param value - value crossing the settings or registry boundary.
 * @returns whether the value is a built-in preference.
 */
export function isThemePreference(value: unknown): value is ThemePreference {
  return THEME_PREFERENCES.some((preference) => preference === value);
}

/**
 * Parse and validate one raw user font-name input. Whitespace-only input
 * restores the default (`""`); one matching pair of outer quotes is unwrapped.
 * @param raw - raw input string.
 * @returns normalized font name when valid, or `{ ok: false }` when invalid.
 */
export function parseFontNameInput(
  raw: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false } {
  let trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  const normalized = trimmed.replace(/[ \t]+/gu, " ");
  if (normalized === "") return { ok: true, value: "" };
  if (normalized.length > FONT_NAME_MAX_LENGTH || !FONT_NAME_PATTERN.test(normalized)) {
    return { ok: false };
  }
  return { ok: true, value: normalized };
}

/**
 * Normalize one font setting value from storage or bootstrap into a safe single
 * font name, falling back to `""` (built-in default) on invalid or missing input.
 * @param value - candidate font setting value.
 * @returns safe normalized font name, or `""`.
 */
export function normalizeFontName(value: unknown): string {
  if (typeof value !== "string") return "";
  const parsed = parseFontNameInput(value);
  return parsed.ok ? parsed.value : "";
}

/**
 * Serialize one font name as a single quoted CSS `<string>` token.
 * @param value - candidate font name.
 * @returns quoted CSS font-family token, or `undefined` when empty/invalid.
 */
export function serializeCssFontName(value: unknown): string | undefined {
  const normalized = normalizeFontName(value);
  if (normalized === "") return undefined;
  const escaped = normalized.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
  return `"${escaped}"`;
}

/**
 * Build the `--dsw-font-family` CSS stack with a custom interface font prepended
 * ahead of the built-in system and CJK fallbacks.
 * @param value - candidate interface font name.
 * @returns CSS font-family stack, or `undefined` to use the base stylesheet default.
 */
export function buildUiFontFamilyStack(value: unknown): string | undefined {
  const quoted = serializeCssFontName(value);
  return quoted === undefined ? undefined : `${quoted}, ${DEFAULT_UI_FONT_STACK}`;
}

/**
 * Build the `--ds-font-family-code` CSS stack with a custom code font prepended
 * ahead of the built-in monospace and CJK fallbacks.
 * @param value - candidate code font name.
 * @returns CSS font-family stack, or `undefined` to use the base stylesheet default.
 */
export function buildCodeFontFamilyStack(value: unknown): string | undefined {
  const quoted = serializeCssFontName(value);
  return quoted === undefined ? undefined : `${quoted}, ${DEFAULT_CODE_FONT_STACK}`;
}
