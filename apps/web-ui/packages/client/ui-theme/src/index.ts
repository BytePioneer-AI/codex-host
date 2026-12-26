/** Host registration for the browser theme preference and pre-plugin palette. */
import type {} from "@deepseek-ai/dsh-settings";

import type { Volatile } from "@deepseek-ai/cordis";
import type {
  AccentColorPreference,
  AppIconPreset,
  MenuBarIconStyle,
  ThemePreference,
} from "./theme-settings.ts";
import z from "@deepseek-ai/schemastery";

import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-host-webserver";
import { bootThemeInjections } from "./boot-theme.ts";
import {
  ACCENT_COLOR_PATTERN,
  APP_ICON_PRESETS,
  DEFAULT_ACCENT_COLOR,
  DEFAULT_APP_ICON,
  DEFAULT_CODE_FONT,
  DEFAULT_FONT_SIZE,
  DEFAULT_MENU_BAR_ICON_STYLE,
  DEFAULT_PREFERENCE,
  DEFAULT_UI_FONT,
  FONT_NAME_MAX_LENGTH,
  FONT_NAME_PATTERN,
  FONT_SIZE_MIN,
  FONT_SIZE_MAX,
  MENU_BAR_ICON_STYLES,
  THEME_PREFERENCES,
} from "./theme-settings.ts";

export {
  ACCENT_COLOR_FIELD,
  ACCENT_COLOR_PATTERN,
  ACCENT_COLOR_PRESETS,
  ACCENT_COLOR_TOKEN_NAMES,
  APP_ICON_DATA_URIS,
  APP_ICON_FIELD,
  APP_ICON_PRESETS,
  buildCodeFontFamilyStack,
  buildUiFontFamilyStack,
  CODE_FONT_FIELD,
  CODE_FONT_VARIABLE,
  DEFAULT_ACCENT_COLOR,
  DEFAULT_APP_ICON,
  DEFAULT_CODE_FONT,
  DEFAULT_CODE_FONT_STACK,
  DEFAULT_FONT_SIZE,
  DEFAULT_MENU_BAR_ICON_STYLE,
  DEFAULT_PREFERENCE,
  DEFAULT_UI_FONT,
  DEFAULT_UI_FONT_STACK,
  FONT_NAME_MAX_LENGTH,
  FONT_NAME_PATTERN,
  FONT_SIZE_FIELD,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  MENU_BAR_ICON_STYLE_FIELD,
  MENU_BAR_ICON_STYLES,
  MENU_BAR_SILHOUETTE_DATA_URIS,
  MONO_FONT_VARIABLE,
  getAccentSwatchColor,
  getAppIconDataUri,
  isAccentColorPreset,
  isAppIconPreset,
  isMenuBarIconStyle,
  normalizeAccentColor,
  normalizeAppIcon,
  normalizeFontName,
  normalizeMenuBarIconStyle,
  parseAccentColorInput,
  parseFontNameInput,
  resolveAccentColorTokens,
  serializeCssFontName,
  THEME_PREFERENCE_FIELD,
  THEME_PREFERENCES,
  THEME_SETTINGS_NAMESPACE,
  UI_FONT_FIELD,
  UI_FONT_OVERRIDE_VARIABLE,
  UI_FONT_VARIABLE,
  type AccentColorPreference,
  type AccentColorPreset,
  type AppIconPreset,
  type MenuBarIconStyle,
  type ThemePreference,
  type ThemeSettings,
} from "./theme-settings.ts";

/** Runtime preferences projected to the browser. */
export interface Config {
  /** Browser palette preference. */
  preference: Volatile<ThemePreference>;
  /** Browser font size in pixels. */
  fontSize: Volatile<number>;
  /** Optional local interface font family name. */
  uiFont: Volatile<string>;
  /** Optional local code font family name. */
  codeFont: Volatile<string>;
  /** Accent color preset id or custom `#rrggbb` hex. */
  accentColor: Volatile<AccentColorPreference>;
  /** Selected application icon preset id. */
  appIcon: Volatile<AppIconPreset>;
  /** Selected menu bar icon rendering style. */
  menuBarIconStyle: Volatile<MenuBarIconStyle>;
}

/** Live theme and typography preferences. */
export const Config = z.object({
  preference: z
    .union([...THEME_PREFERENCES])
    .default(DEFAULT_PREFERENCE)
    .volatile(),
  fontSize: z
    .number()
    .step(1)
    .min(FONT_SIZE_MIN)
    .max(FONT_SIZE_MAX)
    .default(DEFAULT_FONT_SIZE)
    .volatile(),
  uiFont: z
    .string()
    .max(FONT_NAME_MAX_LENGTH)
    .pattern(FONT_NAME_PATTERN)
    .default(DEFAULT_UI_FONT)
    .volatile(),
  codeFont: z
    .string()
    .max(FONT_NAME_MAX_LENGTH)
    .pattern(FONT_NAME_PATTERN)
    .default(DEFAULT_CODE_FONT)
    .volatile(),
  accentColor: z
    .string()
    .pattern(ACCENT_COLOR_PATTERN)
    .default(DEFAULT_ACCENT_COLOR)
    .volatile() as unknown as z<Volatile<AccentColorPreference>>,
  appIcon: z
    .union([...APP_ICON_PRESETS])
    .default(DEFAULT_APP_ICON)
    .volatile(),
  menuBarIconStyle: z
    .union([...MENU_BAR_ICON_STYLES])
    .default(DEFAULT_MENU_BAR_ICON_STYLE)
    .volatile(),
});

/** Supply the current palette before browser plugins start.
 * @param ctx Host plugin context.
 * @param config Validated live theme preferences.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.inject(["settings"], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
  });
  ctx.on(
    "webserver/index-inject",
    (table) => {
      table.push(
        ...bootThemeInjections(
          config.preference.get(),
          config.fontSize.get(),
          config.uiFont.get(),
          config.codeFont.get(),
          config.accentColor.get(),
          config.appIcon.get(),
          config.menuBarIconStyle.get(),
        ),
      );
    },
    { prepend: true },
  );
}
