/** Primary sidebar action that opens the Roles gallery at the end of the navigation group. */
import type { ReactNode } from "react";
import { UserMultiple02Icon } from "@hugeicons/core-free-icons";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";

/** The id shared by the Roles sidebar entry and its badge gallery panel. */
export const ROLES_PANEL_ID = "codexhost-roles" as MainPanelId;

export interface RolesActionFace {
  openRoles: () => void;
  closeRoles?: (() => void) | undefined;
}

export function RolesAction({
  size,
  renderAction,
  usePanelInfo,
  openRoles,
  closeRoles,
  t,
}: PropsRuntime<"sidebar.primary.action"> &
  PropsLocale<"codexhostRoles"> &
  RolesActionFace): ReactNode {
  const active = usePanelInfo((info) => info.activePanelId === ROLES_PANEL_ID);
  return renderAction({
    label: t("panel"),
    active,
    onClick: active && closeRoles !== undefined ? closeRoles : openRoles,
    icon: <UiIcon icon={UserMultiple02Icon} size={size <= 16 ? 16 : 17} />,
  });
}
