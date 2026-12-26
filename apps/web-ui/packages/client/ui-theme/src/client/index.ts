/**
 * Browser theme registry over the `--dsw-*` token stylesheets. The service
 * owns the live theme preference (light/dark/system), resolves `system` through
 * `prefers-color-scheme`, and publishes immutable snapshots; it never touches
 * the DOM — ui-layout's presenter consumes the resolved snapshot. The Host
 * settings scope loads and stores the preference in the user-settings
 * document. The plugin also registers the Appearance preference row into the
 * settings General section — the theme feature owns its own settings surface.
 */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { BoundActions } from "@deepseek-ai/dsh-client-ui-slots";
// Type-only: the ctx.configForms Context merge. Cross-plugin collaboration
// goes through the service, never a value import (client bundle purity gate).
import type { ConfigForm } from "@deepseek-ai/dsh-client-ui-settings/client";
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from "@deepseek-ai/dsh-client-locale/client";
// Type-only: pulls the SlotRegistry service merge (ctx.slots).
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type { AccentColorRowInjected } from "./AccentColorRow.tsx";
import { AccentColorRow } from "./AccentColorRow.tsx";
import type { AppIconRowInjected } from "./AppIconRow.tsx";
import { AppIconRow } from "./AppIconRow.tsx";
import type { AppearanceRowInjected } from "./AppearanceRow.tsx";
import { AppearanceRow } from "./AppearanceRow.tsx";
import type { FontFamilyRowInjected } from "./FontFamilyRow.tsx";
import { FontFamilyRow } from "./FontFamilyRow.tsx";
import type { FontSizeRowInjected } from "./FontSizeRow.tsx";
import { FontSizeRow } from "./FontSizeRow.tsx";
import {
  createAccentColorRowStore,
  createAppIconRowStore,
  createAppearanceRowStore,
  createFontFamilyRowStore,
  createFontSizeRowStore,
} from "./settings-store.ts";
import { installThemeStyles } from "./styles.ts";
import { type ThemeKey, loaders as localeLoaders } from "./locales.ts";
import {
  ACCENT_COLOR_FIELD,
  APP_ICON_DATA_URIS,
  APP_ICON_FIELD,
  APP_ICON_PRESETS,
  buildCodeFontFamilyStack,
  buildUiFontFamilyStack,
  CODE_FONT_FIELD,
  DEFAULT_ACCENT_COLOR,
  DEFAULT_APP_ICON,
  DEFAULT_CODE_FONT,
  DEFAULT_FONT_SIZE,
  DEFAULT_MENU_BAR_ICON_STYLE,
  DEFAULT_PREFERENCE,
  DEFAULT_UI_FONT,
  FONT_SIZE_FIELD,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  getAppIconDataUri,
  isAppIconPreset,
  isMenuBarIconStyle,
  isThemePreference,
  MENU_BAR_ICON_STYLE_FIELD,
  MENU_BAR_ICON_STYLES,
  MENU_BAR_SILHOUETTE_DATA_URIS,
  normalizeAccentColor,
  normalizeAppIcon,
  normalizeFontName,
  normalizeMenuBarIconStyle,
  parseAccentColorInput,
  parseFontNameInput,
  resolveAccentColorTokens,
  THEME_PREFERENCE_FIELD,
  THEME_SETTINGS_NAMESPACE,
  UI_FONT_FIELD,
  type AccentColorPreference,
  type AppIconPreset,
  type MenuBarIconStyle,
  type ThemePreference,
  type ThemeSettings,
} from "../theme-settings.ts";

export {
  APP_ICON_DATA_URIS,
  APP_ICON_PRESETS,
  DEFAULT_APP_ICON,
  DEFAULT_MENU_BAR_ICON_STYLE,
  getAppIconDataUri,
  isAppIconPreset,
  isMenuBarIconStyle,
  MENU_BAR_ICON_STYLES,
  MENU_BAR_SILHOUETTE_DATA_URIS,
  normalizeAppIcon,
  normalizeMenuBarIconStyle,
};
export type { AccentColorRowComponentProps, AccentColorRowInjected } from "./AccentColorRow.tsx";
export type { AppIconRowComponentProps, AppIconRowInjected } from "./AppIconRow.tsx";
export type { AppearanceRowComponentProps, AppearanceRowInjected } from "./AppearanceRow.tsx";
export type { FontFamilyRowComponentProps, FontFamilyRowInjected } from "./FontFamilyRow.tsx";
export type { FontSizeRowComponentProps, FontSizeRowInjected } from "./FontSizeRow.tsx";
export type {
  AccentColorRowState,
  AppIconRowState,
  AppearanceRowState,
  FontFamilyRowState,
  FontSizeRowState,
} from "./settings-store.ts";
export type { ThemeKey } from "./locales.ts";
export type {
  AccentColorPreference,
  AccentColorPreset,
  AppIconPreset,
  MenuBarIconStyle,
  ThemePreference,
  ThemeSettings,
} from "../theme-settings.ts";

/** Namespace owning this feature's settings-row copy. */
export const SETTINGS_NS = "settings.theme";

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    /** The Appearance settings row's copy. */
    "settings.theme": ThemeKey;
  }
}

/** Theme token dictionary: --dsw-alias-* overrides keyed by variable name. */
export type ThemeTokens = Record<string, string>;

/**
 * One override-layer token value: both palette modes are mandatory (repeat
 * the same value when the token is scheme-invariant) so an override never
 * goes illegible when the user switches to the other scheme.
 */
export interface ThemeTokenModes {
  /** Value applied while the light base palette is active. */
  light: string;
  /** Value applied while the dark base palette is active. */
  dark: string;
}

/** Override-layer dictionary: token names to per-mode value pairs. */
export type ThemeTokenOverrides = Record<string, ThemeTokenModes>;

/** One selectable theme: id, dark/light semantics, and alias-token overrides. */
export interface ThemeDefinition {
  /** Theme id (the setTheme argument for concrete themes). */
  id: string;
  /**
   * Which base palette this theme builds on. The presenter switches
   * `body[data-ds-dark-theme]` from this field — never from the id.
   */
  colorScheme: "light" | "dark";
  /** Alias-layer overrides applied as inline CSS variables over the base palette. */
  tokens: ThemeTokens;
}

/** Immutable theme state published on every change. */
export interface ThemeSnapshot {
  /** The persisted preference (may be `system`). */
  preference: ThemePreference;
  /** Conversation content font size in px (integer within FONT_SIZE_MIN..FONT_SIZE_MAX). */
  fontSize: number;
  /** Persisted local interface font name (`""` = built-in stack). */
  uiFont: string;
  /** Persisted local code font name (`""` = built-in stack). */
  codeFont: string;
  /** Persisted accent color preset id or custom `#rrggbb` hex. */
  accentColor: AccentColorPreference;
  /** Persisted application icon preset id. */
  appIcon: AppIconPreset;
  /** Persisted menu bar icon rendering style. */
  menuBarIconStyle: MenuBarIconStyle;
  /** Compact lossless PNG data URI for the active application icon. */
  appIconDataUri: string;
  /** Resolved CSS value for `--dsw-font-family`, or `undefined` for base default. */
  uiFontFamily: string | undefined;
  /** Resolved CSS value for `--ds-font-family-code`, or `undefined` for base default. */
  codeFontFamily: string | undefined;
  /**
   * The resolved active theme (`system` resolved via prefers-color-scheme)
   * with override layers folded into its tokens (seq order, later layers win
   * per-token; each value picked for the active color scheme).
   */
  active: ThemeDefinition;
  /** Registered themes in registration order. */
  themes: readonly ThemeDefinition[];
  /** Monotonic change counter (registry or active changes). */
  revision: number;
}

/** One theme token exposed to pre-definition Cordis inspection. */
export interface ThemeTokenInspection {
  /** Token name accepted by {@link ThemeRuntime.overrideTokens}. */
  name: string;
  /** Intended visual role. */
  description: string;
  /** CSS value category. */
  valueType: string;
  /** Whether override layers must supply both palette modes. */
  requiresLightAndDark: boolean;
  /** CSS custom property consumed by UI styles. */
  cssVariable?: string;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    theme: ThemeRuntime;
  }
  interface Events {
    /**
     * Theme state changed (preference switched, registry updated, or the OS
     * color scheme changed while the preference is `system`).
     * @param snapshot - Current immutable theme snapshot.
     * @mode emit
     */
    "theme/change"(snapshot: ThemeSnapshot): void;
  }
}

const BUILTIN_THEMES: readonly ThemeDefinition[] = Object.freeze([
  Object.freeze({ id: "light", colorScheme: "light" as const, tokens: Object.freeze({}) }),
  Object.freeze({ id: "dark", colorScheme: "dark" as const, tokens: Object.freeze({}) }),
]);

const BUILTIN_INSPECT_TOKENS: readonly ThemeTokenInspection[] = Object.freeze([
  {
    name: "--dsw-alias-bg-base",
    description: "Application base background.",
    valueType: "CSS color",
    requiresLightAndDark: true,
    cssVariable: "--dsw-alias-bg-base",
  },
  {
    name: "--dsw-alias-bg-layer-1",
    description: "Primary raised surface background.",
    valueType: "CSS color",
    requiresLightAndDark: true,
    cssVariable: "--dsw-alias-bg-layer-1",
  },
  {
    name: "--dsw-alias-bg-layer-2",
    description: "Secondary nested surface background.",
    valueType: "CSS color",
    requiresLightAndDark: true,
    cssVariable: "--dsw-alias-bg-layer-2",
  },
  {
    name: "--dsw-alias-bg-overlay",
    description: "Overlay and popover background.",
    valueType: "CSS color",
    requiresLightAndDark: true,
    cssVariable: "--dsw-alias-bg-overlay",
  },
  {
    name: "--dsw-alias-border-l1",
    description: "Primary subtle border.",
    valueType: "CSS color",
    requiresLightAndDark: true,
    cssVariable: "--dsw-alias-border-l1",
  },
  {
    name: "--dsw-alias-border-l2",
    description: "Secondary stronger border.",
    valueType: "CSS color",
    requiresLightAndDark: true,
    cssVariable: "--dsw-alias-border-l2",
  },
  {
    name: "--dsw-alias-brand-primary",
    description: "Primary brand accent.",
    valueType: "CSS color",
    requiresLightAndDark: true,
    cssVariable: "--dsw-alias-brand-primary",
  },
  {
    name: "--dsw-alias-label-primary",
    description: "Primary text color.",
    valueType: "CSS color",
    requiresLightAndDark: true,
    cssVariable: "--dsw-alias-label-primary",
  },
  {
    name: "--dsw-alias-label-secondary",
    description: "Secondary text color.",
    valueType: "CSS color",
    requiresLightAndDark: true,
    cssVariable: "--dsw-alias-label-secondary",
  },
  {
    name: "--dsw-alias-state-error-primary",
    description: "Primary error state color.",
    valueType: "CSS color",
    requiresLightAndDark: true,
    cssVariable: "--dsw-alias-state-error-primary",
  },
  {
    name: "--dsw-alias-state-idle-primary",
    description: "Primary inactive state color.",
    valueType: "CSS color",
    requiresLightAndDark: true,
    cssVariable: "--dsw-alias-state-idle-primary",
  },
  {
    name: "--dsw-alias-state-success-primary",
    description: "Primary success state color.",
    valueType: "CSS color",
    requiresLightAndDark: true,
    cssVariable: "--dsw-alias-state-success-primary",
  },
  {
    name: "--dsw-alias-state-warn-primary",
    description: "Primary warning state color.",
    valueType: "CSS color",
    requiresLightAndDark: true,
    cssVariable: "--dsw-alias-state-warn-primary",
  },
  {
    name: "--dsw-specific-sidebar-fill",
    description: "Sidebar column and title-row background.",
    valueType: "CSS color",
    requiresLightAndDark: true,
    cssVariable: "--dsw-specific-sidebar-fill",
  },
]);

/**
 * Theme registry and preference owner. `light`/`dark` are built in (the base
 * stylesheets carry both palettes); third-party themes register alias-layer
 * overrides. Reads go through {@link getTheme}; preference writes only
 * through {@link setTheme}; continuous sync only through the `theme/change`
 * event. {@link overrideTokens} stacks partial token layers over the active
 * theme without touching the registry.
 * The service holds the `prefers-color-scheme` media query (environment
 * sensing, not presentation) and re-emits when the OS scheme flips while the
 * preference is `system`.
 */
export class ThemeRuntime {
  private readonly ctx: ClientContext;
  private readonly host: ConfigForm<ThemeSettings>;
  private themes: ThemeDefinition[] = [...BUILTIN_THEMES];
  private preference: ThemePreference;
  private fontSize: number = bootstrapFontSize();
  private uiFont: string = bootstrapFont("dshUiFont", DEFAULT_UI_FONT);
  private codeFont: string = bootstrapFont("dshCodeFont", DEFAULT_CODE_FONT);
  private accentColor: AccentColorPreference = bootstrapAccentColor();
  private appIcon: AppIconPreset = bootstrapAppIcon();
  private menuBarIconStyle: MenuBarIconStyle = bootstrapMenuBarIconStyle();
  private revision = 0;
  private snapshot: ThemeSnapshot;
  private readonly media: MediaQueryList | undefined;
  /** Override layers by source; seq (monotonic) is the stacking order. */
  private readonly overrides = new Map<string, { seq: number; tokens: ThemeTokenOverrides }>();
  private overrideSeq = 0;

  /**
   * @param ctx - owning context (change events are emitted on it; the
   * media-query and scope listeners are released through ctx.effect on dispose).
   * @param host - durable preference scope owned by the same plugin.
   */
  constructor(ctx: ClientContext, host: ConfigForm<ThemeSettings>) {
    this.ctx = ctx;
    this.host = host;
    this.preference = DEFAULT_PREFERENCE;
    // Non-browser runs (node e2e booting the client tree) have no matchMedia.
    this.media =
      typeof matchMedia === "undefined" ? undefined : matchMedia("(prefers-color-scheme: dark)");
    this.snapshot = this.buildSnapshot();
    if (this.media !== undefined) {
      const media = this.media;
      const onChange = (): void => {
        if (this.preference !== "system") return;
        this.publish();
      };
      ctx.effect(() => {
        media.addEventListener("change", onChange);
        return () => {
          media.removeEventListener("change", onChange);
        };
      }, "ui-theme: prefers-color-scheme listener");
    }
    ctx.effect(
      () =>
        host.subscribe(() => {
          this.adopt();
        }),
      "ui-theme: settings scope adoption",
    );
    this.adopt();
  }

  /**
   * Read the current immutable theme snapshot.
   * @returns the current snapshot (stable reference until the next change).
   */
  getTheme(): ThemeSnapshot {
    return this.snapshot;
  }

  /**
   * Export the current token directory without reading DOM or computed styles.
   * @returns stable JSON-safe token descriptions, including registered and override-only names.
   */
  exportInspectTokens(): ThemeTokenInspection[] {
    const tokens = new Map(BUILTIN_INSPECT_TOKENS.map((token) => [token.name, token]));
    for (const theme of this.themes) {
      for (const name of Object.keys(theme.tokens)) {
        if (!tokens.has(name)) tokens.set(name, dynamicToken(name));
      }
    }
    for (const layer of this.overrides.values()) {
      for (const name of Object.keys(layer.tokens)) {
        if (!tokens.has(name)) tokens.set(name, dynamicToken(name));
      }
    }
    return [...tokens.values()]
      .map((token) => ({ ...token }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  /**
   * Switch the theme preference — the only user preference write entry.
   * Built-in preferences are written through the settings scope and every
   * accepted value emits `theme/change`.
   * @param id - a registered theme id or `system`; unknown ids throw.
   */
  setTheme(id: string): void {
    if (id !== "system" && !this.themes.some((t) => t.id === id)) {
      throw new Error(`theme "${id}" is not registered`);
    }
    if (this.preference === id) return;
    this.preference = id as ThemePreference;
    if (isThemePreference(id)) void this.host.set(THEME_PREFERENCE_FIELD, id);
    this.publish();
  }

  /**
   * Change the conversation content font size — the only font-size write
   * entry. Accepted values are written through the settings scope and emit
   * `theme/change`.
   * @param px - integer px within FONT_SIZE_MIN..FONT_SIZE_MAX; out-of-range or fractional values throw.
   */
  setFontSize(px: number): void {
    if (!Number.isInteger(px) || px < FONT_SIZE_MIN || px > FONT_SIZE_MAX) {
      throw new Error(`font size ${px} is outside ${FONT_SIZE_MIN}..${FONT_SIZE_MAX}`);
    }
    if (this.fontSize === px) return;
    this.fontSize = px;
    void this.host.set(FONT_SIZE_FIELD, px);
    this.publish();
  }

  /**
   * Change the local interface font family name (`""` restores default).
   * @param fontName - single local font family name or empty/whitespace string.
   */
  setUiFont(fontName: string): void {
    const parsed = parseFontNameInput(fontName);
    if (!parsed.ok) throw new Error(`invalid interface font name: ${JSON.stringify(fontName)}`);
    if (this.uiFont === parsed.value) return;
    this.uiFont = parsed.value;
    void this.host.set(UI_FONT_FIELD, parsed.value);
    this.publish();
  }

  /**
   * Change the local code font family name (`""` restores default).
   * @param fontName - single local font family name or empty/whitespace string.
   */
  setCodeFont(fontName: string): void {
    const parsed = parseFontNameInput(fontName);
    if (!parsed.ok) throw new Error(`invalid code font name: ${JSON.stringify(fontName)}`);
    if (this.codeFont === parsed.value) return;
    this.codeFont = parsed.value;
    void this.host.set(CODE_FONT_FIELD, parsed.value);
    this.publish();
  }

  /**
   * Change the accent color preset or custom `#rrggbb` hex color.
   * @param accentColor - preset id or `#rrggbb` string.
   */
  setAccentColor(accentColor: string): void {
    const parsed = parseAccentColorInput(accentColor);
    if (!parsed.ok) throw new Error(`invalid accent color: ${JSON.stringify(accentColor)}`);
    if (this.accentColor === parsed.value) return;
    this.accentColor = parsed.value;
    void this.host.set(ACCENT_COLOR_FIELD, parsed.value);
    this.publish();
  }

  /**
   * Change the application icon preset id.
   * @param appIcon - one built-in application icon preset id.
   */
  setAppIcon(appIcon: string): void {
    if (!isAppIconPreset(appIcon)) {
      throw new Error(`invalid app icon: ${JSON.stringify(appIcon)}`);
    }
    if (this.appIcon === appIcon) return;
    this.appIcon = appIcon;
    void this.host.set(APP_ICON_FIELD, appIcon);
    this.publish();
  }

  /**
   * Change the menu bar icon rendering style.
   * @param style - one built-in menu bar icon style id.
   */
  setMenuBarIconStyle(style: string): void {
    if (!isMenuBarIconStyle(style)) {
      throw new Error(`invalid menu bar icon style: ${JSON.stringify(style)}`);
    }
    if (this.menuBarIconStyle === style) return;
    this.menuBarIconStyle = style;
    void this.host.set(MENU_BAR_ICON_STYLE_FIELD, style);
    this.publish();
  }

  /** Adopt the scope's accepted durable preference without writing it back. */
  private adopt(): void {
    const section = this.host.getSnapshot().value;
    if (section === undefined) return;
    const nextUiFont = normalizeFontName(section.uiFont);
    const nextCodeFont = normalizeFontName(section.codeFont);
    const nextAccentColor = normalizeAccentColor(section.accentColor);
    const nextAppIcon = normalizeAppIcon(section.appIcon);
    const nextMenuBarIconStyle = normalizeMenuBarIconStyle(section.menuBarIconStyle);
    if (
      this.preference === section.preference &&
      this.fontSize === section.fontSize &&
      this.uiFont === nextUiFont &&
      this.codeFont === nextCodeFont &&
      this.accentColor === nextAccentColor &&
      this.appIcon === nextAppIcon &&
      this.menuBarIconStyle === nextMenuBarIconStyle
    ) {
      return;
    }
    this.preference = section.preference;
    this.fontSize = section.fontSize;
    this.uiFont = nextUiFont;
    this.codeFont = nextCodeFont;
    this.accentColor = nextAccentColor;
    this.appIcon = nextAppIcon;
    this.menuBarIconStyle = nextMenuBarIconStyle;
    this.publish();
  }

  /**
   * Register a theme. Duplicate id throws (single occupant per id; the
   * built-in pair counts; `system` is a preference, not a registrable id).
   * @param definition - theme id, colorScheme, and alias-token overrides.
   * @returns disposer. Disposing the theme backing the active preference
   * resets the preference to the default so the UI never keeps tokens of an
   * unregistered theme.
   */
  register(definition: ThemeDefinition): () => void {
    if (definition.id === "system")
      throw new Error('"system" is a preference, not a registrable theme id');
    if (this.themes.some((t) => t.id === definition.id)) {
      throw new Error(`theme "${definition.id}" is already registered`);
    }
    this.themes = [...this.themes, definition];
    this.publish();
    return () => {
      if (!this.themes.some((t) => t.id === definition.id)) return;
      this.themes = this.themes.filter((t) => t.id !== definition.id);
      if (this.preference === definition.id) {
        this.preference = DEFAULT_PREFERENCE;
      }
      this.publish();
    };
  }

  /**
   * Stack a token override layer on top of the active theme — the token-level
   * analogue of slot shading: the base theme stays untouched, layers compose
   * in seq order with later layers winning per-token, and removing a layer
   * restores whatever it covered. Calling again with the same source replaces
   * that source's whole layer and restacks it on top (effect re-registration
   * semantics). Emits `theme/change` with the recomposed snapshot.
   * @param source - layer identity; one layer per source (dynamic packages
   * pass their package id — the façade pins it, so it also names the layer's
   * origin for inspection).
   * @param tokens - token-name → `{ light, dark }` value pairs. Validated at
   * runtime (model-authored callers reach this boundary with untyped JS);
   * a bare string value throws a teaching error.
   * @returns disposer removing exactly the layer this call created; a no-op
   * once the source has re-overridden (the newer layer is not torn down).
   */
  overrideTokens(source: string, tokens: ThemeTokenOverrides): () => void {
    const layer = { seq: this.overrideSeq++, tokens: validateOverrides(source, tokens) };
    this.overrides.set(source, layer);
    this.publish();
    return () => {
      if (this.overrides.get(source) !== layer) return;
      this.overrides.delete(source);
      this.publish();
    };
  }

  private buildSnapshot(): ThemeSnapshot {
    const resolvedId =
      this.preference === "system"
        ? this.media?.matches === true
          ? "dark"
          : "light"
        : this.preference;
    // Both built-ins always exist; a registered preference id resolves or has
    // been reset by its disposer, so the lookup cannot miss.
    const active = this.themes.find((t) => t.id === resolvedId);
    /* v8 ignore next 2 -- needs a registry without light/dark, which register()/dispose() cannot produce */
    if (active === undefined) throw new Error(`theme registry lost "${resolvedId}"`);
    return Object.freeze({
      preference: this.preference,
      fontSize: this.fontSize,
      uiFont: this.uiFont,
      codeFont: this.codeFont,
      accentColor: this.accentColor,
      appIcon: this.appIcon,
      menuBarIconStyle: this.menuBarIconStyle,
      appIconDataUri: getAppIconDataUri(this.appIcon),
      uiFontFamily: buildUiFontFamilyStack(this.uiFont),
      codeFontFamily: buildCodeFontFamilyStack(this.codeFont),
      active: this.composeActive(active),
      themes: Object.freeze([...this.themes]),
      revision: this.revision,
    });
  }

  /**
   * Fold the accent palette and override layers into the active definition:
   * accent tokens sit beneath registered override layers (seq order, later
   * layers win per-token; each value picked for the active color scheme).
   */
  private composeActive(active: ThemeDefinition): ThemeDefinition {
    const accentTokens = resolveAccentColorTokens(this.accentColor, active.colorScheme);
    const tokens: ThemeTokens = { ...accentTokens, ...active.tokens };
    for (const layer of [...this.overrides.values()].sort((a, b) => a.seq - b.seq)) {
      for (const [name, modes] of Object.entries(layer.tokens)) {
        tokens[name] = modes[active.colorScheme];
      }
    }
    return Object.freeze({ ...active, tokens: Object.freeze(tokens) });
  }

  private publish(): void {
    this.revision += 1;
    this.snapshot = this.buildSnapshot();
    this.ctx.emit("theme/change", this.snapshot);
  }
}

/**
 * Read the font size the Host boot script wrote on `body` before any plugin
 * ran, so the initial snapshot matches first paint and ui-layout's presenter
 * does not flash the schema default while the settings read is in flight.
 * Non-browser runs and mounts without the boot script fall back to the
 * schema default; the durable settings adoption still lands afterwards.
 */
function bootstrapFontSize(): number {
  /* v8 ignore next -- needs a documentless run (node e2e booting the client tree), not constructible under jsdom */
  if (typeof document === "undefined") return DEFAULT_FONT_SIZE;
  const raw = document.body.style.getPropertyValue("--dsh-content-font-size");
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= FONT_SIZE_MIN && parsed <= FONT_SIZE_MAX
    ? parsed
    : DEFAULT_FONT_SIZE;
}

/**
 * Read a custom font name stamped onto `documentElement.dataset` by the boot
 * script before any plugin ran so initial snapshots match first paint.
 */
function bootstrapFont(key: "dshUiFont" | "dshCodeFont", fallback: string): string {
  /* v8 ignore next -- needs a documentless run */
  if (typeof document === "undefined") return fallback;
  return normalizeFontName(document.documentElement.dataset[key]) || fallback;
}

/**
 * Read the accent color stamped onto `documentElement.dataset` by the boot
 * script before any plugin ran so initial snapshots match first paint.
 */
function bootstrapAccentColor(): AccentColorPreference {
  /* v8 ignore next -- needs a documentless run */
  if (typeof document === "undefined") return DEFAULT_ACCENT_COLOR;
  return normalizeAccentColor(document.documentElement.dataset.dshAccentColor);
}

/**
 * Read the app icon preset stamped onto `documentElement.dataset` by the boot
 * script before any plugin ran so initial snapshots match first paint.
 */
function bootstrapAppIcon(): AppIconPreset {
  /* v8 ignore next -- needs a documentless run */
  if (typeof document === "undefined") return DEFAULT_APP_ICON;
  return normalizeAppIcon(document.documentElement.dataset.dshAppIcon);
}

/**
 * Read the menu bar icon style stamped onto `documentElement.dataset` by the
 * boot script before any plugin ran so initial snapshots match first paint.
 */
function bootstrapMenuBarIconStyle(): MenuBarIconStyle {
  /* v8 ignore next -- needs a documentless run */
  if (typeof document === "undefined") return DEFAULT_MENU_BAR_ICON_STYLE;
  return normalizeMenuBarIconStyle(document.documentElement.dataset.dshMenuBarIconStyle);
}

/**
 * Runtime shape check for one override layer (model-authored callers pass
 * untyped JS through the dynamic-package façade, so the static type cannot
 * enforce the pair shape there). Returns a defensive per-token copy so later
 * caller mutation cannot reach the stored layer.
 */ function validateOverrides(source: string, tokens: ThemeTokenOverrides): ThemeTokenOverrides {
  const validated: ThemeTokenOverrides = {};
  for (const [name, value] of Object.entries<unknown>(tokens)) {
    if (typeof value === "string") {
      throw new TypeError(
        `theme override "${name}" from "${source}" is a bare string — pass { light: ${JSON.stringify(value)}, dark: ${JSON.stringify(value)} } ` +
          "(repeat the value when it is the same in both palettes); a single value goes illegible when the user switches color scheme",
      );
    }
    if (
      typeof value !== "object" ||
      value === null ||
      typeof (value as { light?: unknown }).light !== "string" ||
      typeof (value as { dark?: unknown }).dark !== "string"
    ) {
      throw new TypeError(
        `theme override "${name}" from "${source}" must map to a { light, dark } pair of strings — one value per color scheme`,
      );
    }
    const modes = value as ThemeTokenModes;
    validated[name] = { light: modes.light, dark: modes.dark };
  }
  return validated;
}

function dynamicToken(name: string): ThemeTokenInspection {
  return {
    name,
    description: "Theme token registered by the current Client composition.",
    valueType: "CSS value",
    requiresLightAndDark: true,
    ...(name.startsWith("--") ? { cssVariable: name } : {}),
  };
}

/**
 * Required services: settings transport plus slots/locale for the Appearance
 * row. `remote` carries the forwarded settings invalidation that
 * `ctx.configForms.get(entryId)` subscribes to on this context.
 */
export const inject = ["slots", "locale", "remote", "configForms"];

/**
 * Client plugin body: provide the theme service and register the
 * feature-owned Appearance preference row into the General section's item
 * slot (a feature owns its settings surface).
 * @param ctx - client cordis context.
 */
export function apply(ctx: ClientContext): void {
  installThemeStyles(ctx);
  const host = ctx.configForms.get<ThemeSettings>(THEME_SETTINGS_NAMESPACE);
  const theme = new ThemeRuntime(ctx, host);
  ctx.provide("theme", theme);

  ctx.effect(
    () => ctx.locale.registerLazy(SETTINGS_NS, localeLoaders),
    "ui-theme: settings row dictionaries",
  );

  const store = createAppearanceRowStore();
  let bound: BoundActions<typeof store> | undefined;
  const accentStore = createAccentColorRowStore();
  let accentBound: BoundActions<typeof accentStore> | undefined;
  const appIconStore = createAppIconRowStore();
  let appIconBound: BoundActions<typeof appIconStore> | undefined;
  const fontSizeStore = createFontSizeRowStore();
  let fontSizeBound: BoundActions<typeof fontSizeStore> | undefined;
  const fontsStore = createFontFamilyRowStore();
  let fontsBound: BoundActions<typeof fontsStore> | undefined;
  const sync = (snapshot: ThemeSnapshot): void => {
    bound?.sync(snapshot.preference, snapshot.revision);
    accentBound?.sync(snapshot.accentColor, snapshot.revision);
    appIconBound?.sync(snapshot.appIcon, snapshot.menuBarIconStyle, snapshot.revision);
    fontSizeBound?.sync(snapshot.fontSize, snapshot.revision);
    fontsBound?.sync(snapshot.uiFont, snapshot.codeFont, snapshot.revision);
  };
  ctx.on("theme/change", sync);
  const injected = (actions: BoundActions<typeof store>): AppearanceRowInjected => {
    bound = actions;
    // Re-sync from the getter so no event is lost between registration and
    // first render (the store's revision guard drops stale duplicates).
    sync(theme.getTheme());
    return {
      setTheme: (id) => {
        theme.setTheme(id);
      },
    };
  };
  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "appearance",
        order: 10,
        store,
        locale: SETTINGS_NS,
        inject: injected,
      },
      AppearanceRow,
    ),
  );

  const accentInjected = (actions: BoundActions<typeof accentStore>): AccentColorRowInjected => {
    accentBound = actions;
    sync(theme.getTheme());
    return {
      setAccentColor: (value) => {
        theme.setAccentColor(value);
      },
    };
  };
  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "accent-color",
        order: 10.5,
        store: accentStore,
        locale: SETTINGS_NS,
        inject: accentInjected,
      },
      AccentColorRow,
    ),
  );

  const appIconInjected = (actions: BoundActions<typeof appIconStore>): AppIconRowInjected => {
    appIconBound = actions;
    sync(theme.getTheme());
    return {
      setAppIcon: (value) => {
        theme.setAppIcon(value);
      },
      setMenuBarIconStyle: (value) => {
        theme.setMenuBarIconStyle(value);
      },
    };
  };
  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "app-icon",
        order: 10.7,
        store: appIconStore,
        locale: SETTINGS_NS,
        inject: appIconInjected,
      },
      AppIconRow,
    ),
  );

  const fontSizeInjected = (actions: BoundActions<typeof fontSizeStore>): FontSizeRowInjected => {
    fontSizeBound = actions;
    sync(theme.getTheme());
    return {
      setFontSize: (px) => {
        theme.setFontSize(px);
      },
    };
  };
  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "font-size",
        order: 11,
        store: fontSizeStore,
        locale: SETTINGS_NS,
        inject: fontSizeInjected,
      },
      FontSizeRow,
    ),
  );

  const fontsInjected = (actions: BoundActions<typeof fontsStore>): FontFamilyRowInjected => {
    fontsBound = actions;
    sync(theme.getTheme());
    return {
      setUiFont: (font) => {
        theme.setUiFont(font);
      },
      setCodeFont: (font) => {
        theme.setCodeFont(font);
      },
    };
  };
  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "fonts",
        order: 12,
        store: fontsStore,
        locale: SETTINGS_NS,
        inject: fontsInjected,
      },
      FontFamilyRow,
    ),
  );
}
