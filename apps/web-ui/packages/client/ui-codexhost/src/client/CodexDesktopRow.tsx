import { useState, type ReactNode } from "react";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { SettingsRow, Toast, settingsControlStyles } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  getCodexDesktopBridge,
  type CodexDesktopBridge,
  type CodexDesktopRowFace,
} from "./codex-desktop-bridge.ts";
import css from "./CodexDesktopRow.module.css";

export { getCodexDesktopBridge, type CodexDesktopBridge, type CodexDesktopRowFace };

export type CodexDesktopRowProps = PropsRuntime<"settings.general.item"> &
  PropsLocale<"codexhostImport"> &
  CodexDesktopRowFace;

function failureDetail(error: unknown): string {
  if (typeof error === "string") return error;
  return error instanceof Error ? error.message : "";
}

/**
 * General Settings row that opens the official Codex Desktop from the CodexHost
 * desktop window, or brings it forward when it already runs. This window keeps its page.
 */
export function CodexDesktopRow({ bridge, t }: CodexDesktopRowProps): ReactNode {
  const [opening, setOpening] = useState(false);
  const [failure, setFailure] = useState<{ seq: number; text: string } | null>(null);

  const label = t(opening ? "codexDesktop.opening" : "codexDesktop.open");
  const open = (): void => {
    setOpening(true);
    bridge.open().then(
      () => {
        setOpening(false);
      },
      (error: unknown) => {
        setOpening(false);
        const text = t("codexDesktop.failed", { detail: failureDetail(error) }).trim();
        setFailure((previous) => ({ seq: (previous?.seq ?? 0) + 1, text }));
      },
    );
  };

  return (
    <>
      <SettingsRow
        title={t("codexDesktop.title")}
        description={t("codexDesktop.description")}
        data-codex-desktop-settings
        controlClassName={css.controlSlot}
        control={
          <button
            type="button"
            className={settingsControlStyles.button}
            aria-busy={opening}
            disabled={opening}
            data-codex-desktop-open
            onClick={open}
          >
            {label}
          </button>
        }
      />
      {failure ? (
        <Toast
          key={failure.seq}
          text={failure.text}
          holdMs={6000}
          onDone={() => {
            setFailure(null);
          }}
        />
      ) : null}
    </>
  );
}
