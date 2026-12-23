/** Primary sidebar action that opens the Schedules page and surfaces active / auto-paused badges. */
import { useSyncExternalStore, type ReactNode } from "react";
import { CalendarClock } from "lucide-react";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import type { SchedulesStore } from "./store.ts";
import css from "./SchedulesAction.module.css";

/** Main panel ID shared by the sidebar entry, command palette, and Schedules page (avoids legacy "schedules"). */
export const SCHEDULES_PANEL_ID = "codexhost-schedules" as MainPanelId;

export interface SchedulesActionFace {
  readonly schedulesStore: SchedulesStore;
  readonly openSchedules: () => void;
  readonly closeSchedules?: (() => void) | undefined;
}

export function SchedulesAction({
  size,
  renderAction,
  usePanelInfo,
  schedulesStore,
  openSchedules,
  closeSchedules,
  t,
}: PropsRuntime<"sidebar.primary.action"> &
  PropsLocale<"codexhostSchedules"> &
  SchedulesActionFace): ReactNode {
  const active = usePanelInfo((info) => info.activePanelId === SCHEDULES_PANEL_ID);
  const { activeCount, autoPausedCount } = useSyncExternalStore(
    schedulesStore.store.subscribe,
    schedulesStore.store.getSnapshot,
  );
  const badgeTone = autoPausedCount > 0 ? "warn" : activeCount > 0 ? "active" : null;
  const labelText =
    activeCount > 0 && autoPausedCount === 0
      ? `${t("panel")} (${String(activeCount)})`
      : t("panel");

  return renderAction({
    label: labelText,
    active,
    onClick: active && closeSchedules !== undefined ? closeSchedules : openSchedules,
    icon: (
      <span className={css.icon}>
        <CalendarClock size={size <= 16 ? 16 : 17} strokeWidth={1.7} aria-hidden="true" />
        {badgeTone !== null && (
          <span
            className={badgeTone === "warn" ? `${css.dot} ${css.dotWarn}` : css.dot}
            aria-hidden="true"
          />
        )}
      </span>
    ),
  });
}
