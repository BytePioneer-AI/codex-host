/**
 * Appearance and font-size row slot stores: mirrors of the theme service
 * snapshot. The plugin's apply-world change listener is the only writer; the
 * row components read via props.useStore.
 */
import { defineStore, type EngineStoreHandle } from "@deepseek-ai/dsh-client-store";
import {
  DEFAULT_ACCENT_COLOR,
  DEFAULT_APP_ICON,
  DEFAULT_CODE_FONT,
  DEFAULT_FONT_SIZE,
  DEFAULT_MENU_BAR_ICON_STYLE,
  DEFAULT_UI_FONT,
  type AccentColorPreference,
  type AppIconPreset,
  type MenuBarIconStyle,
  type ThemePreference,
} from "../theme-settings.ts";

/** Store state mirrored from the theme snapshot. */
export interface AppearanceRowState {
  /** Persisted preference (selection state reads this, never the resolved active theme). */
  preference: ThemePreference;
  /** Service revision; -1 until first sync so revision 0 lands as a change. */
  revision: number;
}

/** Declared action shape giving the exported factory a stable return type. */
type AppearanceRowActions = {
  sync: (draft: AppearanceRowState, preference: ThemePreference, revision: number) => void;
};

/**
 * Declares the Appearance row state and write surface.
 * @returns the store handle.
 */
export function createAppearanceRowStore(): EngineStoreHandle<
  AppearanceRowState,
  AppearanceRowActions
> {
  return defineStore({
    init: (): AppearanceRowState => ({ preference: "system", revision: -1 }),
    actions: {
      sync: (d, preference: ThemePreference, revision: number) => {
        if (revision <= d.revision) return;
        d.preference = preference;
        d.revision = revision;
      },
    },
  });
}

/** Store state mirrored from the theme snapshot's font size. */
export interface FontSizeRowState {
  /** Persisted content font size in px. */
  fontSize: number;
  /** Service revision; -1 until first sync so revision 0 lands as a change. */
  revision: number;
}

/** Declared action shape giving the exported factory a stable return type. */
type FontSizeRowActions = {
  sync: (draft: FontSizeRowState, fontSize: number, revision: number) => void;
};

/**
 * Declares the font-size row state and write surface.
 * @returns the store handle.
 */
export function createFontSizeRowStore(): EngineStoreHandle<FontSizeRowState, FontSizeRowActions> {
  return defineStore({
    init: (): FontSizeRowState => ({ fontSize: DEFAULT_FONT_SIZE, revision: -1 }),
    actions: {
      sync: (d, fontSize: number, revision: number) => {
        if (revision <= d.revision) return;
        d.fontSize = fontSize;
        d.revision = revision;
      },
    },
  });
}

/** Store state mirrored from the theme snapshot's interface and code font fields. */
export interface FontFamilyRowState {
  /** Persisted local interface font name (`""` = built-in default). */
  uiFont: string;
  /** Persisted local code font name (`""` = built-in default). */
  codeFont: string;
  /** Service revision; -1 until first sync so revision 0 lands as a change. */
  revision: number;
}

/** Declared action shape giving the exported factory a stable return type. */
type FontFamilyRowActions = {
  sync: (draft: FontFamilyRowState, uiFont: string, codeFont: string, revision: number) => void;
};

/**
 * Declares the combined font-family row state and write surface.
 * @returns the store handle.
 */
export function createFontFamilyRowStore(): EngineStoreHandle<
  FontFamilyRowState,
  FontFamilyRowActions
> {
  return defineStore({
    init: (): FontFamilyRowState => ({
      uiFont: DEFAULT_UI_FONT,
      codeFont: DEFAULT_CODE_FONT,
      revision: -1,
    }),
    actions: {
      sync: (d, uiFont: string, codeFont: string, revision: number) => {
        if (revision <= d.revision) return;
        d.uiFont = uiFont;
        d.codeFont = codeFont;
        d.revision = revision;
      },
    },
  });
}

/** Store state mirrored from the theme snapshot's accent color. */
export interface AccentColorRowState {
  /** Persisted accent preset id or `#rrggbb` custom hex. */
  accentColor: AccentColorPreference;
  /** Service revision; -1 until first sync so revision 0 lands as a change. */
  revision: number;
}

/** Declared action shape giving the exported factory a stable return type. */
type AccentColorRowActions = {
  sync: (draft: AccentColorRowState, accentColor: AccentColorPreference, revision: number) => void;
};

/**
 * Declares the accent color row state and write surface.
 * @returns the store handle.
 */
export function createAccentColorRowStore(): EngineStoreHandle<
  AccentColorRowState,
  AccentColorRowActions
> {
  return defineStore({
    init: (): AccentColorRowState => ({ accentColor: DEFAULT_ACCENT_COLOR, revision: -1 }),
    actions: {
      sync: (d, accentColor: AccentColorPreference, revision: number) => {
        if (revision <= d.revision) return;
        d.accentColor = accentColor;
        d.revision = revision;
      },
    },
  });
}

/** Store state mirrored from the theme snapshot's application icon preset. */
export interface AppIconRowState {
  /** Persisted application icon preset id. */
  appIcon: AppIconPreset;
  /** Persisted menu bar icon rendering style. */
  menuBarIconStyle: MenuBarIconStyle;
  /** Service revision; -1 until first sync so revision 0 lands as a change. */
  revision: number;
}

/** Declared action shape giving the exported factory a stable return type. */
type AppIconRowActions = {
  sync: (
    draft: AppIconRowState,
    appIcon: AppIconPreset,
    menuBarIconStyle: MenuBarIconStyle,
    revision: number,
  ) => void;
};

/**
 * Declares the application icon row state and write surface.
 * @returns the store handle.
 */
export function createAppIconRowStore(): EngineStoreHandle<AppIconRowState, AppIconRowActions> {
  return defineStore({
    init: (): AppIconRowState => ({
      appIcon: DEFAULT_APP_ICON,
      menuBarIconStyle: DEFAULT_MENU_BAR_ICON_STYLE,
      revision: -1,
    }),
    actions: {
      sync: (d, appIcon: AppIconPreset, menuBarIconStyle: MenuBarIconStyle, revision: number) => {
        if (revision <= d.revision) return;
        d.appIcon = appIcon;
        d.menuBarIconStyle = menuBarIconStyle;
        d.revision = revision;
      },
    },
  });
}
