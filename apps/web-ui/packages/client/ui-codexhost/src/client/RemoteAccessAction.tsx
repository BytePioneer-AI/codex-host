import { Smartphone } from "lucide-react";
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
    icon: <Smartphone size={size <= 16 ? 16 : 17} strokeWidth={1.85} aria-hidden="true" />,
  });
}
