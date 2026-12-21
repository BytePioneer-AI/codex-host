/** Right-side workspace file browser and in-app preview for Desktop Group Chats. */
import { useCallback, useState, useSyncExternalStore, type ReactNode } from "react";
import type { GroupRoom, GroupsReadWorkspaceFileResult } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { GroupOpenFileHandler } from "../groups/GroupMessageMarkdown.tsx";
import type { WorkspaceDrawerController, WorkspaceDrawerState } from "./workspace-drawer.ts";
import {
  parentWorkspacePath,
  workspaceBaseName,
  workspacePathSegments,
} from "./workspace-drawer.ts";
import css from "./DesktopSurfaces.module.css";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function FileList({
  state,
  drawer,
  t,
}: {
  readonly state: WorkspaceDrawerState;
  readonly drawer: WorkspaceDrawerController;
  readonly t: TranslateNS<"codexhostGroups">;
}): ReactNode {
  const segments = workspacePathSegments(state.directory);
  return (
    <div className={css.workspaceDrawerBody}>
      <nav className={css.workspaceDrawerCrumbs} aria-label={t("workspaceDrawer.breadcrumb")}>
        <button
          type="button"
          className={css.workspaceDrawerCrumb}
          aria-current={state.directory === "" ? "location" : undefined}
          onClick={() => void drawer.enterDirectory("")}
        >
          {t("workspaceDrawer.root")}
        </button>
        {segments.map((segment, index) => {
          const target = segments.slice(0, index + 1).join("/");
          return (
            <button
              key={target}
              type="button"
              className={css.workspaceDrawerCrumb}
              aria-current={target === state.directory ? "location" : undefined}
              onClick={() => void drawer.enterDirectory(target)}
            >
              {segment}
            </button>
          );
        })}
      </nav>
      <div className={css.workspaceDrawerList}>
        {parentWorkspacePath(state.directory) !== undefined && (
          <button
            type="button"
            className={css.workspaceDrawerRow}
            onClick={() => void drawer.goUp()}
          >
            <span className={css.workspaceDrawerEntryIcon} aria-hidden="true">
              ↑
            </span>
            <span className={css.workspaceDrawerEntryName}>{t("workspaceDrawer.parent")}</span>
          </button>
        )}
        {state.listing === "loading" && (
          <p className={css.workspaceDrawerNote}>{t("workspaceDrawer.loading")}</p>
        )}
        {state.listing === "error" && (
          <p role="alert" className={css.workspaceDrawerNote}>
            {t("workspaceDrawer.listFailed")} {state.listError}
          </p>
        )}
        {state.listing === "ready" && state.entries.length === 0 && (
          <p className={css.workspaceDrawerNote}>{t("workspaceDrawer.empty")}</p>
        )}
        <ul className={css.workspaceDrawerEntries}>
          {state.entries.map((entry) => (
            <li key={entry.name}>
              <button
                type="button"
                className={css.workspaceDrawerRow}
                title={entry.name}
                onClick={() => void drawer.openEntry(entry)}
              >
                <span className={css.workspaceDrawerEntryIcon} aria-hidden="true">
                  {entry.type === "directory" ? "📁" : "📄"}
                </span>
                <span className={css.workspaceDrawerEntryName}>{entry.name}</span>
                {entry.size !== undefined && (
                  <span className={css.workspaceDrawerEntrySize}>{formatSize(entry.size)}</span>
                )}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function Preview({
  state,
  drawer,
  room,
  openWithSystem,
  t,
}: {
  readonly state: WorkspaceDrawerState;
  readonly drawer: WorkspaceDrawerController;
  readonly room: GroupRoom;
  readonly openWithSystem: GroupOpenFileHandler;
  readonly t: TranslateNS<"codexhostGroups">;
}): ReactNode {
  const preview = state.preview;
  const [openError, setOpenError] = useState<string | null>(null);
  if (preview === null) return null;
  const name = workspaceBaseName(preview.path);
  const openExternally = (): void => {
    setOpenError(null);
    void openWithSystem(preview.path, { cwd: room.defaultCwd, external: true }).catch(
      (error: unknown) => setOpenError(error instanceof Error ? error.message : String(error)),
    );
  };
  const result: GroupsReadWorkspaceFileResult | undefined =
    preview.status === "ready" ? preview.result : undefined;
  return (
    <div className={css.workspaceDrawerBody}>
      <div className={css.workspaceDrawerPreviewBar}>
        <button
          type="button"
          className={css.workspaceDrawerButton}
          onClick={drawer.closePreview}
          title={t("workspaceDrawer.backToFiles")}
        >
          ← {t("workspaceDrawer.backToFiles")}
        </button>
        <span className={css.workspaceDrawerName} title={preview.path}>
          {name}
        </span>
      </div>
      <div className={css.workspaceDrawerPreview}>
        {preview.status === "loading" && (
          <p className={css.workspaceDrawerNote}>{t("workspaceDrawer.loading")}</p>
        )}
        {preview.status === "error" && (
          <p role="alert" className={css.workspaceDrawerNote}>
            {t("workspaceDrawer.previewFailed")} {preview.message}
          </p>
        )}
        {result?.kind === "text" && <pre className={css.workspaceDrawerText}>{result.text}</pre>}
        {result?.kind === "image" && (
          <img
            className={css.workspaceDrawerImage}
            src={`data:${result.mimeType};base64,${result.dataBase64}`}
            alt={name}
          />
        )}
        {result?.kind === "binary" && (
          <p className={css.workspaceDrawerNote}>{t("workspaceDrawer.binary")}</p>
        )}
        {result?.kind === "too-large" && (
          <p className={css.workspaceDrawerNote}>
            {t("workspaceDrawer.tooLarge")}{" "}
            {result.size !== undefined ? `(${formatSize(result.size)})` : ""}
          </p>
        )}
      </div>
      {(preview.status === "error" ||
        result?.kind === "binary" ||
        result?.kind === "too-large") && (
        <div className={css.workspaceDrawerFooter}>
          <button type="button" className={css.workspaceDrawerButton} onClick={openExternally}>
            {t("workspaceDrawer.openWithSystem")}
          </button>
        </div>
      )}
      {openError !== null && (
        <p role="alert" className={css.workspaceDrawerNote}>
          {t("workspaceDrawer.openFailed")} {openError}
        </p>
      )}
    </div>
  );
}

/**
 * Lists the room's `defaultCwd` and previews files the room may read, inside the injected
 * surface's own React tree; it never reaches into Codex Desktop's private DOM.
 */
export function DesktopGroupWorkspaceDrawer({
  drawer,
  room,
  openWithSystem,
  t,
}: {
  readonly drawer: WorkspaceDrawerController;
  readonly room: GroupRoom;
  readonly openWithSystem: GroupOpenFileHandler;
  readonly t: TranslateNS<"codexhostGroups">;
}): ReactNode {
  const subscribe = useCallback((fn: () => void) => drawer.store.subscribe(fn), [drawer]);
  const getSnapshot = useCallback(() => drawer.store.getSnapshot(), [drawer]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  return (
    <aside className={css.workspaceDrawer} aria-label={t("workspaceDrawer.title")}>
      <header className={css.workspaceDrawerHeader}>
        <span className={css.workspaceDrawerName} title={room.defaultCwd}>
          {workspaceBaseName(room.defaultCwd)}
        </span>
        <button
          type="button"
          className={css.workspaceDrawerButton}
          aria-label={t("workspaceDrawer.refresh")}
          title={t("workspaceDrawer.refresh")}
          onClick={() => void drawer.refresh()}
        >
          {t("workspaceDrawer.refresh")}
        </button>
        <button
          type="button"
          className={css.workspaceDrawerButton}
          aria-label={t("workspaceDrawer.close")}
          title={t("workspaceDrawer.close")}
          onClick={drawer.close}
        >
          ×
        </button>
      </header>
      {state.preview !== null ? (
        <Preview state={state} drawer={drawer} room={room} openWithSystem={openWithSystem} t={t} />
      ) : (
        <FileList state={state} drawer={drawer} t={t} />
      )}
    </aside>
  );
}
