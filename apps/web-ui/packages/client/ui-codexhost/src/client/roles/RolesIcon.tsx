/** Primary sidebar action that opens the Roles gallery at the end of the navigation group. */
import type { ReactNode } from "react";
import { IconAgentPresetOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import { ROLES_PANEL_ID } from "../index.ts";

export interface RolesActionFace {
  openRoles: () => void;
}

export function RolesAction({
  size,
  renderAction,
  usePanelInfo,
  openRoles,
  t,
}: PropsRuntime<"sidebar.primary.action"> &
  PropsLocale<"codexhostRoles"> &
  RolesActionFace): ReactNode {
  const active = usePanelInfo((info) => info.activePanelId === ROLES_PANEL_ID);
  return renderAction({
    label: t("panel"),
    active,
    onClick: openRoles,
    icon: <IconAgentPresetOutlineRegular size={size} />,
  });
}
