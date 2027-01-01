import { useState, type ReactNode } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconFolderOpenOutlineRegular,
  Toast,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import css from "./DocumentOpenWith.module.css";

export interface OpenFolderFace {
  readonly revealFolder: (path: string) => Promise<{ readonly ok: boolean }>;
}

/** Reveal the displayed directory or previewed file in its parent folder. */
export function OpenFolderButton({
  absolutePath,
  revealFolder,
  t,
}: PropsLocale<"codexhostImport"> & OpenFolderFace & { readonly absolutePath: string }): ReactNode {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const reveal = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const result = await revealFolder(absolutePath);
      setFailed(!result.ok);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Tooltip label={t("file.openFolder")} side="bottom" delayMs={500}>
        <button
          type="button"
          className={css.tool}
          aria-label={t("file.openFolder")}
          disabled={busy}
          onClick={() => void reveal()}
        >
          <IconFolderOpenOutlineRegular />
        </button>
      </Tooltip>
      {failed && <Toast text={t("file.openFolder.failed")} onDone={() => setFailed(false)} />}
    </>
  );
}
