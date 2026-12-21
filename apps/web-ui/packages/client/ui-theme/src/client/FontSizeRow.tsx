/**
 * Font-size preference row registered into the General section item slot:
 * title + description on the left, symmetric NumberInput stepper (`− 14px +`)
 * on the right. The displayed value follows the persisted setting.
 */
import { NumberInput } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime, PropsStore } from "@deepseek-ai/dsh-client-ui-slots";
import { FONT_SIZE_MAX, FONT_SIZE_MIN } from "../theme-settings.ts";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type { createFontSizeRowStore } from "./settings-store.ts";
import css from "./FontSizeRow.module.css";

/** Injected business face: the preference write (t rides the standard locale seat). */
export interface FontSizeRowInjected {
  /** Change the content font size (integer px within FONT_SIZE_MIN..FONT_SIZE_MAX). */
  setFontSize: (px: number) => void;
}

/** Full component props: runtime share + store share + locale seat + injected face. */
export type FontSizeRowComponentProps = PropsRuntime<"settings.general.item"> &
  PropsStore<ReturnType<typeof createFontSizeRowStore>> &
  PropsLocale<"settings.theme"> &
  FontSizeRowInjected;

/**
 * Render the font-size row.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function FontSizeRow({ t, setFontSize, useStore }: FontSizeRowComponentProps) {
  const fontSize = useStore((s) => s.fontSize);
  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.title}>{t("fontSize.title")}</div>
        <div className={css.desc}>{t("fontSize.description")}</div>
      </div>
      <NumberInput
        value={fontSize}
        min={FONT_SIZE_MIN}
        max={FONT_SIZE_MAX}
        step={1}
        stepperLayout="split"
        unit={t("fontSize.unit")}
        aria-label={t("fontSize.title")}
        decreaseLabel={t("fontSize.decrease")}
        increaseLabel={t("fontSize.increase")}
        onValueChange={(next) => {
          if (next !== null) setFontSize(Math.round(next));
        }}
      />
    </div>
  );
}
