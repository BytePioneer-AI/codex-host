/**
 * Language preference row registered into the General section item slot
 * with a bilingual label and a sliding segmented switcher. The locale feature
 * owns its own settings surface.
 */
import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import clsx from "clsx";
import type { PropsLocale, PropsRuntime, PropsStore } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type { createLanguageRowStore } from "./settings-store.ts";
import { preferenceRowStyles as css } from "@deepseek-ai/dsh-client-ui-primitives";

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

  const selectedIndex = Math.max(
    0,
    options.findIndex((option) => option.id === optimistic),
  );
  const indicatorStyle = {
    "--dsh-choice-count": String(Math.max(1, options.length)),
    "--dsh-choice-index": String(selectedIndex),
  } as CSSProperties;

  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.title} id={titleId}>
          {t("language.title")}
        </div>
      </div>
      <div
        className={clsx(css.choices, css.choicesSliding)}
        style={indicatorStyle}
        role="group"
        aria-labelledby={titleId}
      >
        <span aria-hidden="true" className={css.choiceIndicator} />
        {options.map((option) => {
          const selected = option.id === optimistic;
          return (
            <button
              key={option.id}
              type="button"
              className={css.choice}
              lang={option.id}
              aria-pressed={selected}
              onClick={() => {
                if (option.id === optimistic) return;
                setOptimistic(option.id);
                if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
                rafRef.current = window.requestAnimationFrame(() => {
                  rafRef.current = null;
                  setLocale(option.id);
                });
              }}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
