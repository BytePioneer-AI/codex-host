/** General Settings row launching the Sidebar Browser cookie import & management modal. */
import { useId, useState } from "react";
import type { ReactNode } from "react";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, SettingsRow } from "@deepseek-ai/dsh-client-ui-primitives";
import type { SidebarBrowserCookieImportBridge } from "../tauri/bridge.ts";
import { CookieImportModal } from "../view/CookieImportModal.tsx";

export interface BrowserSignInsRowInjected {
  readonly bridge: SidebarBrowserCookieImportBridge;
}

export type BrowserSignInsRowProps = PropsRuntime<"settings.general.item"> &
  PropsLocale<"sidebarBrowser"> &
  InjectFace<BrowserSignInsRowInjected>;

export function BrowserSignInsRow({ bridge, t }: BrowserSignInsRowProps): ReactNode {
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const descriptionId = useId();

  return (
    <>
      <SettingsRow
        title={t("settings.signIns.title")}
        titleId={titleId}
        description={t("settings.signIns.description")}
        descriptionId={descriptionId}
        control={
          <Button
            variant="tinted"
            size="sm"
            aria-describedby={descriptionId}
            onClick={() => {
              setOpen(true);
            }}
          >
            {t("settings.signIns.action")}
          </Button>
        }
      />
      <CookieImportModal
        open={open}
        onClose={() => {
          setOpen(false);
        }}
        bridge={bridge}
        t={t}
      />
    </>
  );
}
