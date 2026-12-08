/**
 * Shared inline directory browser for both local (`directoryPicker/*`) and
 * remote peer (`codexhost/remote-peers/listDirs` / `createDir`) folder selection.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  Button,
  IconChevronRightOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  IconFolderCloseRegular,
  IconLoadingOutlineRegular,
  IconPlusOutlineRegular,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import { HomeIcon } from "./RemoteHostIcon.tsx";
import { buildBreadcrumbs } from "./remote-workspace-paths.ts";
import {
  extractErrorMessage,
  type UnifiedDirectoryEntry,
  type UnifiedDirectoryListing,
} from "./create-workspace-model.ts";
import css from "./RemoteWorkspaceDialog.module.css";

export interface WorkspaceDirectoryBrowserProps {
  /** Stable key identifying the active host (`"local"` or peerId); resets browsing when changed. */
  readonly hostKey: string;
  /** Initial directory path to open (e.g. previously selected folder when clicking Change). */
  readonly initialPath?: string;
  /** Fallback home directory hint before the first listing resolves. */
  readonly fallbackHomeDir?: string;
  /** Whether parent submission is in flight. */
  readonly disabled: boolean;
  /** List directories at `path` (undefined = host home directory). */
  readonly listDirs: (path?: string, signal?: AbortSignal) => Promise<UnifiedDirectoryListing>;
  /** Create a new folder inside `parentPath`, returning the created absolute path. */
  readonly createDir: (parentPath: string, name: string) => Promise<string>;
  /** Called whenever the active candidate path changes so the parent can enable submit directly. */
  readonly onCandidatePathChange?: (path: string) => void;
  /** Called when the user confirms a folder to return to the compact summary card. */
  readonly onConfirmFolder: (path: string) => void;
  readonly t: TranslateNS<"codexhostImport">;
}

export function WorkspaceDirectoryBrowser({
  hostKey,
  initialPath,
  fallbackHomeDir,
  disabled,
  listDirs,
  createDir,
  onCandidatePathChange,
  onConfirmFolder,
  t,
}: WorkspaceDirectoryBrowserProps): ReactNode {
  const [listing, setListing] = useState<UnifiedDirectoryListing | null>(null);
  const [selectedEntry, setSelectedEntry] = useState<UnifiedDirectoryEntry | null>(null);
  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState("");
  const [dirsLoading, setDirsLoading] = useState(false);
  const [dirsError, setDirsError] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);

  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [createFolderBusy, setCreateFolderBusy] = useState(false);
  const [createFolderError, setCreateFolderError] = useState<string | null>(null);

  const listSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const pathComposingRef = useRef(false);
  const folderComposingRef = useRef(false);
  const pathInputId = useId();
  const newFolderInputId = useId();

  const loadDirectory = useCallback(
    async (path?: string): Promise<void> => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++listSeqRef.current;
      setDirsLoading(true);
      setDirsError(null);
      setSelectedEntry(null);
      try {
        const result = await listDirs(path, controller.signal);
        if (controller.signal.aborted || seq !== listSeqRef.current) return;
        setListing(result);
        setPathDraft(result.path);
      } catch (cause: unknown) {
        if (controller.signal.aborted || seq !== listSeqRef.current) return;
        setDirsError(extractErrorMessage(cause));
      } finally {
        if (seq === listSeqRef.current) setDirsLoading(false);
      }
    },
    [listDirs],
  );

  useEffect(() => {
    setListing(null);
    setSelectedEntry(null);
    setEditingPath(false);
    setPathDraft(initialPath ?? "");
    setDirsError(null);
    setCreatingFolder(false);
    setNewFolderName("");
    setCreateFolderError(null);
    setShowHidden(false);
    void loadDirectory(initialPath || undefined);
    return () => {
      abortRef.current?.abort();
      listSeqRef.current += 1;
    };
  }, [hostKey, initialPath, loadDirectory]);

  const currentPath = listing?.path ?? "";
  const parentPath = listing?.parentPath ?? null;
  const homeDir = listing?.homeDir ?? fallbackHomeDir;
  const breadcrumbs = useMemo(() => buildBreadcrumbs(currentPath, homeDir), [currentPath, homeDir]);

  const hasHiddenEntries = useMemo(
    () => (listing?.entries ?? []).some((entry) => entry.hidden === true),
    [listing?.entries],
  );
  const visibleEntries = useMemo(
    () => (listing?.entries ?? []).filter((entry) => showHidden || entry.hidden !== true),
    [listing?.entries, showHidden],
  );

  const candidatePath = selectedEntry?.path ?? currentPath;
  useEffect(() => {
    onCandidatePathChange?.(candidatePath);
  }, [candidatePath, onCandidatePathChange]);

  const busy = disabled || createFolderBusy;

  const handlePathSubmit = (event: FormEvent): void => {
    event.preventDefault();
    if (dirsLoading || busy) return;
    const target = pathDraft.trim();
    setEditingPath(false);
    if (!target || target === currentPath) {
      setPathDraft(currentPath);
      return;
    }
    void loadDirectory(target);
  };

  const handlePathKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (
      event.key === "Enter" &&
      (pathComposingRef.current || event.nativeEvent.isComposing || event.keyCode === 229)
    ) {
      event.preventDefault();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setEditingPath(false);
      setPathDraft(currentPath);
    }
  };

  const handleCreateFolder = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!currentPath || busy) return;
    const trimmed = newFolderName.trim();
    if (!trimmed) {
      setCreateFolderError(t("remoteWorkspace.error.folderNameRequired"));
      return;
    }
    setCreateFolderBusy(true);
    setCreateFolderError(null);
    try {
      const createdPath = await createDir(currentPath, trimmed);
      setCreatingFolder(false);
      setNewFolderName("");
      await loadDirectory(createdPath);
    } catch (cause: unknown) {
      setCreateFolderError(extractErrorMessage(cause));
    } finally {
      setCreateFolderBusy(false);
    }
  };

  const handleNewFolderKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (
      event.key === "Enter" &&
      (folderComposingRef.current || event.nativeEvent.isComposing || event.keyCode === 229)
    ) {
      event.preventDefault();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setCreatingFolder(false);
      setNewFolderName("");
      setCreateFolderError(null);
    }
  };

  const confirmLabel =
    selectedEntry !== null
      ? t("createWorkspace.selectFolderNamed", { name: selectedEntry.name })
      : t("createWorkspace.selectCurrentFolder");

  return (
    <div className={css.inlineBrowser}>
      <div className={css.pathBar}>
        {editingPath ? (
          <form className={css.pathEditForm} onSubmit={handlePathSubmit}>
            <label htmlFor={pathInputId} className={css.srOnly}>
              {t("remoteWorkspace.pathLabel")}
            </label>
            <input
              id={pathInputId}
              className={css.pathInput}
              value={pathDraft}
              disabled={busy || dirsLoading}
              placeholder={t("createWorkspace.pathPlaceholder")}
              spellCheck={false}
              autoComplete="off"
              autoFocus
              onChange={(event) => setPathDraft(event.target.value)}
              onCompositionStart={() => {
                pathComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                pathComposingRef.current = false;
              }}
              onKeyDown={handlePathKeyDown}
            />
            <button
              type="button"
              className={css.pathIconBtn}
              aria-label={t("connectDevices.cancel")}
              onClick={() => {
                setEditingPath(false);
                setPathDraft(currentPath);
              }}
            >
              <IconCloseOutlineRegular size={12} />
            </button>
          </form>
        ) : (
          <>
            <Tooltip label={homeDir ?? t("remoteWorkspace.home")} side="top" delayMs={400}>
              <button
                type="button"
                className={clsx(
                  css.homeBtn,
                  breadcrumbs.inHome && breadcrumbs.segments.length === 0 && css.crumbCurrent,
                )}
                aria-label={t("remoteWorkspace.home")}
                disabled={busy || dirsLoading}
                onClick={() => {
                  void loadDirectory(homeDir);
                }}
              >
                <HomeIcon />
              </button>
            </Tooltip>
            <Tooltip label={t("remoteWorkspace.parentFolder")} side="top" delayMs={400}>
              <button
                type="button"
                className={css.pathIconBtn}
                aria-label={t("remoteWorkspace.parentFolder")}
                disabled={busy || dirsLoading || parentPath === null}
                onClick={() => {
                  if (parentPath !== null) void loadDirectory(parentPath);
                }}
              >
                <IconChevronUpOutlineRegular size={14} />
              </button>
            </Tooltip>

            <div
              className={css.breadcrumbs}
              title={currentPath}
              onDoubleClick={() => {
                if (!busy && !dirsLoading) {
                  setPathDraft(currentPath);
                  setEditingPath(true);
                }
              }}
            >
              {!breadcrumbs.inHome && breadcrumbs.rootSegment !== null && (
                <button
                  type="button"
                  className={clsx(
                    css.crumbBtn,
                    breadcrumbs.segments.length === 0 && css.crumbCurrent,
                  )}
                  disabled={busy || dirsLoading}
                  onClick={() => {
                    if (breadcrumbs.rootSegment !== null) {
                      void loadDirectory(breadcrumbs.rootSegment.path);
                    }
                  }}
                >
                  {breadcrumbs.rootSegment.name}
                </button>
              )}
              {breadcrumbs.segments.map((segment, index) => {
                const isLast = index === breadcrumbs.segments.length - 1;
                return (
                  <span key={segment.path} className={css.crumbItem}>
                    <span className={css.crumbSep} aria-hidden="true">
                      /
                    </span>
                    <button
                      type="button"
                      className={clsx(css.crumbBtn, isLast && css.crumbCurrent)}
                      disabled={busy || dirsLoading}
                      onClick={() => {
                        if (!isLast) void loadDirectory(segment.path);
                      }}
                    >
                      {segment.name}
                    </button>
                  </span>
                );
              })}
            </div>

            <div className={css.pathActions}>
              <Tooltip label={t("remoteWorkspace.editPath")} side="top" delayMs={400}>
                <button
                  type="button"
                  className={css.pathIconBtn}
                  aria-label={t("remoteWorkspace.editPath")}
                  disabled={busy || dirsLoading}
                  onClick={() => {
                    setPathDraft(currentPath);
                    setEditingPath(true);
                  }}
                >
                  <IconEditOutlineRegular size={13} />
                </button>
              </Tooltip>
              <Tooltip label={t("remoteWorkspace.newFolder")} side="top" delayMs={400}>
                <button
                  type="button"
                  className={clsx(css.pathIconBtn, creatingFolder && css.pathIconBtnActive)}
                  aria-label={t("remoteWorkspace.newFolder")}
                  aria-pressed={creatingFolder}
                  disabled={busy || dirsLoading || !currentPath}
                  onClick={() => {
                    setCreatingFolder((prev) => !prev);
                    setCreateFolderError(null);
                    setNewFolderName("");
                  }}
                >
                  <IconPlusOutlineRegular size={14} />
                </button>
              </Tooltip>
            </div>
          </>
        )}
      </div>

      <div
        className={css.browserBox}
        role="listbox"
        aria-label={t("remoteWorkspace.dirListLabel")}
        onClick={(event) => {
          if (event.target === event.currentTarget) setSelectedEntry(null);
        }}
      >
        {creatingFolder && (
          <div className={css.inlineCreateWrap}>
            <form
              className={css.inlineCreateRow}
              onSubmit={(event) => void handleCreateFolder(event)}
            >
              <IconFolderCloseRegular size={15} className={css.folderIcon} />
              <label htmlFor={newFolderInputId} className={css.srOnly}>
                {t("remoteWorkspace.newFolderPlaceholder")}
              </label>
              <input
                id={newFolderInputId}
                className={css.inlineCreateInput}
                value={newFolderName}
                disabled={createFolderBusy}
                placeholder={t("remoteWorkspace.newFolderPlaceholder")}
                maxLength={255}
                autoFocus
                onChange={(event) => {
                  setNewFolderName(event.target.value);
                  setCreateFolderError(null);
                }}
                onCompositionStart={() => {
                  folderComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  folderComposingRef.current = false;
                }}
                onKeyDown={handleNewFolderKeyDown}
              />
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={createFolderBusy || !newFolderName.trim()}
                aria-busy={createFolderBusy}
              >
                {t(createFolderBusy ? "remoteWorkspace.creating" : "remoteWorkspace.create")}
              </Button>
              <button
                type="button"
                className={css.pathIconBtn}
                aria-label={t("connectDevices.cancel")}
                disabled={createFolderBusy}
                onClick={() => {
                  setCreatingFolder(false);
                  setNewFolderName("");
                  setCreateFolderError(null);
                }}
              >
                <IconCloseOutlineRegular size={12} />
              </button>
            </form>
            {createFolderError !== null && (
              <p className={css.inlineCreateError} role="alert">
                {createFolderError}
              </p>
            )}
          </div>
        )}

        {dirsLoading ? (
          <div className={css.centerState}>
            <span className={css.spinner}>
              <IconLoadingOutlineRegular size={15} />
            </span>
            <span>{t("remoteWorkspace.loadingDirs")}</span>
          </div>
        ) : dirsError !== null ? (
          <div className={css.centerState} role="alert">
            <p className={css.error}>{dirsError}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void loadDirectory(currentPath || initialPath || undefined)}
            >
              {t("remotePeers.retry")}
            </Button>
          </div>
        ) : listing !== null && visibleEntries.length === 0 ? (
          <div className={css.centerState}>
            <span className={css.emptyDirHint}>{t("remoteWorkspace.emptyDir")}</span>
          </div>
        ) : (
          <ul className={css.dirList}>
            {visibleEntries.map((entry) => {
              const selected = selectedEntry?.path === entry.path;
              return (
                <li key={entry.path} className={css.dirItem}>
                  <div className={clsx(css.dirRowWrap, selected && css.dirRowSelected)}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={css.dirRow}
                      disabled={busy}
                      onClick={() => {
                        setSelectedEntry((current) =>
                          current?.path === entry.path ? null : entry,
                        );
                      }}
                      onDoubleClick={() => {
                        void loadDirectory(entry.path);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void loadDirectory(entry.path);
                        }
                      }}
                    >
                      <IconFolderCloseRegular size={15} className={css.folderIcon} />
                      <span className={css.dirName}>{entry.name}</span>
                    </button>
                    <Tooltip label={t("createWorkspace.openFolder")} side="top" delayMs={400}>
                      <button
                        type="button"
                        className={css.dirEnterBtn}
                        aria-label={`${t("createWorkspace.openFolder")} ${entry.name}`}
                        disabled={busy}
                        onClick={() => {
                          void loadDirectory(entry.path);
                        }}
                      >
                        <IconChevronRightOutlineRegular size={13} />
                      </button>
                    </Tooltip>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className={css.browserFooter}>
        <div className={css.browserFooterMeta}>
          {hasHiddenEntries && (
            <button
              type="button"
              className={clsx(css.hiddenToggle, showHidden && css.hiddenToggleActive)}
              aria-pressed={showHidden}
              disabled={busy}
              onClick={() => setShowHidden((prev) => !prev)}
            >
              {t("createWorkspace.showHidden")}
            </button>
          )}
          {candidatePath !== "" && (
            <span className={css.candidatePath} title={candidatePath}>
              {candidatePath}
            </span>
          )}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={css.confirmFolderBtn}
          disabled={busy || dirsLoading || !candidatePath}
          onClick={() => {
            if (candidatePath) onConfirmFolder(candidatePath);
          }}
        >
          <span className={css.confirmFolderLabel}>{confirmLabel}</span>
        </Button>
      </div>
    </div>
  );
}
