/** Appearance → Sidebar and sessions row for toggling global sidebar navigation entries. */
import type { ReactNode } from "react";
import { Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type { SidebarNavigationEntry, SidebarPanelMetadata } from "./contract/slots.ts";
import css from "./NavigationVisibilityRow.module.css";

/** Injected reactive sources and toggle action for the Appearance settings row. */
export interface NavigationVisibilityRowInjected {
  setEntryVisible: (id: string, visible: boolean) => void;
  hooks: {
    panels: ObservableSnapshot<readonly SidebarPanelMetadata[]>;
    primaryActions: ObservableSnapshot<readonly SidebarNavigationEntry[]>;
    hiddenEntries: ObservableSnapshot<ReadonlySet<string>>;
  };
}

/**
 * Render per-entry visibility switches for all registered global sidebar
 * navigation entries inside Appearance → Sidebar and sessions.
 */
export function NavigationVisibilityRow({
  usePanels,
  usePrimaryActions,
  useHiddenEntries,
  setEntryVisible,
  t,
}: PropsRuntime<"settings.general.item"> &
  PropsLocale<"sidebar"> &
  InjectFace<NavigationVisibilityRowInjected>): ReactNode {
  const panels = usePanels((snapshot) => snapshot);
  const primaryActions = usePrimaryActions((snapshot) => snapshot);
  const hiddenEntries = useHiddenEntries((snapshot) => snapshot);
  const entries: readonly SidebarNavigationEntry[] = [...panels, ...primaryActions];

  if (entries.length === 0) return null;

  return (
    <div className={css.section}>
      <div className={css.header}>
        <div className={css.title}>{t("panels.settings.title")}</div>
        <div className={css.description}>{t("panels.settings.description")}</div>
      </div>
      <div className={css.list} role="group" aria-label={t("panels.settings.title")}>
        {entries.map(({ id, label }) => {
          const visible = !hiddenEntries.has(id);
          return (
            <div className={css.entry} key={id}>
              <span className={css.entryLabel}>{label}</span>
              <Switch
                checked={visible}
                label={label}
                onChange={(next) => {
                  setEntryVisible(id, next);
                }}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
