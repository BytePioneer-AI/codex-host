/**
 * Appearance preference row registered into the General section item slot:
 * title + three miniature UI preview cards (Light, Dark, System).
 * Selection follows the persisted preference, never the resolved active theme.
 */
import clsx from "clsx";
import { IconCheckOutlineMedium } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime, PropsStore } from "@deepseek-ai/dsh-client-ui-slots";
import type { ThemePreference } from "../theme-settings.ts";
import type { ThemeKey } from "./locales.ts";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type { createAppearanceRowStore } from "./settings-store.ts";
import css from "./AppearanceRow.module.css";

/** Injected business face: the preference write (t rides the standard locale seat). */
export interface AppearanceRowInjected {
  /** Switch the theme preference. */
  setTheme: (id: ThemePreference) => void;
}

/** Full component props: runtime share + store share + locale seat + injected face. */
export type AppearanceRowComponentProps = PropsRuntime<"settings.general.item"> &
  PropsStore<ReturnType<typeof createAppearanceRowStore>> &
  PropsLocale<"settings.theme"> &
  AppearanceRowInjected;

const OPTIONS: readonly { id: ThemePreference; labelKey: ThemeKey }[] = [
  { id: "light", labelKey: "appearance.light" },
  { id: "dark", labelKey: "appearance.dark" },
  { id: "system", labelKey: "appearance.system" },
];

function ThemePreview({ id }: { readonly id: ThemePreference }) {
  return (
    <span className={clsx(css.preview, css[`preview_${id}`])} aria-hidden="true">
      <span className={css.previewPane}>
        <span className={css.previewRail}>
          <span className={css.previewDot} />
          <span className={css.previewLineShort} />
          <span className={css.previewLineShort} />
        </span>
        <span className={css.previewBody}>
          <span className={css.previewBubble} />
          <span className={css.previewLine} />
          <span className={css.previewLineMuted} />
        </span>
      </span>
      {id === "system" && (
        <span className={css.previewSplitHalf}>
          <span className={css.previewPaneDark}>
            <span className={css.previewRail}>
              <span className={css.previewDot} />
              <span className={css.previewLineShort} />
              <span className={css.previewLineShort} />
            </span>
            <span className={css.previewBody}>
              <span className={css.previewBubble} />
              <span className={css.previewLine} />
              <span className={css.previewLineMuted} />
            </span>
          </span>
        </span>
      )}
    </span>
  );
}

/**
 * Render the Appearance row.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function AppearanceRow({ t, setTheme, useStore }: AppearanceRowComponentProps) {
  const preference = useStore((s) => s.preference);
  return (
    <div className={css.group}>
      <div className={css.title}>{t("appearance.title")}</div>
      <div className={css.cubeRow}>
        {OPTIONS.map(({ id, labelKey }) => {
          const selected = preference === id;
          return (
            <button
              key={id}
              type="button"
              className={clsx(css.themeCube, selected && css.selected)}
              aria-pressed={selected}
              onClick={() => {
                setTheme(id);
              }}
            >
              <span className={css.previewFrame}>
                <ThemePreview id={id} />
                {selected && (
                  <span className={css.selectedBadge} aria-hidden="true">
                    <IconCheckOutlineMedium size={10} />
                  </span>
                )}
              </span>
              <span className={css.label}>{t(labelKey)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
