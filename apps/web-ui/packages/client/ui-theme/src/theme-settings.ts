/** Theme preferences stored in the Host user-settings document. */

import z from "@deepseek-ai/schemastery";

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

/** CSS custom property carrying the interface font stack. */
export const UI_FONT_VARIABLE = "--dsw-font-family";

/**
 * CSS custom property set only while a custom interface font is active, so
 * components whose default stack prepends another family (e.g. `Inter`) let
 * the user's choice take precedence and restore their original stack on clear.
 */
export const UI_FONT_OVERRIDE_VARIABLE = "--dsh-ui-font-family";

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
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Helvetica, Arial, sans-serif';

/** Built-in code font fallback stack (mirrors styles/base.css, preserves CJK fallback). */
export const DEFAULT_CODE_FONT_STACK =
  '"SF Mono", "JetBrains Mono", "Fira Code", Consolas, "Liberation Mono", Menlo, Courier, "PingFang SC", "Microsoft YaHei"';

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
}

const fontFieldSchema = z
  .string()
  .max(FONT_NAME_MAX_LENGTH)
  .pattern(FONT_NAME_PATTERN)
  .default(DEFAULT_UI_FONT);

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
});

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
