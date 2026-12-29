import { MonitorSmartphoneIcon } from "@solar-icons/react/linear";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";

export interface RemoteAccessActionFace {
  openSection: (id: string) => void;
}

/** Discovery shortcut registered only for local sessions; Settings retains remote guidance. */
export function RemoteAccessAction({
  size,
  renderAction,
  openSection,
  t,
}: PropsRuntime<"sidebar.primary.action"> &
  PropsLocale<"codexhostImport"> &
  RemoteAccessActionFace) {
  return renderAction({
    label: t("remoteAccess"),
    onClick: () => openSection("codexhost-connect-devices"),
    icon: <UiIcon icon={MonitorSmartphoneIcon} size={size <= 16 ? 16 : 17} />,
  });
}
