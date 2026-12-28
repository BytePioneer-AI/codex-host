import { useEffect, useRef, useState } from "react";
import { Copy01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import type { WebProjectLink } from "@codexhost/shared-contracts";
import {
  Button,
  SettingsRow,
  UiIcon,
  settingsControlStyles,
  writeAsyncClipboard,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { copyText as defaultWebCopyText } from "./api.ts";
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
  const copySeqRef = useRef(0);
  const copyControllerRef = useRef<AbortController | null>(null);
  useEffect(() => {
    return () => {
      copySeqRef.current += 1;
      copyControllerRef.current?.abort();
      copyControllerRef.current = null;
    };
  }, []);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    const seq = (copySeqRef.current += 1);
    copyControllerRef.current?.abort();
    const controller = new AbortController();
    copyControllerRef.current = controller;

    try {
      if (adapter.copyText === defaultWebCopyText) {
        let fetchError: unknown;
        let hasFetchError = false;
        let fallbackError: unknown;
        let hasFallbackError = false;
        const result = await writeAsyncClipboard(
          () =>
            adapter.accessToken.projectLink(link.workspaceId, link.id).then(
              ({ url }) => url,
              (cause: unknown) => {
                hasFetchError = true;
                fetchError = cause;
                return undefined;
              },
            ),
          {
            signal: controller.signal,
            fallbackWrite: async (text) => {
              try {
                await adapter.copyText(text);
                return true;
              } catch (cause) {
                hasFallbackError = true;
                fallbackError = cause;
                return false;
              }
            },
          },
        );
        if (seq !== copySeqRef.current || result === "aborted") return;
        if (hasFetchError) throw fetchError;
        if (hasFallbackError) throw fallbackError;
        if (result !== "copied") throw new Error("Clipboard copy rejected");
      } else {
        const { url } = await adapter.accessToken.projectLink(link.workspaceId, link.id);
        if (seq !== copySeqRef.current) return;
        await adapter.copyText(url);
        if (seq !== copySeqRef.current) return;
      }
      setCopied(true);
    } finally {
      if (copyControllerRef.current === controller) {
        copyControllerRef.current = null;
      }
    }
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
