/**
 * Theme bootstrap row for the browser's pre-plugin interval. Each index
 * render embeds the current durable built-in preference and content font size.
 * Head CSS colors the document canvas before script execution; the body script
 * installs the palette selector and font size that the client presenters adopt.
 */

import type { IndexInjection } from "@deepseek-ai/dsh-host-webserver";
import {
  buildCodeFontFamilyStack,
  buildUiFontFamilyStack,
  CODE_FONT_VARIABLE,
  DEFAULT_ACCENT_COLOR,
  DEFAULT_APP_ICON,
  DEFAULT_CODE_FONT,
  DEFAULT_FONT_SIZE,
  DEFAULT_MENU_BAR_ICON_STYLE,
  DEFAULT_PREFERENCE,
  DEFAULT_UI_FONT,
  MONO_FONT_VARIABLE,
  normalizeAccentColor,
  normalizeAppIcon,
  normalizeFontName,
  normalizeMenuBarIconStyle,
  resolveAccentColorTokens,
  UI_FONT_OVERRIDE_VARIABLE,
  UI_FONT_VARIABLE,
  type AccentColorPreference,
  type AppIconPreset,
  type MenuBarIconStyle,
  type ThemePreference,
} from "./theme-settings.ts";

const LIGHT_BACKGROUND = "#fff";
const DARK_BACKGROUND = "#181818";

/** CSS that colors the document canvas before any script executes. */
function bootThemeStyle(preference: ThemePreference): string {
  const light = `:root{color-scheme:light}body{background-color:${LIGHT_BACKGROUND};--dsh-boot-bg:${LIGHT_BACKGROUND}}`;
  const dark = `:root{color-scheme:dark}body{background-color:${DARK_BACKGROUND};--dsh-boot-bg:${DARK_BACKGROUND}}`;
  if (preference === "light") return light;
  if (preference === "dark") return dark;
  return `${light}@media(prefers-color-scheme:dark){${dark}}`;
}

function safeScriptJson(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

/** Build the body script that installs the palette selector, content size, fonts, accent color, and app icon. */
function bootThemeBodyScript(
  preference: ThemePreference,
  fontSize: number,
  uiFont: string,
  codeFont: string,
  accentColor: AccentColorPreference,
  appIcon: AppIconPreset,
  menuBarIconStyle: MenuBarIconStyle,
): string {
  const normalizedUiFont = normalizeFontName(uiFont);
  const normalizedCodeFont = normalizeFontName(codeFont);
  const normalizedAccent = normalizeAccentColor(accentColor);
  const normalizedAppIcon = normalizeAppIcon(appIcon);
  const normalizedMenuBarIconStyle = normalizeMenuBarIconStyle(menuBarIconStyle);
  const uiStack = buildUiFontFamilyStack(normalizedUiFont);
  const codeStack = buildCodeFontFamilyStack(normalizedCodeFont);
  const extraLines: string[] = [];
  if (uiStack !== undefined) {
    extraLines.push(
      `  document.documentElement.dataset.dshUiFont = ${safeScriptJson(normalizedUiFont)}`,
      `  document.documentElement.style.setProperty(${safeScriptJson(UI_FONT_VARIABLE)}, ${safeScriptJson(uiStack)})`,
      `  document.documentElement.style.setProperty(${safeScriptJson(UI_FONT_OVERRIDE_VARIABLE)}, ${safeScriptJson(uiStack)})`,
    );
  }
  if (codeStack !== undefined) {
    extraLines.push(
      `  document.documentElement.dataset.dshCodeFont = ${safeScriptJson(normalizedCodeFont)}`,
      `  document.documentElement.style.setProperty(${safeScriptJson(MONO_FONT_VARIABLE)}, ${safeScriptJson(codeStack)})`,
      `  document.documentElement.style.setProperty(${safeScriptJson(CODE_FONT_VARIABLE)}, ${safeScriptJson(codeStack)})`,
    );
  }
  if (normalizedAccent !== DEFAULT_ACCENT_COLOR) {
    const lightAccentTokens = resolveAccentColorTokens(normalizedAccent, "light");
    const darkAccentTokens = resolveAccentColorTokens(normalizedAccent, "dark");
    extraLines.push(
      `  document.documentElement.dataset.dshAccentColor = ${safeScriptJson(normalizedAccent)}`,
      `  const accentTokens = dark ? ${safeScriptJson(darkAccentTokens)} : ${safeScriptJson(lightAccentTokens)}`,
      `  for (const [k, v] of Object.entries(accentTokens)) document.body.style.setProperty(k, v)`,
    );
  }
  if (normalizedAppIcon !== DEFAULT_APP_ICON) {
    extraLines.push(
      `  document.documentElement.dataset.dshAppIcon = ${safeScriptJson(normalizedAppIcon)}`,
    );
  }
  if (normalizedMenuBarIconStyle !== DEFAULT_MENU_BAR_ICON_STYLE) {
    extraLines.push(
      `  document.documentElement.dataset.dshMenuBarIconStyle = ${safeScriptJson(normalizedMenuBarIconStyle)}`,
    );
  }
  return `(() => {
  const preference = ${safeScriptJson(preference)}
  const systemDark = preference === 'system'
    && typeof matchMedia !== 'undefined'
    && matchMedia('(prefers-color-scheme: dark)').matches
  const dark = preference === 'dark' || systemDark
  document.documentElement.dataset.dsThemeSource = preference
  document.body.toggleAttribute('data-ds-dark-theme', dark)
  document.body.style.setProperty('--dsh-content-font-size', ${safeScriptJson(`${fontSize}px`)})
${extraLines.join("\n")}
})()`;
}

/**
 * Theme bootstrap rows: head CSS colors the document canvas before
 * first paint, then the body script installs the palette selector, font
 * size, custom fonts, and accent color before the shell mount and module script.
 * @param preference - Current Host-backed built-in preference.
 * @param fontSize - Current Host-backed content font size in px.
 * @param uiFont - Current Host-backed local interface font name.
 * @param codeFont - Current Host-backed local code font name.
 * @param accentColor - Current Host-backed accent color preset or `#rrggbb`.
 * @returns head and body script rows in execution order.
 */
export function bootThemeInjections(
  preference: ThemePreference = DEFAULT_PREFERENCE,
  fontSize: number = DEFAULT_FONT_SIZE,
  uiFont: string = DEFAULT_UI_FONT,
  codeFont: string = DEFAULT_CODE_FONT,
  accentColor: AccentColorPreference = DEFAULT_ACCENT_COLOR,
  appIcon: AppIconPreset = DEFAULT_APP_ICON,
  menuBarIconStyle: MenuBarIconStyle = DEFAULT_MENU_BAR_ICON_STYLE,
): IndexInjection[] {
  return [
    { kind: "style", text: bootThemeStyle(preference) },
    {
      kind: "script",
      placement: "body",
      text: bootThemeBodyScript(
        preference,
        fontSize,
        uiFont,
        codeFont,
        accentColor,
        appIcon,
        menuBarIconStyle,
      ),
    },
  ];
}
