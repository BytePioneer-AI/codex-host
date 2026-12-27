/**
 * Application icon and menu bar icon preference rows registered into the
 * Appearance settings group:
 * - App icon: 4 tactile macOS-style icon cards with elevation, shadow, and
 *   accent selection ring syncing sidebar, tab favicon, and Dock/window icon.
 * - Menu bar icon: live interactive macOS menu bar wallpaper preview strip
 *   (PickUI SlidingTabs switcher) paired with 3 preview cards (Follow app
 *   icon, Classic monochrome C, Original full-color Otter).
 */
import { useMemo, useState } from "react";
import clsx from "clsx";
import {
  IconCheckOutlineMedium,
  SettingsRow,
  SlidingTabs,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime, PropsStore } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import {
  APP_ICON_DATA_URIS,
  APP_ICON_PRESETS,
  MENU_BAR_ICON_PRESETS,
  MENU_BAR_OBSIDIAN_DATA_URIS,
  type AppIconPreset,
  type MenuBarIconPreset,
} from "../theme-settings.ts";
import type { ThemeKey } from "./locales.ts";
import type { createAppIconRowStore } from "./settings-store.ts";
import css from "./AppIconRow.module.css";

type PreviewWallpaper = "light" | "dark" | "color";

const PRESET_LABEL_KEYS: Readonly<Record<AppIconPreset, ThemeKey>> = {
  obsidian: "appIcon.obsidian",
  "otter-white": "appIcon.otterWhite",
  "otter-wave": "appIcon.otterWave",
  "otter-midnight": "appIcon.otterMidnight",
};

const MENU_BAR_META: Readonly<
  Record<
    MenuBarIconPreset,
    { readonly labelKey: ThemeKey; readonly descKey: ThemeKey; readonly isDefault?: boolean }
  >
> = {
  follow: {
    labelKey: "menuBarIcon.follow",
    descKey: "menuBarIcon.followDesc",
    isDefault: true,
  },
  obsidian: {
    labelKey: "menuBarIcon.obsidian",
    descKey: "menuBarIcon.obsidianDesc",
  },
  otter: {
    labelKey: "menuBarIcon.otter",
    descKey: "menuBarIcon.otterDesc",
  },
};

const WALLPAPER_LABEL_KEYS: Readonly<Record<PreviewWallpaper, ThemeKey>> = {
  light: "menuBarIcon.previewLight",
  dark: "menuBarIcon.previewDark",
  color: "menuBarIcon.previewColor",
};

/** Injected business face: persisted writers for app icon and menu bar icon. */
export interface AppIconRowInjected {
  /** Persist one built-in application icon preset id. */
  setAppIcon: (value: AppIconPreset) => void;
  /** Persist one built-in menu bar icon choice. */
  setMenuBarIcon: (value: MenuBarIconPreset) => void;
}

/** Full component props: runtime share + store share + locale seat + injected face. */
export type AppIconRowComponentProps = PropsRuntime<"settings.general.item"> &
  PropsStore<ReturnType<typeof createAppIconRowStore>> &
  PropsLocale<"settings.theme"> &
  AppIconRowInjected;

function resolveEffectiveIcon(
  appIcon: AppIconPreset,
  menuBarIcon: MenuBarIconPreset,
): AppIconPreset {
  if (menuBarIcon === "obsidian") return "obsidian";
  if (menuBarIcon === "otter") return "otter-white";
  return appIcon;
}

function MenuBarCardWell({
  choice,
  appIcon,
}: {
  readonly choice: MenuBarIconPreset;
  readonly appIcon: AppIconPreset;
}) {
  if (choice === "obsidian") {
    return (
      <span className={clsx(css.menuBarWell, css.wellSplit)} aria-hidden="true">
        <span className={css.wellHalfLight}>
          <img
            src={MENU_BAR_OBSIDIAN_DATA_URIS.black}
            alt=""
            className={css.wellGlyphC}
            draggable={false}
          />
        </span>
        <span className={css.wellHalfDark}>
          <img
            src={MENU_BAR_OBSIDIAN_DATA_URIS.white}
            alt=""
            className={css.wellGlyphC}
            draggable={false}
          />
        </span>
      </span>
    );
  }

  if (choice === "otter") {
    return (
      <span className={clsx(css.menuBarWell, css.wellNavy)} aria-hidden="true">
        <img
          src={APP_ICON_DATA_URIS["otter-white"]}
          alt=""
          className={css.wellGlyphColor}
          draggable={false}
        />
      </span>
    );
  }

  // follow
  return (
    <span className={clsx(css.menuBarWell, css.wellSurface)} aria-hidden="true">
      {appIcon === "obsidian" ? (
        <img
          src={MENU_BAR_OBSIDIAN_DATA_URIS.white}
          alt=""
          className={css.wellGlyphC}
          draggable={false}
        />
      ) : (
        <img
          src={APP_ICON_DATA_URIS[appIcon]}
          alt=""
          className={css.wellGlyphColor}
          draggable={false}
        />
      )}
    </span>
  );
}

/**
 * Render the application icon and menu bar icon preference rows.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function AppIconRow({ t, setAppIcon, setMenuBarIcon, useStore }: AppIconRowComponentProps) {
  const appIcon = useStore((s) => s.appIcon);
  const menuBarIcon = useStore((s) => s.menuBarIcon);
  const [wallpaper, setWallpaper] = useState<PreviewWallpaper>("dark");

  const effectiveMenuBar = resolveEffectiveIcon(appIcon, menuBarIcon);
  const isEffectiveObsidian = effectiveMenuBar === "obsidian";

  const wallpaperOptions = useMemo<readonly SlidingTabOption<PreviewWallpaper>[]>(
    () => [
      { value: "light", label: t(WALLPAPER_LABEL_KEYS.light) },
      { value: "dark", label: t(WALLPAPER_LABEL_KEYS.dark) },
      { value: "color", label: t(WALLPAPER_LABEL_KEYS.color) },
    ],
    [t],
  );

  return (
    <div className={css.group}>
      <SettingsRow
        title={t("appIcon.title")}
        description={t("appIcon.description")}
        layout="vertical"
      >
        <div className={css.iconGrid} role="radiogroup" aria-label={t("appIcon.ariaLabel")}>
          {APP_ICON_PRESETS.map((preset) => {
            const selected = appIcon === preset;
            return (
              <button
                key={preset}
                type="button"
                role="radio"
                aria-checked={selected}
                className={clsx(css.iconCard, selected && css.cardSelected)}
                onClick={() => {
                  setAppIcon(preset);
                }}
              >
                <span className={css.appIconFrame} aria-hidden="true">
                  <img
                    src={APP_ICON_DATA_URIS[preset]}
                    alt=""
                    className={css.appIconImg}
                    draggable={false}
                  />
                </span>
                <span className={css.cardTitleLine}>
                  {selected && (
                    <span className={css.checkIcon} aria-hidden="true">
                      <IconCheckOutlineMedium size={12} />
                    </span>
                  )}
                  <span className={css.cardLabel}>{t(PRESET_LABEL_KEYS[preset])}</span>
                </span>
              </button>
            );
          })}
        </div>
      </SettingsRow>

      <SettingsRow
        title={t("menuBarIcon.title")}
        description={t("menuBarIcon.description")}
        layout="vertical"
      >
        <div className={css.menuBarStack}>
          <div className={css.previewBox}>
            <div className={css.previewHeader}>
              <SlidingTabs
                value={wallpaper}
                options={wallpaperOptions}
                onChange={setWallpaper}
                variant="tray"
                kind="radio"
                size="sm"
                aria-label={t("menuBarIcon.previewAriaLabel")}
                className={css.wallpaperTabs}
              />
            </div>
            <div className={clsx(css.menuBarStrip, css[`strip_${wallpaper}`])} aria-hidden="true">
              <span className={css.stripLabel}>{t(WALLPAPER_LABEL_KEYS[wallpaper])}</span>
              <span className={css.stripCluster}>
                <span className={css.stripInputBadge}>A</span>
                <span className={css.stripActiveSlot}>
                  {isEffectiveObsidian ? (
                    <img
                      src={
                        wallpaper === "light"
                          ? MENU_BAR_OBSIDIAN_DATA_URIS.black
                          : MENU_BAR_OBSIDIAN_DATA_URIS.white
                      }
                      alt=""
                      className={css.stripGlyphC}
                      draggable={false}
                    />
                  ) : (
                    <img
                      src={APP_ICON_DATA_URIS[effectiveMenuBar]}
                      alt=""
                      className={css.stripGlyphColor}
                      draggable={false}
                    />
                  )}
                </span>
                <span className={css.stripSignal}>
                  <span className={css.stripBar1} />
                  <span className={css.stripBar2} />
                  <span className={css.stripBar3} />
                </span>
                <span className={css.stripBattery}>
                  <span className={css.stripBatteryFill} />
                </span>
                <span className={css.stripClock}>09:41</span>
              </span>
            </div>
          </div>

          <div
            className={css.menuBarGrid}
            role="radiogroup"
            aria-label={t("menuBarIcon.ariaLabel")}
          >
            {MENU_BAR_ICON_PRESETS.map((choice) => {
              const selected = menuBarIcon === choice;
              const meta = MENU_BAR_META[choice];
              return (
                <button
                  key={choice}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={clsx(css.menuBarCard, selected && css.cardSelected)}
                  onClick={() => {
                    setMenuBarIcon(choice);
                  }}
                >
                  <MenuBarCardWell choice={choice} appIcon={appIcon} />
                  <span className={css.cardTitleLine}>
                    {selected && (
                      <span className={css.checkIcon} aria-hidden="true">
                        <IconCheckOutlineMedium size={12} />
                      </span>
                    )}
                    <span className={css.cardLabel}>{t(meta.labelKey)}</span>
                    {meta.isDefault && (
                      <span className={css.defaultTag}>{t("menuBarIcon.defaultBadge")}</span>
                    )}
                  </span>
                  <span className={css.cardDesc}>{t(meta.descKey)}</span>
                </button>
              );
            })}
          </div>
        </div>
      </SettingsRow>
    </div>
  );
}
