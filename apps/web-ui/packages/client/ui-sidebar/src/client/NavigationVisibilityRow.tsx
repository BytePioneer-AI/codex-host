/** Appearance → Sidebar and sessions row for toggling global sidebar navigation entries. */
import type { ReactNode } from "react";
import { IconCheckOutlineMedium } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type { SidebarNavigationEntry, SidebarPanelMetadata } from "./contract/slots.ts";
import css from "./NavigationVisibilityRow.module.css";

/** Injected reactive sources and toggle actions for the Appearance settings row. */
export interface NavigationVisibilityRowInjected {
  setEntryVisible: (id: string, visible: boolean) => void;
  resetEntries: () => void;
  hooks: {
    panels: ObservableSnapshot<readonly SidebarPanelMetadata[]>;
    primaryActions: ObservableSnapshot<readonly SidebarNavigationEntry[]>;
    hiddenEntries: ObservableSnapshot<ReadonlySet<string>>;
  };
}

function UncheckedGlyph() {
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="4.75" stroke="currentColor" strokeWidth="1.25" />
    </svg>
  );
}

/**
 * Render compact multi-select toggle pills for all registered global sidebar
 * navigation entries inside Appearance → Sidebar and sessions.
 */
export function NavigationVisibilityRow({
  usePanels,
  usePrimaryActions,
  useHiddenEntries,
  setEntryVisible,
  resetEntries,
  t,
}: PropsRuntime<"settings.general.item"> &
  PropsLocale<"sidebar"> &
  InjectFace<NavigationVisibilityRowInjected>): ReactNode {
  const panels = usePanels((snapshot) => snapshot);
  const primaryActions = usePrimaryActions((snapshot) => snapshot);
  const hiddenEntries = useHiddenEntries((snapshot) => snapshot);
  const entries: readonly SidebarNavigationEntry[] = [...panels, ...primaryActions];

  if (entries.length === 0) return null;

  const hasHidden = entries.some(({ id }) => hiddenEntries.has(id));

  return (
    <div className={css.section}>
      <div className={css.header}>
        <div className={css.headerText}>
          <div className={css.title}>{t("panels.settings.title")}</div>
          <div className={css.description}>{t("panels.settings.description")}</div>
        </div>
        {hasHidden && (
          <button type="button" className={css.resetButton} onClick={resetEntries}>
            {t("panels.settings.reset")}
          </button>
        )}
      </div>
      <div className={css.pills} role="group" aria-label={t("panels.settings.title")}>
        {entries.map(({ id, label }) => {
          const visible = !hiddenEntries.has(id);
          return (
            <button
              key={id}
              type="button"
              className={css.pill}
              aria-pressed={visible}
              onClick={() => {
                setEntryVisible(id, !visible);
              }}
            >
              <span className={css.pillIcon} aria-hidden="true">
                {visible ? <IconCheckOutlineMedium size={13} /> : <UncheckedGlyph />}
              </span>
              <span className={css.pillLabel}>{label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
