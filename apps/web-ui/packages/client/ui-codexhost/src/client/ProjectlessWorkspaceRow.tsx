/** Host default for new conversations that do not select a project. */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Button, IconFolderOpenOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type { UnifiedDirectoryListing } from "./create-workspace-model.ts";
import { extractErrorMessage } from "./create-workspace-model.ts";
import { projectlessWorkspaceApi } from "./api.ts";
import type { ProjectlessWorkspaceSettings } from "@codexhost/shared-contracts";
import { WorkspaceDirectoryBrowser } from "./WorkspaceDirectoryBrowser.tsx";
import css from "./ProjectlessWorkspaceRow.module.css";

export interface ProjectlessWorkspaceRowFace {
  readonly listDirs: (path?: string, signal?: AbortSignal) => Promise<UnifiedDirectoryListing>;
  readonly createDir: (parentPath: string, name: string) => Promise<string>;
}

export type ProjectlessWorkspaceRowProps = PropsRuntime<"settings.general.item"> &
  PropsLocale<"codexhostImport"> &
  InjectFace<ProjectlessWorkspaceRowFace>;

export function ProjectlessWorkspaceRow({
  listDirs,
  createDir,
  t,
}: ProjectlessWorkspaceRowProps): ReactNode {
  const [settings, setSettings] = useState<ProjectlessWorkspaceSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [browsing, setBrowsing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const loadAbort = useRef<AbortController | null>(null);
  const saveAbort = useRef<AbortController | null>(null);

  const load = useCallback(() => {
    loadAbort.current?.abort();
    const controller = new AbortController();
    loadAbort.current = controller;
    setLoading(true);
    setError("");
    projectlessWorkspaceApi.get(controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return;
        setSettings(value);
        setLoading(false);
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(t("projectlessWorkspace.loadFailed", { message: extractErrorMessage(cause) }));
        setLoading(false);
      },
    );
  }, [t]);

  useEffect(() => {
    load();
    return () => {
      loadAbort.current?.abort();
      saveAbort.current?.abort();
    };
  }, [load]);

  const save = (root: string | null): void => {
    saveAbort.current?.abort();
    const controller = new AbortController();
    saveAbort.current = controller;
    setSaving(true);
    setError("");
    setNotice("");
    projectlessWorkspaceApi.set(root, controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return;
        setSettings(value);
        setBrowsing(false);
        setSaving(false);
        setNotice(
          t(
            value.root === null ? "projectlessWorkspace.resetNotice" : "projectlessWorkspace.saved",
          ),
        );
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(t("projectlessWorkspace.saveFailed", { message: extractErrorMessage(cause) }));
        setSaving(false);
      },
    );
  };

  const effectiveRoot = settings === null ? "" : (settings.root ?? settings.defaultRoot);
  const usingDefault = settings !== null && settings.root === null;

  return (
    <div className={css.wrapper}>
      <div className={css.row}>
        <div className={css.text}>
          <div className={css.title}>{t("projectlessWorkspace.title")}</div>
          <div className={css.description}>{t("projectlessWorkspace.description")}</div>
          {(loading || settings !== null) && (
            <div className={css.pathLine}>
              {settings !== null && (
                <span className={css.source}>
                  {t(
                    usingDefault
                      ? "projectlessWorkspace.defaultLabel"
                      : "projectlessWorkspace.customLabel",
                  )}
                </span>
              )}
              {loading ? (
                <span role="status" className={css.muted}>
                  {t("projectlessWorkspace.loading")}
                </span>
              ) : (
                <span className={css.path} title={effectiveRoot}>
                  {effectiveRoot}
                </span>
              )}
            </div>
          )}
          {notice !== "" && (
            <div role="status" className={css.notice}>
              {notice}
            </div>
          )}
          {error !== "" && (
            <div role="alert" className={css.error}>
              {error}
            </div>
          )}
        </div>
        <div className={css.actions}>
          {settings === null && !loading ? (
            <Button variant="outline" size="sm" disabled={saving} onClick={load}>
              {t("projectlessWorkspace.retry")}
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              icon={<IconFolderOpenOutlineRegular />}
              disabled={loading || saving}
              onClick={() => {
                setNotice("");
                setError("");
                setBrowsing((value) => !value);
              }}
            >
              {t(browsing ? "projectlessWorkspace.cancel" : "projectlessWorkspace.choose")}
            </Button>
          )}
          {!loading && !usingDefault && (
            <Button
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => {
                save(null);
              }}
            >
              {t(saving ? "projectlessWorkspace.saving" : "projectlessWorkspace.reset")}
            </Button>
          )}
        </div>
      </div>
      {browsing && settings !== null && (
        <div className={css.browser}>
          <WorkspaceDirectoryBrowser
            hostKey="projectless-workspace-root"
            initialPath={settings.root ?? undefined}
            disabled={saving}
            listDirs={listDirs}
            createDir={createDir}
            onConfirmFolder={save}
            t={t}
          />
        </div>
      )}
    </div>
  );
}
