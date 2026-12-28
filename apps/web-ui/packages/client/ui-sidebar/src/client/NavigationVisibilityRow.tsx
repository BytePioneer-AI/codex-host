/** Appearance → Sidebar and sessions controls for global navigation entries. */
import { lazy, Suspense, type ReactNode } from "react";
import { SettingsRow } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type { SidebarNavigationEntry, SidebarPanelMetadata } from "./contract/slots.ts";
import { orderedNavigation } from "./NavigationVisibility.tsx";
import css from "./NavigationVisibilityRow.module.css";

/** Injected reactive sources and toggle actions for the Appearance settings row. */
export interface NavigationVisibilityRowInjected {
  setEntryOrder: (ids: readonly string[]) => void;
  setEntryVisible: (id: string, visible: boolean) => void;
  resetEntries: () => void;
  hooks: {
    panels: ObservableSnapshot<readonly SidebarPanelMetadata[]>;
    primaryActions: ObservableSnapshot<readonly SidebarNavigationEntry[]>;
    entryOrder: ObservableSnapshot<readonly string[]>;
    hiddenEntries: ObservableSnapshot<ReadonlySet<string>>;
  };
}

// Keep drag-and-drop code out of the sidebar's startup path.
const NavigationEntryGrid = lazy(() => import("./NavigationEntryGrid.tsx"));

export function NavigationVisibilityRow({
  usePanels,
  usePrimaryActions,
  useHiddenEntries,
  useEntryOrder,
  setEntryOrder,
  setEntryVisible,
  resetEntries,
  t,
}: PropsRuntime<"settings.general.item"> &
  PropsLocale<"sidebar"> &
  InjectFace<NavigationVisibilityRowInjected>): ReactNode {
  const panels = usePanels((snapshot) => snapshot);
  const primaryActions = usePrimaryActions((snapshot) => snapshot);
  const hiddenEntries = useHiddenEntries((snapshot) => snapshot);
  const order = useEntryOrder((snapshot) => snapshot);
  const entries = orderedNavigation(panels, primaryActions, order);

  if (entries.length === 0) return null;

  const customized = hiddenEntries.size > 0 || order.length > 0;

  return (
    <SettingsRow
      title={t("panels.settings.title")}
      description={t("panels.settings.description")}
      layout="vertical"
      control={
        customized ? (
          <button type="button" className={css.resetButton} onClick={resetEntries}>
            {t("panels.settings.reset")}
          </button>
        ) : undefined
      }
    >
      <Suspense fallback={null}>
        <NavigationEntryGrid
          entries={entries}
          hidden={hiddenEntries}
          setEntryVisible={setEntryVisible}
          setEntryOrder={setEntryOrder}
          t={t}
        />
      </Suspense>
    </SettingsRow>
  );
}
