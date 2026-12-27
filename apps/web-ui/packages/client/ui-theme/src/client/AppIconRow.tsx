/**
 * Application icon and menu bar icon preference rows registered into the
 * Appearance settings group: uses PickUI AffectUI-derived SlidingTabs trays
 * to choose the brand logo (syncing sidebar, tab favicon, Dock/window icon)
 * and the top menu bar icon (follow app icon, native monochrome Classic C, or
 * original full-color Otter).
 */
import { useMemo } from "react";
import {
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

const PRESET_LABEL_KEYS: Readonly<Record<AppIconPreset, ThemeKey>> = {
  obsidian: "appIcon.obsidian",
  "otter-white": "appIcon.otterWhite",
  "otter-wave": "appIcon.otterWave",
  "otter-midnight": "appIcon.otterMidnight",
};

const MENU_BAR_LABEL_KEYS: Readonly<Record<MenuBarIconPreset, ThemeKey>> = {
  follow: "menuBarIcon.follow",
  obsidian: "menuBarIcon.obsidian",
  otter: "menuBarIcon.otter",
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

function ObsidianMenuBarGlyph() {
  return (
    <span className={css.menuBarObsidian} aria-hidden="true">
      <img
        src={MENU_BAR_OBSIDIAN_DATA_URIS.black}
        alt=""
        className={css.menuBarObsidianLight}
        draggable={false}
      />
      <img
        src={MENU_BAR_OBSIDIAN_DATA_URIS.white}
        alt=""
        className={css.menuBarObsidianDark}
        draggable={false}
      />
    </span>
  );
}

function MenuBarOptionGlyph({
  choice,
  appIcon,
}: {
  readonly choice: MenuBarIconPreset;
  readonly appIcon: AppIconPreset;
}) {
  if (choice === "obsidian" || (choice === "follow" && appIcon === "obsidian")) {
    return <ObsidianMenuBarGlyph />;
  }
  const src = choice === "otter" ? APP_ICON_DATA_URIS["otter-white"] : APP_ICON_DATA_URIS[appIcon];
  return <img src={src} alt="" className={css.icon} draggable={false} />;
}

/**
 * Render the application icon and menu bar icon preference rows.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function AppIconRow({ t, setAppIcon, setMenuBarIcon, useStore }: AppIconRowComponentProps) {
  const appIcon = useStore((s) => s.appIcon);
  const menuBarIcon = useStore((s) => s.menuBarIcon);

  const iconOptions = useMemo<readonly SlidingTabOption<AppIconPreset>[]>(
    () =>
      APP_ICON_PRESETS.map((preset) => ({
        value: preset,
        label: t(PRESET_LABEL_KEYS[preset]),
        icon: (
          <img src={APP_ICON_DATA_URIS[preset]} alt="" className={css.icon} draggable={false} />
        ),
      })),
    [t],
  );

  const menuBarOptions = useMemo<readonly SlidingTabOption<MenuBarIconPreset>[]>(
    () =>
      MENU_BAR_ICON_PRESETS.map((choice) => ({
        value: choice,
        label: t(MENU_BAR_LABEL_KEYS[choice]),
        icon: <MenuBarOptionGlyph choice={choice} appIcon={appIcon} />,
      })),
    [appIcon, t],
  );

  return (
    <div className={css.group}>
      <SettingsRow
        title={t("appIcon.title")}
        description={t("appIcon.description")}
        controlClassName={css.control}
        control={
          <SlidingTabs
            value={appIcon}
            options={iconOptions}
            onChange={setAppIcon}
            variant="tray"
            kind="radio"
            size="lg"
            aria-label={t("appIcon.ariaLabel")}
            className={css.tray}
          />
        }
      />
      <SettingsRow
        title={t("menuBarIcon.title")}
        description={t("menuBarIcon.description")}
        controlClassName={css.control}
        control={
          <SlidingTabs
            value={menuBarIcon}
            options={menuBarOptions}
            onChange={setMenuBarIcon}
            variant="tray"
            kind="radio"
            size="lg"
            aria-label={t("menuBarIcon.ariaLabel")}
            className={css.tray}
          />
        }
      />
    </div>
  );
}
