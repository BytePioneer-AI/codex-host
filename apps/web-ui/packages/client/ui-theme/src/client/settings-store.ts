/**
 * Appearance and font-size row slot stores: mirrors of the theme service
 * snapshot. The plugin's apply-world change listener is the only writer; the
 * row components read via props.useStore.
 */
import { defineStore, type EngineStoreHandle } from "@deepseek-ai/dsh-client-store";
import { DEFAULT_FONT_SIZE, DEFAULT_UI_FONT, type ThemePreference } from "../theme-settings.ts";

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

/** Store state mirrored from one theme snapshot font family field. */
export interface FontFamilyRowState {
  /** Persisted local font name (`""` = built-in default). */
  font: string;
  /** Service revision; -1 until first sync so revision 0 lands as a change. */
  revision: number;
}

/** Declared action shape giving the exported factory a stable return type. */
type FontFamilyRowActions = {
  sync: (draft: FontFamilyRowState, font: string, revision: number) => void;
};

/**
 * Declares one font-family row state and write surface.
 * @returns the store handle.
 */
export function createFontFamilyRowStore(): EngineStoreHandle<
  FontFamilyRowState,
  FontFamilyRowActions
> {
  return defineStore({
    init: (): FontFamilyRowState => ({ font: DEFAULT_UI_FONT, revision: -1 }),
    actions: {
      sync: (d, font: string, revision: number) => {
        if (revision <= d.revision) return;
        d.font = font;
        d.revision = revision;
      },
    },
  });
}
