/**
 * Application icon and menu bar icon preference rows registered into the
 * Appearance settings group: uses PickUI AffectUI-derived SlidingTabs trays
 * to choose the brand logo (syncing sidebar, tab favicon, Dock/window icon)
 * and the top menu bar icon style (auto monochrome template, color, white, or
 * black) with live species-aware silhouette previews.
 */
import { useMemo } from "react";
import clsx from "clsx";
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
  MENU_BAR_ICON_STYLES,
  MENU_BAR_SILHOUETTE_DATA_URIS,
  type AppIconPreset,
  type MenuBarIconStyle,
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

const MENU_BAR_STYLE_LABEL_KEYS: Readonly<Record<MenuBarIconStyle, ThemeKey>> = {
  auto: "menuBarIconStyle.auto",
  color: "menuBarIconStyle.color",
  white: "menuBarIconStyle.white",
  black: "menuBarIconStyle.black",
};

/** Injected business face: persisted writers for app icon and menu bar icon style. */
export interface AppIconRowInjected {
  /** Persist one built-in application icon preset id. */
  setAppIcon: (value: AppIconPreset) => void;
  /** Persist one built-in menu bar icon rendering style. */
  setMenuBarIconStyle: (value: MenuBarIconStyle) => void;
}

/** Full component props: runtime share + store share + locale seat + injected face. */
export type AppIconRowComponentProps = PropsRuntime<"settings.general.item"> &
  PropsStore<ReturnType<typeof createAppIconRowStore>> &
  PropsLocale<"settings.theme"> &
  AppIconRowInjected;

function MenuBarStyleGlyph({
  style,
  appIcon,
}: {
  readonly style: MenuBarIconStyle;
  readonly appIcon: AppIconPreset;
}) {
  const family = appIcon === "obsidian" ? "obsidian" : "otter";
  const silhouettes = MENU_BAR_SILHOUETTE_DATA_URIS[family];

  if (style === "color") {
    return <img src={APP_ICON_DATA_URIS[appIcon]} alt="" className={css.icon} draggable={false} />;
  }
  if (style === "auto") {
    return (
      <span className={clsx(css.menuBarChip, css.menuBarChipAuto)} aria-hidden="true">
        <span className={css.menuBarHalfLight}>
          <img src={silhouettes.black} alt="" className={css.menuBarGlyph} draggable={false} />
        </span>
        <span className={css.menuBarHalfDark}>
          <img src={silhouettes.white} alt="" className={css.menuBarGlyph} draggable={false} />
        </span>
      </span>
    );
  }
  return (
    <span
      className={clsx(
        css.menuBarChip,
        style === "white" ? css.menuBarChipDarkWell : css.menuBarChipLightWell,
      )}
      aria-hidden="true"
    >
      <img
        src={style === "white" ? silhouettes.white : silhouettes.black}
        alt=""
        className={css.menuBarGlyph}
        draggable={false}
      />
    </span>
  );
}

/**
 * Render the application icon and menu bar icon preference rows.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function AppIconRow({
  t,
  setAppIcon,
  setMenuBarIconStyle,
  useStore,
}: AppIconRowComponentProps) {
  const appIcon = useStore((s) => s.appIcon);
  const menuBarIconStyle = useStore((s) => s.menuBarIconStyle);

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

  const menuBarOptions = useMemo<readonly SlidingTabOption<MenuBarIconStyle>[]>(
    () =>
      MENU_BAR_ICON_STYLES.map((style) => ({
        value: style,
        label: t(MENU_BAR_STYLE_LABEL_KEYS[style]),
        icon: <MenuBarStyleGlyph style={style} appIcon={appIcon} />,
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
        title={t("menuBarIconStyle.title")}
        description={t("menuBarIconStyle.description")}
        controlClassName={css.control}
        control={
          <SlidingTabs
            value={menuBarIconStyle}
            options={menuBarOptions}
            onChange={setMenuBarIconStyle}
            variant="tray"
            kind="radio"
            size="lg"
            aria-label={t("menuBarIconStyle.ariaLabel")}
            className={css.tray}
          />
        }
      />
    </div>
  );
}
