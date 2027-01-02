import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button, Modal } from "@deepseek-ai/dsh-client-ui-primitives";
import type { WorkspaceId, WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { abbreviateHomePath } from "@deepseek-ai/dsh-util-workspace-path";
import type { WorkspaceBrowserProps } from "../contract/slots.ts";
import {
  hasCustomWorkspaceTitle,
  hasWorkspaceRenameConflict,
  resolveWorkspaceRenameTitle,
  type WorkspaceRenameTarget,
} from "./workspace-rename.ts";
import css from "./WorkspaceBrowser.module.css";

export interface WorkspaceRenameDialogProps {
  readonly target: WorkspaceRenameTarget | null;
  readonly workspaces: readonly WorkspaceView[];
  readonly home?: string | undefined;
  readonly renameWorkspace: (workspaceId: WorkspaceId, title: string) => Promise<unknown>;
  readonly onClose: () => void;
  readonly t: WorkspaceBrowserProps["t"];
}

export function WorkspaceRenameDialog({
  target,
  workspaces,
  home,
  renameWorkspace,
  onClose,
  t,
}: WorkspaceRenameDialogProps): ReactNode {
  const inputId = useId();
  const pathId = useId();
  const errorId = useId();
  const submitErrorId = useId();
  const composingRef = useRef(false);
  const [draft, setDraft] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (target !== null) {
      setDraft(target.displayTitle);
      setError(null);
    }
  }, [target]);

  const trimmed = draft.trim();
  const resolvedTitle = target === null ? "" : resolveWorkspaceRenameTitle(draft, target);
  const duplicate =
    target !== null &&
    trimmed !== "" &&
    hasWorkspaceRenameConflict(workspaces, target, trimmed, resolvedTitle);
  const blocked =
    renaming ||
    trimmed === "" ||
    target === null ||
    resolvedTitle === target.storedTitle ||
    duplicate;
  const canRestoreDefault =
    target !== null && hasCustomWorkspaceTitle(target.storedTitle, target.path);

  const close = () => {
    if (renaming) return;
    setError(null);
    onClose();
  };

  const submit = (workspaceId: WorkspaceId, nextTitle: string) => {
    setRenaming(true);
    setError(null);
    renameWorkspace(workspaceId, nextTitle)
      .then(() => {
        setRenaming(false);
        onClose();
      })
      .catch((reason: unknown) => {
        setRenaming(false);
        setError(reason instanceof Error ? reason.message : String(reason));
      });
  };

  const confirm = () => {
    if (blocked || target === null) return;
    submit(target.workspaceId, resolvedTitle);
  };

  const restoreDefault = () => {
    if (renaming || !canRestoreDefault || target === null) return;
    submit(target.workspaceId, target.defaultStoredTitle);
  };

  return (
    <Modal
      open={target !== null}
      dismissible={!renaming}
      onClose={close}
      closeLabel={t("close")}
      title={t("rename.workspace.title")}
      description={t("rename.workspace.desc")}
      footer={
        <>
          {canRestoreDefault && (
            <Button
              variant="outline"
              className={css.renameResetButton}
              disabled={renaming}
              onClick={restoreDefault}
            >
              {t("rename.workspace.restoreDefault")}
            </Button>
          )}
          <Button variant="outline" disabled={renaming} onClick={close}>
            {t("cancel")}
          </Button>
          <Button variant="primary" disabled={blocked} onClick={confirm}>
            {t("rename")}
          </Button>
        </>
      }
    >
      <label className={css.renameFieldLabel} htmlFor={inputId}>
        {t("field.workspaceName")}
      </label>
      <input
        id={inputId}
        className={css.renameInput}
        value={draft}
        placeholder={target?.defaultDisplayTitle || undefined}
        aria-invalid={duplicate || error !== null ? "true" : undefined}
        aria-describedby={
          [
            target?.path ? pathId : undefined,
            duplicate ? errorId : undefined,
            error !== null ? submitErrorId : undefined,
          ]
            .filter(Boolean)
            .join(" ") || undefined
        }
        data-modal-autofocus
        disabled={renaming}
        onFocus={(e) => {
          e.target.select();
        }}
        onChange={(e) => {
          setDraft(e.target.value);
          setError(null);
        }}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            if (
              e.nativeEvent.isComposing ||
              e.nativeEvent.keyCode === 229 ||
              composingRef.current
            ) {
              return;
            }
            confirm();
          }
        }}
      />
      {target?.path !== undefined && target.path !== "" && (
        <div id={pathId} className={css.renamePathRow}>
          <span className={css.renamePathLabel}>{t("rename.workspace.pathLabel")}</span>
          <span className={css.renamePathValue} title={target.path}>
            {abbreviateHomePath(target.path, home)}
          </span>
        </div>
      )}
      {duplicate && (
        <div id={errorId} className={css.renameError} role="alert">
          {t("conflict.named", { name: trimmed })}
        </div>
      )}
      {error !== null && (
        <div id={submitErrorId} className={css.renameError} role="alert">
          {error}
        </div>
      )}
    </Modal>
  );
}
