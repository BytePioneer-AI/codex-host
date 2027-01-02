/** One dropdown for built-in languages and registered language packs. */
import { useId, useMemo, useState } from "react";
import type { PropsLocale, PropsRuntime, PropsStore } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type { createLanguageRowStore } from "./settings-store.ts";
import {
  IconChevronDownOutlineRegular,
  Menu,
  SettingsRow,
  settingsControlStyles,
  type MenuItem,
} from "@deepseek-ai/dsh-client-ui-primitives";
import rowCss from "./LanguageRow.module.css";

/** Injected business face: the preference write (t rides the standard locale seat). */
export interface LanguageRowInjected {
  /** Switch the active locale (a registered locale id). */
  setLocale: (id: string) => void;
}

/** Full component props: runtime share + store share + locale seat + injected face. */
export type LanguageRowComponentProps = PropsRuntime<"settings.general.item"> &
  PropsStore<ReturnType<typeof createLanguageRowStore>> &
  PropsLocale<"settings.locale"> &
  LanguageRowInjected;

/**
 * Render the Language row.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function LanguageRow({ t, setLocale, useStore }: LanguageRowComponentProps) {
  const titleId = useId();
  const active = useStore((s) => s.active);
  const options = useStore((s) => s.options);
  const [menuOpen, setMenuOpen] = useState(false);
  const selected = options.find((option) => option.id === active);
  const menuItems = useMemo<readonly MenuItem[]>(
    () =>
      options.map((option) => ({
        id: option.id,
        label: <span lang={option.id}>{option.label}</span>,
        role: "menuitemradio",
      })),
    [options],
  );

  return (
    <SettingsRow
      title={t("language.title")}
      titleId={titleId}
      mainClassName={rowCss.row}
      controlClassName={rowCss.control}
      control={
        <Menu
          open={menuOpen}
          onClose={() => setMenuOpen(false)}
          items={menuItems}
          selectedId={active}
          onSelect={(id) => {
            setMenuOpen(false);
            setLocale(id);
          }}
          align="end"
          portal
          listClassName={rowCss.menu}
          anchor={
            <button
              type="button"
              className={`${settingsControlStyles.trigger} ${rowCss.trigger}`}
              aria-labelledby={`${titleId} ${titleId}-value`}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((prev) => !prev)}
            >
              <span
                id={`${titleId}-value`}
                lang={active}
                className={settingsControlStyles.triggerLabel}
              >
                {selected?.label ?? active}
              </span>
              <IconChevronDownOutlineRegular
                size={14}
                className={
                  menuOpen ? settingsControlStyles.chevronOpen : settingsControlStyles.chevron
                }
              />
            </button>
          }
        />
      }
    />
  );
}
