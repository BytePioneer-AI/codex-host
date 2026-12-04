import { useState, type ReactNode } from "react";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { Toast } from "@deepseek-ai/dsh-client-ui-primitives";
import css from "./CodexDesktopRow.module.css";

/** Desktop shell bridge to the official Codex Desktop, injected on the live Web page only. */
export interface CodexDesktopBridge {
  isInstalled(): Promise<boolean>;
  open(): Promise<void>;
}

export interface CodexDesktopRowFace {
  bridge: CodexDesktopBridge;
}

export type CodexDesktopRowProps = PropsRuntime<"settings.general.item"> &
  PropsLocale<"codexhostImport"> &
  CodexDesktopRowFace;

declare global {
  interface Window {
    __codexhostCodexDesktop?: Partial<CodexDesktopBridge>;
  }
}

export function getCodexDesktopBridge(
  targetWindow: Window | undefined = typeof window === "undefined" ? undefined : window,
): CodexDesktopBridge | undefined {
  const candidate = targetWindow?.__codexhostCodexDesktop;
  return typeof candidate?.isInstalled === "function" && typeof candidate.open === "function"
    ? (candidate as CodexDesktopBridge)
    : undefined;
}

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
      <div className={css.row} data-codex-desktop-settings>
        <div className={css.rowText}>
          <div className={css.title}>{t("codexDesktop.title")}</div>
          <div className={css.desc}>{t("codexDesktop.description")}</div>
        </div>
        <div className={css.actions}>
          <button
            type="button"
            className={css.button}
            aria-busy={opening}
            disabled={opening}
            data-codex-desktop-open
            onClick={open}
          >
            {label}
          </button>
        </div>
      </div>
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
