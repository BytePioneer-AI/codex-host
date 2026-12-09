/**
 * Local font-family preference row registered into the General section item
 * slot. Accepts one local font family name; leaving the field blank restores
 * the built-in font stack. Commits on Enter (IME-guarded) or blur, reverts on
 * Escape, and offers a one-click clear button when set.
 */
import { useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import {
  IconCloseOutlineRegular,
  Input,
  observeComposition,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime, PropsStore } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import { FONT_NAME_MAX_LENGTH, parseFontNameInput } from "../theme-settings.ts";
import type { ThemeKey } from "./locales.ts";
import type { createFontFamilyRowStore } from "./settings-store.ts";
import css from "./FontFamilyRow.module.css";

/** Injected business face: copy keys and the preference write. */
export interface FontFamilyRowInjected {
  /** Localized row title key. */
  titleKey: ThemeKey;
  /** Localized row description key. */
  descriptionKey: ThemeKey;
  /** Persist a normalized local font name (or `""` to restore default). */
  setFont: (font: string) => void;
}

/** Full component props: runtime share + store share + locale seat + injected face. */
export type FontFamilyRowComponentProps = PropsRuntime<"settings.general.item"> &
  PropsStore<ReturnType<typeof createFontFamilyRowStore>> &
  PropsLocale<"settings.theme"> &
  FontFamilyRowInjected;

/**
 * Render one local font-family settings row.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function FontFamilyRow({
  t,
  titleKey,
  descriptionKey,
  setFont,
  useStore,
}: FontFamilyRowComponentProps) {
  const persisted = useStore((s) => s.font);
  const [draft, setDraft] = useState(persisted);
  const [invalid, setInvalid] = useState(false);
  const inputId = useId();
  const errorId = useId();
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const skipNextBlurRef = useRef(false);

  useEffect(() => {
    setDraft(persisted);
    setInvalid(false);
  }, [persisted]);

  useEffect(() => {
    const guard = observeComposition(document);
    compositionRef.current = guard;
    return () => {
      guard.dispose();
      compositionRef.current = null;
    };
  }, []);

  const commit = (raw: string): boolean => {
    const parsed = parseFontNameInput(raw);
    if (!parsed.ok) {
      setInvalid(true);
      return false;
    }
    setInvalid(false);
    setDraft(parsed.value);
    if (parsed.value !== persisted) {
      setFont(parsed.value);
    }
    return true;
  };

  const hasValue = draft.trim() !== "" || persisted !== "";

  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <label className={css.title} htmlFor={inputId}>
          {t(titleKey)}
        </label>
        <div className={css.desc}>{t(descriptionKey)}</div>
      </div>
      <div className={css.control}>
        <div className={css.inputRow}>
          <Input
            id={inputId}
            type="text"
            className={clsx(css.inputWrap, invalid && css.inputWrapInvalid)}
            value={draft}
            placeholder={t("font.placeholder")}
            maxLength={FONT_NAME_MAX_LENGTH}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? errorId : undefined}
            onFocus={() => {
              skipNextBlurRef.current = false;
            }}
            onChange={(event) => {
              skipNextBlurRef.current = false;
              setDraft(event.target.value);
              if (invalid) setInvalid(false);
            }}
            onBlur={() => {
              if (skipNextBlurRef.current) {
                skipNextBlurRef.current = false;
                return;
              }
              commit(draft);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                if (compositionRef.current?.guards(event.nativeEvent) === true) return;
                event.preventDefault();
                if (commit(draft)) {
                  skipNextBlurRef.current = true;
                  event.currentTarget.blur();
                }
                return;
              }
              if (event.key === "Escape") {
                if (compositionRef.current?.guards(event.nativeEvent) === true) return;
                event.preventDefault();
                skipNextBlurRef.current = true;
                setDraft(persisted);
                setInvalid(false);
                event.currentTarget.blur();
              }
            }}
          />
          {hasValue && (
            <button
              type="button"
              className={css.clearButton}
              aria-label={t("font.clear")}
              title={t("font.clear")}
              onMouseDown={(event) => {
                // Prevent input blur from committing stale draft before clear runs.
                event.preventDefault();
              }}
              onClick={() => {
                setDraft("");
                setInvalid(false);
                if (persisted !== "") setFont("");
              }}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          )}
        </div>
        {invalid && (
          <div id={errorId} className={css.error} role="alert">
            {t("font.invalid")}
          </div>
        )}
      </div>
    </div>
  );
}
