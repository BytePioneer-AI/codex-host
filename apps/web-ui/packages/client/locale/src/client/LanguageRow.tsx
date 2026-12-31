/**
 * Language preference row registered into the General section item slot:
 * quick segmented buttons for the primary Chinese / English pair alongside
 * a dropdown menu for additional locales (Traditional Chinese, Japanese,
 * Korean, Russian, and any language-pack locales).
 */
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import clsx from "clsx";
import type { PropsLocale, PropsRuntime, PropsStore } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type { createLanguageRowStore } from "./settings-store.ts";
import {
  IconChevronDownOutlineRegular,
  Menu,
  SettingsRow,
  preferenceRowStyles as css,
  settingsControlStyles,
  type MenuItem,
} from "@deepseek-ai/dsh-client-ui-primitives";
import rowCss from "./LanguageRow.module.css";

/** Primary quick-switch locales shown directly outside the dropdown. */
const PRIMARY_LOCALE_IDS = ["zh", "en"] as const;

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
  const [optimistic, setOptimistic] = useState(active);
  const [menuOpen, setMenuOpen] = useState(false);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    setOptimistic(active);
  }, [active]);

  useEffect(
    () => () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  const { primaryOptions, moreOptions } = useMemo(() => {
    const primarySet = new Set<string>(PRIMARY_LOCALE_IDS);
    const byId = new Map(options.map((opt) => [opt.id, opt]));
    const primary = PRIMARY_LOCALE_IDS.map((id) => byId.get(id)).filter(
      (opt): opt is (typeof options)[number] => opt !== undefined,
    );
    const more = options.filter((opt) => !primarySet.has(opt.id));
    if (primary.length === 0) {
      return { primaryOptions: options, moreOptions: [] as typeof options };
    }
    return { primaryOptions: primary, moreOptions: more };
  }, [options]);

  const selectLocale = (id: string): void => {
    if (id === optimistic) return;
    setOptimistic(id);
    if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      setLocale(id);
    });
  };

  const primaryIndex = primaryOptions.findIndex((option) => option.id === optimistic);
  const activeMoreOption = moreOptions.find((option) => option.id === optimistic);

  const indicatorStyle = {
    "--dsh-choice-count": String(Math.max(1, primaryOptions.length)),
    "--dsh-choice-index": String(Math.max(0, primaryIndex)),
  } as CSSProperties;

  const menuItems = useMemo<readonly MenuItem[]>(
    () =>
      moreOptions.map((option) => ({
        id: option.id,
        label: <span lang={option.id}>{option.label}</span>,
        role: "menuitemradio",
      })),
    [moreOptions],
  );

  return (
    <SettingsRow
      title={t("language.title")}
      titleId={titleId}
      control={
        <div className={rowCss.controls} role="group" aria-labelledby={titleId}>
          <div
            className={clsx(css.choices, primaryIndex >= 0 && css.choicesSliding)}
            style={primaryIndex >= 0 ? indicatorStyle : undefined}
          >
            {primaryIndex >= 0 && <span aria-hidden="true" className={css.choiceIndicator} />}
            {primaryOptions.map((option) => {
              const selected = option.id === optimistic;
              return (
                <button
                  key={option.id}
                  type="button"
                  className={css.choice}
                  lang={option.id}
                  aria-pressed={selected}
                  onClick={() => selectLocale(option.id)}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
          {moreOptions.length > 0 && (
            <Menu
              open={menuOpen}
              onClose={() => setMenuOpen(false)}
              items={menuItems}
              selectedId={activeMoreOption?.id}
              onSelect={(id) => {
                setMenuOpen(false);
                selectLocale(id);
              }}
              align="end"
              side="bottom"
              portal
              listClassName={rowCss.moreMenu}
              anchor={
                <button
                  type="button"
                  className={clsx(
                    settingsControlStyles.trigger,
                    rowCss.moreTrigger,
                    activeMoreOption !== undefined && rowCss.moreTriggerActive,
                    menuOpen && rowCss.moreTriggerOpen,
                  )}
                  lang={activeMoreOption?.id}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => setMenuOpen((prev) => !prev)}
                >
                  <span className={settingsControlStyles.triggerLabel}>
                    {activeMoreOption !== undefined ? activeMoreOption.label : t("language.more")}
                  </span>
                  <IconChevronDownOutlineRegular
                    className={
                      menuOpen ? settingsControlStyles.chevronOpen : settingsControlStyles.chevron
                    }
                  />
                </button>
              }
            />
          )}
        </div>
      }
    />
  );
}
