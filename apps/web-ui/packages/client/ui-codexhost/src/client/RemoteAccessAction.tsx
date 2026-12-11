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
    icon: (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="6" y="2.5" width="12" height="19" rx="3.5" />
        <path d="M10.25 5.5h3.5M10.75 18.5h2.5" />
      </svg>
    ),
  });
}
