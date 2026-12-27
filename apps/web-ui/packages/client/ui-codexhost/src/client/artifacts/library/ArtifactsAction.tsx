/** Primary sidebar action that opens the global Artifacts library main panel. */
import type { ReactNode } from "react";
import { Layers01Icon } from "@hugeicons/core-free-icons";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";

export const ARTIFACTS_PANEL_ID = "codexhost-artifacts" as MainPanelId;

export interface ArtifactsActionFace {
  readonly openArtifacts: () => void;
  readonly closeArtifacts?: (() => void) | undefined;
}

export function ArtifactsAction({
  size,
  renderAction,
  usePanelInfo,
  openArtifacts,
  closeArtifacts,
  t,
}: PropsRuntime<"sidebar.primary.action"> &
  PropsLocale<"codexhostArtifacts"> &
  ArtifactsActionFace): ReactNode {
  const active = usePanelInfo((info) => info.activePanelId === ARTIFACTS_PANEL_ID);

  return renderAction({
    label: t("panel"),
    active,
    onClick: active && closeArtifacts !== undefined ? closeArtifacts : openArtifacts,
    icon: <UiIcon icon={Layers01Icon} size={size <= 16 ? 16 : 17} />,
  });
}
