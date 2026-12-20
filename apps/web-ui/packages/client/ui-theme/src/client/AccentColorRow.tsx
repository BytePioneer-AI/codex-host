/**
 * Accent-color preference row registered into the General section item slot:
 * title + description on the left, Codex-style swatch dropdown (8 built-in
 * presets + native custom color picker) on the right.
 */
import { useMemo, useRef, useState } from "react";
import clsx from "clsx";
import {
  IconChevronDownOutlineRegular,
  Menu,
  type MenuEntry,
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

const CUSTOM_ITEM_ID = "__dsh_accent_custom__";
const CUSTOM_SEPARATOR_ID = "__dsh_accent_custom_sep__";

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

function SwatchDot({ color }: { readonly color: string }) {
  return <span className={css.swatch} style={{ backgroundColor: color }} aria-hidden="true" />;
}

/**
 * Render the accent color row.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function AccentColorRow({ t, setAccentColor, useStore }: AccentColorRowComponentProps) {
  const accentColor = useStore((s) => s.accentColor);
  const [open, setOpen] = useState(false);
  const colorInputRef = useRef<HTMLInputElement | null>(null);

  const isCustom = !isAccentColorPreset(accentColor);
  const currentSwatch = getAccentSwatchColor(accentColor);
  const displayLabel = isCustom
    ? `${t("accentColor.custom")} (${accentColor.toUpperCase()})`
    : t(PRESET_LABEL_KEYS[accentColor]);

  const items = useMemo<MenuEntry[]>(() => {
    const presetItems: MenuEntry[] = ACCENT_COLOR_PRESETS.map((preset) => ({
      id: preset,
      role: "menuitemradio",
      label: t(PRESET_LABEL_KEYS[preset]),
      icon: <SwatchDot color={getAccentSwatchColor(preset)} />,
    }));
    return [
      ...presetItems,
      { type: "separator", id: CUSTOM_SEPARATOR_ID },
      {
        id: CUSTOM_ITEM_ID,
        role: "menuitemradio",
        label: t("accentColor.custom"),
        icon: isCustom ? <SwatchDot color={currentSwatch} /> : undefined,
      },
    ];
  }, [currentSwatch, isCustom, t]);

  const handleSelect = (id: string): void => {
    if (id === CUSTOM_ITEM_ID) {
      setOpen(false);
      // Defer click until menu closes so the native color picker opens cleanly.
      queueMicrotask(() => {
        colorInputRef.current?.click();
      });
      return;
    }
    if (isAccentColorPreset(id)) {
      setAccentColor(id);
    }
    setOpen(false);
  };

  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.title}>{t("accentColor.title")}</div>
        <div className={css.desc}>{t("accentColor.description")}</div>
      </div>
      <div className={css.control}>
        <input
          ref={colorInputRef}
          type="color"
          className={css.hiddenColorInput}
          value={currentSwatch}
          aria-label={t("accentColor.customAriaLabel")}
          tabIndex={-1}
          onChange={(event) => {
            const next = event.target.value.trim().toLowerCase();
            if (/^#[0-9a-f]{6}$/u.test(next)) {
              setAccentColor(next as AccentColorPreference);
            }
          }}
        />
        <Menu
          open={open}
          onClose={() => {
            setOpen(false);
          }}
          items={items}
          selectedId={isCustom ? CUSTOM_ITEM_ID : accentColor}
          onSelect={handleSelect}
          align="end"
          side="bottom"
          portal
          dense
          className={css.menuAnchor}
          listClassName={css.menuList}
          anchor={
            <button
              type="button"
              className={clsx(css.trigger, open && css.triggerOpen)}
              data-accent-color-picker=""
              aria-label={`${t("accentColor.ariaLabel")}: ${displayLabel}`}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={() => {
                setOpen((current) => !current);
              }}
            >
              <SwatchDot color={currentSwatch} />
              <span className={css.triggerLabel}>{displayLabel}</span>
              <IconChevronDownOutlineRegular
                size={13}
                className={clsx(css.chevron, open && css.chevronOpen)}
                aria-hidden="true"
              />
            </button>
          }
        />
      </div>
    </div>
  );
}
