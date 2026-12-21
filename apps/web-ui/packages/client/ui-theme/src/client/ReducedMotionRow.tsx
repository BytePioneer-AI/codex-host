/**
 * Reduced-motion preference row registered into the General section item slot:
 * title + description on the left, two-option SegmentedControl (System / Static)
 * on the right. Reuses the standard row geometry of FontSizeRow.module.css.
 */
import { useMemo } from "react";
import {
  SegmentedControl,
  type SegmentedControlOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime, PropsStore } from "@deepseek-ai/dsh-client-ui-slots";
import type { ReducedMotionPreference } from "../theme-settings.ts";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type { createReducedMotionRowStore } from "./settings-store.ts";
import css from "./FontSizeRow.module.css";

/** Injected business face: the preference write. */
export interface ReducedMotionRowInjected {
  /** Change the in-app reduced-motion preference (`system` or `reduce`). */
  setReducedMotion: (value: ReducedMotionPreference) => void;
}

/** Full component props: runtime share + store share + locale seat + injected face. */
export type ReducedMotionRowComponentProps = PropsRuntime<"settings.general.item"> &
  PropsStore<ReturnType<typeof createReducedMotionRowStore>> &
  PropsLocale<"settings.theme"> &
  ReducedMotionRowInjected;

/**
 * Render the Reduce Motion row.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function ReducedMotionRow({
  t,
  setReducedMotion,
  useStore,
}: ReducedMotionRowComponentProps) {
  const reducedMotion = useStore((s) => s.reducedMotion);
  const options = useMemo<readonly SegmentedControlOption<ReducedMotionPreference>[]>(
    () => [
      { value: "system", label: t("reducedMotion.system") },
      { value: "reduce", label: t("reducedMotion.reduce") },
    ],
    [t],
  );
  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.title}>{t("reducedMotion.title")}</div>
        <div className={css.desc}>{t("reducedMotion.description")}</div>
      </div>
      <SegmentedControl
        id="settings-reduced-motion"
        value={reducedMotion}
        options={options}
        label={t("reducedMotion.ariaLabel")}
        onChange={setReducedMotion}
      />
    </div>
  );
}
