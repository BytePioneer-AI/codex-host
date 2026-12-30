/**
 * Global theme DOM applier: projects the resolved ThemeSnapshot onto the
 * document — `html { color-scheme }` for native UA chrome (scrollbars, form
 * controls), `body[data-ds-dark-theme]` for the token palette, the active
 * theme's alias-token overrides as inline CSS variables on body, the content
 * font-size axis (`--dsh-content-font-size`), `html[data-ds-theme-source]`
 * for native-chrome mirroring, and one presenter-owned
 * `meta[name="theme-color"]` for surrounding browser UI. Pure DOM writes, no
 * React involvement; the presenter only ever retracts what it wrote itself,
 * so foreign attributes, metadata, and inline styles survive.
 */
import type { ThemeSnapshot } from "@deepseek-ai/dsh-client-ui-theme/client";

/** Body attribute selecting the dark base palette in the token stylesheets. */
export const DARK_ATTRIBUTE = "data-ds-dark-theme";

/**
 * Root attribute publishing the theme source (`light`, `dark`, or `system`)
 * for host shells that mirror it into the native theme (the Electron preload
 * forwards it to `nativeTheme.themeSource`, so native chrome, renderer
 * `prefers-color-scheme` queries, and Platform login links follow the app
 * palette on every platform). `system` only when the preference is `system`;
 * a fixed preference (including registered theme ids) publishes its resolved
 * scheme.
 */
export const THEME_SOURCE_ATTRIBUTE = "data-ds-theme-source";

/** Body variable carrying the user's content font size in px. */
export const CONTENT_FONT_SIZE_VARIABLE = "--dsh-content-font-size";

/** Root variable carrying the interface font stack override. */
export const UI_FONT_FAMILY_VARIABLE = "--dsw-font-family";

/** Root variable present only while a custom interface font is active. */
export const UI_FONT_OVERRIDE_VARIABLE = "--dsh-ui-font-family";

/** Root variable carrying the canonical monospace / code font stack override. */
export const MONO_FONT_FAMILY_VARIABLE = "--dsw-font-mono";

/** Root variable carrying the code font stack override. */
export const CODE_FONT_FAMILY_VARIABLE = "--ds-font-family-code";

/** Inherited by the embedded Host settings pages, including their shadow roots. */
const APP_ICON_IMAGE = "--dsh-app-icon-image";

/** Applies theme snapshots to the document; one instance per plugin fiber. */
export class ThemePresenter {
  /** Token names this presenter wrote in the last apply (its retraction set). */
  private appliedTokens: string[] = [];
  /** The single metadata node this presenter inserts and removes. */
  private readonly themeColorMeta: HTMLMetaElement;
  /** The single favicon link this presenter inserts when a non-default app icon is active. */
  private readonly appIconLink: HTMLLinkElement;
  /** Static favicon links temporarily suppressed while a custom app icon overrides them. */
  private suppressedIcons: Array<{ link: HTMLLinkElement; previousMedia: string | null }> = [];

  /** Create the presenter-owned metadata nodes before the first snapshot arrives. */
  constructor() {
    this.themeColorMeta = document.createElement("meta");
    this.themeColorMeta.name = "theme-color";
    this.appIconLink = document.createElement("link");
    this.appIconLink.rel = "icon";
    this.appIconLink.type = "image/png";
    this.appIconLink.dataset.dshAppIconLink = "";
  }

  /**
   * Project a snapshot onto the document: set root `color-scheme` and the body
   * palette attribute from `active.colorScheme` (never the id — `system` is
   * resolved upstream), publish the content font-size axis and custom font
   * stacks, then replace the previously applied token variables with
   * `active.tokens`. Browser theme-color metadata follows the computed body
   * background after those writes, so the rendered palette remains the color
   * authority.
   * @param snapshot - resolved theme snapshot from ctx.theme.
   */
  apply(snapshot: ThemeSnapshot): void {
    const scheme = snapshot.active.colorScheme;
    const root = document.documentElement;
    root.style.colorScheme = scheme;
    root.setAttribute(THEME_SOURCE_ATTRIBUTE, snapshot.preference === "system" ? "system" : scheme);
    if (snapshot.uiFontFamily !== undefined) {
      root.style.setProperty(UI_FONT_FAMILY_VARIABLE, snapshot.uiFontFamily);
      root.style.setProperty(UI_FONT_OVERRIDE_VARIABLE, snapshot.uiFontFamily);
      root.dataset.dshUiFont = snapshot.uiFont;
    } else {
      root.style.removeProperty(UI_FONT_FAMILY_VARIABLE);
      root.style.removeProperty(UI_FONT_OVERRIDE_VARIABLE);
      delete root.dataset.dshUiFont;
    }
    if (snapshot.codeFontFamily !== undefined) {
      root.style.setProperty(MONO_FONT_FAMILY_VARIABLE, snapshot.codeFontFamily);
      root.style.setProperty(CODE_FONT_FAMILY_VARIABLE, snapshot.codeFontFamily);
      root.dataset.dshCodeFont = snapshot.codeFont;
    } else {
      root.style.removeProperty(MONO_FONT_FAMILY_VARIABLE);
      root.style.removeProperty(CODE_FONT_FAMILY_VARIABLE);
      delete root.dataset.dshCodeFont;
    }
    if (snapshot.accentColor !== "default") {
      root.dataset.dshAccentColor = snapshot.accentColor;
    } else {
      delete root.dataset.dshAccentColor;
    }
    const appIcon = snapshot.appIcon ?? "obsidian";
    root.dataset.dshAppIcon = appIcon;
    root.dataset.dshMenuBarIcon = snapshot.menuBarIcon ?? "follow";
    if (
      appIcon !== "obsidian" &&
      typeof snapshot.appIconDataUri === "string" &&
      snapshot.appIconDataUri !== ""
    ) {
      if (this.suppressedIcons.length === 0) {
        const staticLinks = document.head.querySelectorAll<HTMLLinkElement>(
          'link[rel~="icon"]:not([data-dsh-app-icon-link])',
        );
        for (const link of staticLinks) {
          this.suppressedIcons.push({ link, previousMedia: link.getAttribute("media") });
          link.setAttribute("media", "not all");
        }
      }
      if (!this.appIconLink.isConnected || this.appIconLink.href !== snapshot.appIconDataUri) {
        this.appIconLink.href = snapshot.appIconDataUri;
        root.style.setProperty(APP_ICON_IMAGE, `url("${snapshot.appIconDataUri}")`);
      }
      if (!this.appIconLink.isConnected) {
        document.head.appendChild(this.appIconLink);
      }
    } else {
      root.style.removeProperty(APP_ICON_IMAGE);
      this.restoreStaticFavicons();
      if (this.appIconLink.isConnected) {
        this.appIconLink.remove();
      }
    }
    const body = document.body;
    if (scheme === "dark") body.setAttribute(DARK_ATTRIBUTE, "");
    else body.removeAttribute(DARK_ATTRIBUTE);
    body.style.setProperty(CONTENT_FONT_SIZE_VARIABLE, `${snapshot.fontSize}px`);
    for (const name of this.appliedTokens) body.style.removeProperty(name);
    this.appliedTokens = [];
    for (const [name, value] of Object.entries(snapshot.active.tokens)) {
      body.style.setProperty(name, value);
      this.appliedTokens.push(name);
    }
    this.themeColorMeta.content = getComputedStyle(body).backgroundColor;
    if (!this.themeColorMeta.isConnected) {
      // Browsers use the first matching theme-color, and the page ships static
      // system-scheme defaults for first paint. Go ahead of them so the system
      // chrome follows the rendered palette rather than the OS scheme; removing
      // this node in dispose() falls back to those defaults.
      const first = document.head.querySelector('meta[name="theme-color"]');
      document.head.insertBefore(this.themeColorMeta, first);
    }
  }

  /**
   * Retract root color-scheme, the theme-source attribute, custom font
   * overrides, the palette attribute, token variables, the font-size axis, and
   * the owned metadata node.
   */
  dispose(): void {
    const root = document.documentElement;
    root.style.removeProperty("color-scheme");
    root.removeAttribute(THEME_SOURCE_ATTRIBUTE);
    root.style.removeProperty(UI_FONT_FAMILY_VARIABLE);
    root.style.removeProperty(UI_FONT_OVERRIDE_VARIABLE);
    root.style.removeProperty(CODE_FONT_FAMILY_VARIABLE);
    root.style.removeProperty(APP_ICON_IMAGE);
    delete root.dataset.dshUiFont;
    delete root.dataset.dshCodeFont;
    delete root.dataset.dshAccentColor;
    delete root.dataset.dshAppIcon;
    delete root.dataset.dshMenuBarIcon;
    const body = document.body;
    body.removeAttribute(DARK_ATTRIBUTE);
    body.style.removeProperty(CONTENT_FONT_SIZE_VARIABLE);
    for (const name of this.appliedTokens) body.style.removeProperty(name);
    this.appliedTokens = [];
    this.themeColorMeta.remove();
    this.appIconLink.remove();
    this.restoreStaticFavicons();
  }

  private restoreStaticFavicons(): void {
    for (const entry of this.suppressedIcons) {
      if (entry.previousMedia === null) entry.link.removeAttribute("media");
      else entry.link.setAttribute("media", entry.previousMedia);
    }
    this.suppressedIcons = [];
  }
}
