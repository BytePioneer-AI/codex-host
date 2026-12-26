import { useEffect, useState } from "react";
import { Copy01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import type { WebProjectLink } from "@codexhost/shared-contracts";
import {
  Button,
  SettingsRow,
  UiIcon,
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { useConnectDevicesAdapter } from "./connect-devices-host-adapter.ts";
import css from "./ConnectDevicesSection.module.css";

export function ProjectLinkRow({
  link,
  t,
  busy,
  canCopy,
  run,
  onRevoke,
}: PropsLocale<"codexhostImport"> & {
  link: WebProjectLink;
  busy: boolean;
  canCopy: boolean;
  run: (action: () => Promise<void>) => Promise<void>;
  onRevoke: () => void;
}) {
  const adapter = useConnectDevicesAdapter();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    const { url } = await adapter.accessToken.projectLink(link.workspaceId, link.id);
    await adapter.copyText(url);
    setCopied(true);
  };
  return (
    <SettingsRow
      title={link.title}
      description={
        <span className={css.tabular}>
          {link.lastConnectedAt === null
            ? t("connectDevices.projectNeverConnected")
            : t("connectDevices.projectLastConnected", {
                time: new Date(link.lastConnectedAt).toLocaleString(),
                ip: link.lastIp ?? t("connectDevices.projectIpUnknown"),
              })}
        </span>
      }
      control={
        <>
          <Button
            variant="tinted"
            className={settingsControlStyles.tintedAction}
            disabled={busy || !canCopy}
            onClick={() => void run(copy)}
          >
            <UiIcon icon={copied ? Tick02Icon : Copy01Icon} size={14} />
            {t(copied ? "connectDevices.copied" : "connectDevices.projectCopy")}
          </Button>
          <Button
            variant="outline"
            className={`${css.inlineAction} ${css.dangerOutline}`}
            disabled={busy}
            onClick={onRevoke}
          >
            {t("connectDevices.projectRevoke")}
          </Button>
        </>
      }
    />
  );
}
