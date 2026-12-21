/**
 * Accent-color preference row registered into the General section item slot:
 * title on the left, swatch trigger pill on the right, and an expandable inline
 * ColorPickerPanel (8 named presets + spectrum + hex input).
 */
import { useMemo, useState } from "react";
import clsx from "clsx";
import {
  ColorPickerPanel,
  IconChevronDownOutlineRegular,
  type ColorPreset,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime, PropsStore } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import {
  ACCENT_COLOR_PRESETS,
  getAccentSwatchColor,
  isAccentColorPreset,
  type AccentColorPreference,
  type AccentColorPreset,
} from "../theme-settings.ts";
import type { ThemeKey } from "./locales.ts";
import type { createAccentColorRowStore } from "./settings-store.ts";
import css from "./AccentColorRow.module.css";

const PRESET_LABEL_KEYS: Readonly<Record<AccentColorPreset, ThemeKey>> = {
  default: "accentColor.default",
  blue: "accentColor.blue",
  green: "accentColor.green",
  yellow: "accentColor.yellow",
  pink: "accentColor.pink",
  orange: "accentColor.orange",
  purple: "accentColor.purple",
  black: "accentColor.black",
};

/** Injected business face: persisted writer for the accent color. */
export interface AccentColorRowInjected {
  /** Persist a built-in preset id or custom `#rrggbb` hex color. */
  setAccentColor: (value: AccentColorPreference) => void;
}

/** Full component props: runtime share + store share + locale seat + injected face. */
export type AccentColorRowComponentProps = PropsRuntime<"settings.general.item"> &
  PropsStore<ReturnType<typeof createAccentColorRowStore>> &
  PropsLocale<"settings.theme"> &
  AccentColorRowInjected;

/**
 * Render the accent color row.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function AccentColorRow({ t, setAccentColor, useStore }: AccentColorRowComponentProps) {
  const accentColor = useStore((s) => s.accentColor);
  const [open, setOpen] = useState(false);

  const isCustom = !isAccentColorPreset(accentColor);
  const currentSwatch = getAccentSwatchColor(accentColor);
  const displayLabel = isCustom ? accentColor.toUpperCase() : t(PRESET_LABEL_KEYS[accentColor]);

  const presets = useMemo<readonly ColorPreset[]>(
    () =>
      ACCENT_COLOR_PRESETS.map((preset) => ({
        value: getAccentSwatchColor(preset),
        label: t(PRESET_LABEL_KEYS[preset]),
        active: accentColor === preset,
      })),
    [accentColor, t],
  );

  return (
    <div className={css.wrapper}>
      <div className={css.row}>
        <div className={css.rowText}>
          <div className={css.title}>{t("accentColor.title")}</div>
          <div className={css.desc}>{t("accentColor.description")}</div>
        </div>
        <button
          type="button"
          className={clsx(css.trigger, open && css.triggerOpen)}
          aria-label={t("accentColor.ariaLabel")}
          aria-expanded={open}
          onClick={() => {
            setOpen((value) => !value);
          }}
        >
          <span
            className={css.swatch}
            style={{ backgroundColor: currentSwatch }}
            aria-hidden="true"
          />
          <span className={css.triggerLabel}>{displayLabel}</span>
          <IconChevronDownOutlineRegular
            size={12}
            className={clsx(css.chevron, open && css.chevronOpen)}
          />
        </button>
      </div>
      {open && (
        <div className={css.panelTray}>
          <ColorPickerPanel
            value={currentSwatch}
            presets={presets}
            presetsLabel={t("accentColor.ariaLabel")}
            hexLabel={t("accentColor.customAriaLabel")}
            onPresetSelect={(_preset, index) => {
              const presetId = ACCENT_COLOR_PRESETS[index];
              if (presetId !== undefined) setAccentColor(presetId);
            }}
            onValueChange={(hex) => {
              const matchedPreset = ACCENT_COLOR_PRESETS.find(
                (preset) => getAccentSwatchColor(preset).toLowerCase() === hex.toLowerCase(),
              );
              setAccentColor(matchedPreset ?? (hex as AccentColorPreference));
            }}
          />
        </div>
      )}
    </div>
  );
}
