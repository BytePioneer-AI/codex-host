/** Primary sidebar action that opens the Schedules page. */
import type { ReactNode } from "react";
import { ClockCircleIcon } from "@solar-icons/react/linear";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";

/** Main panel ID shared by the sidebar entry, command palette, and Schedules page (avoids legacy "schedules"). */
export const SCHEDULES_PANEL_ID = "codexhost-schedules" as MainPanelId;

export interface SchedulesActionFace {
  readonly openSchedules: () => void;
  readonly closeSchedules?: (() => void) | undefined;
}

export function SchedulesAction({
  size,
  renderAction,
  usePanelInfo,
  openSchedules,
  closeSchedules,
  t,
}: PropsRuntime<"sidebar.primary.action"> &
  PropsLocale<"codexhostSchedules"> &
  SchedulesActionFace): ReactNode {
  const active = usePanelInfo((info) => info.activePanelId === SCHEDULES_PANEL_ID);

  return renderAction({
    label: t("panel"),
    active,
    onClick: active && closeSchedules !== undefined ? closeSchedules : openSchedules,
    icon: <UiIcon icon={ClockCircleIcon} size={size <= 16 ? 16 : 17} />,
  });
}
