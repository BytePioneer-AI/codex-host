/** Host default for new conversations that do not select a project. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type TransitionEvent,
} from "react";
import {
  Button,
  IconFolderOpenOutlineRegular,
  SettingsRow,
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";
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
  const [browserPhase, setBrowserPhase] = useState<"closed" | "entering" | "open" | "closing">(
    "closed",
  );
  const browserWrapRef = useRef<HTMLDivElement>(null);
  const prevBrowserOpenRef = useRef(false);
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
  const browserOpen = browsing && settings !== null;

  useLayoutEffect(() => {
    const wasOpen = prevBrowserOpenRef.current;
    prevBrowserOpenRef.current = browserOpen;
    if (browserOpen === wasOpen) return;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (browserOpen) {
      setBrowserPhase(reduced ? "open" : "entering");
    } else {
      setBrowserPhase(reduced ? "closed" : "closing");
    }
  }, [browserOpen]);

  useEffect(() => {
    if (browserPhase === "entering") {
      let inner = 0;
      const outer = requestAnimationFrame(() => {
        browserWrapRef.current?.getBoundingClientRect();
        inner = requestAnimationFrame(() => {
          setBrowserPhase("open");
        });
      });
      return () => {
        cancelAnimationFrame(outer);
        cancelAnimationFrame(inner);
      };
    }
    if (browserPhase === "closing") {
      const timer = window.setTimeout(() => {
        setBrowserPhase("closed");
      }, 240);
      return () => {
        window.clearTimeout(timer);
      };
    }
    return undefined;
  }, [browserPhase]);

  const handleBrowserTransitionEnd = (event: TransitionEvent<HTMLDivElement>): void => {
    if (
      browserPhase === "closing" &&
      event.target === event.currentTarget &&
      event.propertyName === "grid-template-rows"
    ) {
      setBrowserPhase("closed");
    }
  };

  const expanded =
    browserPhase !== "closed" && settings !== null ? (
      <div
        ref={browserWrapRef}
        className={css.browserWrap}
        data-phase={browserPhase}
        aria-hidden={browserPhase === "closing" || undefined}
        onTransitionEnd={handleBrowserTransitionEnd}
      >
        <div className={css.browserInner}>
          <div className={css.browser}>
            <WorkspaceDirectoryBrowser
              hostKey="projectless-workspace-root"
              initialPath={settings.root ?? undefined}
              disabled={saving || browserPhase === "closing"}
              listDirs={listDirs}
              createDir={createDir}
              onConfirmFolder={save}
              t={t}
            />
          </div>
        </div>
      </div>
    ) : undefined;

  return (
    <SettingsRow
      title={t("projectlessWorkspace.title")}
      description={t("projectlessWorkspace.description")}
      controlClassName={css.controlSlot}
      control={
        <div className={css.actions}>
          {settings === null && !loading ? (
            <button
              type="button"
              className={settingsControlStyles.button}
              disabled={saving}
              onClick={load}
            >
              {t("projectlessWorkspace.retry")}
            </button>
          ) : (
            <button
              type="button"
              className={settingsControlStyles.button}
              disabled={loading || saving}
              onClick={() => {
                setNotice("");
                setError("");
                setBrowsing((value) => !value);
              }}
            >
              <IconFolderOpenOutlineRegular size={14} />
              <span>
                {t(browsing ? "projectlessWorkspace.cancel" : "projectlessWorkspace.choose")}
              </span>
            </button>
          )}
          {!loading && !usingDefault && (
            <Button
              variant="ghost"
              size="sm"
              className={css.resetButton}
              disabled={saving}
              onClick={() => {
                save(null);
              }}
            >
              {t(saving ? "projectlessWorkspace.saving" : "projectlessWorkspace.reset")}
            </Button>
          )}
        </div>
      }
      expanded={expanded}
      expandedFlush
    >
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
    </SettingsRow>
  );
}
