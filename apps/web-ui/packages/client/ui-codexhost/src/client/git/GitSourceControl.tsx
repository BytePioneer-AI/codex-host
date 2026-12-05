/** VS Code-style Source Control panel: commit composer, filter, staged & unstaged groups. */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import { FileTypeIcon, Tooltip, classifyFileType } from "@deepseek-ai/dsh-client-ui-primitives";
import type { GitBusyAction } from "./git-store.ts";
import {
  CheckIcon,
  ChevronDownIcon,
  ClearIcon,
  DiscardIcon,
  FlatViewIcon,
  FolderIcon,
  FolderOpenIcon,
  GitBranchIcon,
  GitEmptyIcon,
  SearchIcon,
  SparkleIcon,
  StageIcon,
  TreeViewIcon,
  UnstageIcon,
} from "./git-workbench-icons.tsx";
import type {
  GitDiffTarget,
  GitDiffTotals,
  GitFileEntry,
  GitFileStatus,
  GitFileViewMode,
  WebGitStatusResult,
} from "./git-workbench-types.ts";
import css from "./GitSourceControl.module.css";

export interface GitSourceControlProps {
  readonly status: WebGitStatusResult | undefined;
  readonly statusLoading: boolean;
  readonly statusError: string | undefined;
  readonly statusErrorCode: string | undefined;
  readonly selectedTarget: GitDiffTarget | undefined;
  readonly fileViewMode: GitFileViewMode;
  readonly busyAction: GitBusyAction | undefined;
  readonly t: TranslateNS<"codexhostGit">;
  readonly onFileViewModeChange: (mode: GitFileViewMode) => void;
  readonly onSelectFile: (scope: "staged" | "unstaged", entry: GitFileEntry) => void;
  readonly onStageFiles: (paths?: readonly string[]) => void;
  readonly onUnstageFiles: (paths?: readonly string[]) => void;
  readonly onDiscardFiles: (paths: readonly string[], includeUntracked: boolean) => void;
  readonly onCommit: (
    message: string,
    options?: { readonly amend?: boolean; readonly push?: boolean },
  ) => Promise<boolean>;
  readonly onDraftCommitMessageWithAi: () => void;
  readonly onRetry: () => void;
}

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform ?? "");
const COMMIT_SHORTCUT_LABEL = isMac ? "⌘↵" : "Ctrl+↵";
const MIN_COMMIT_TEXTAREA_HEIGHT = 32;
const MAX_COMMIT_TEXTAREA_HEIGHT = 112;

interface FileTreeDirNode {
  readonly kind: "dir";
  readonly path: string;
  readonly name: string;
  readonly children: FileTreeNode[];
}

interface FileTreeFileNode {
  readonly kind: "file";
  readonly name: string;
  readonly entry: GitFileEntry;
}

type FileTreeNode = FileTreeDirNode | FileTreeFileNode;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function splitDirAndName(filePath: string): { readonly dir: string; readonly name: string } {
  const index = filePath.lastIndexOf("/");
  if (index === -1) return { dir: "", name: filePath };
  return { dir: filePath.slice(0, index), name: filePath.slice(index + 1) };
}

function buildFileTree(entries: readonly GitFileEntry[]): readonly FileTreeNode[] {
  const rootChildren: FileTreeNode[] = [];
  const dirMap = new Map<string, FileTreeDirNode>();

  const ensureDir = (dirPath: string): FileTreeDirNode => {
    const existing = dirMap.get(dirPath);
    if (existing) return existing;
    const { dir: parentPath, name } = splitDirAndName(dirPath);
    const node: FileTreeDirNode = { kind: "dir", path: dirPath, name, children: [] };
    dirMap.set(dirPath, node);
    if (parentPath) {
      ensureDir(parentPath).children.push(node);
    } else {
      rootChildren.push(node);
    }
    return node;
  };

  for (const entry of entries) {
    const { dir, name } = splitDirAndName(entry.path);
    const fileNode: FileTreeFileNode = { kind: "file", name, entry };
    if (dir) {
      ensureDir(dir).children.push(fileNode);
    } else {
      rootChildren.push(fileNode);
    }
  }

  const compactAndSort = (nodes: FileTreeNode[]): FileTreeNode[] => {
    const mapped = nodes.map((node): FileTreeNode => {
      if (node.kind === "file") return node;
      let current: FileTreeDirNode = {
        ...node,
        children: compactAndSort(node.children),
      };
      // Compact single-child directory chains like `src/client/git`.
      while (current.children.length === 1 && current.children[0].kind === "dir") {
        const onlyChild = current.children[0];
        current = {
          kind: "dir",
          path: onlyChild.path,
          name: `${current.name}/${onlyChild.name}`,
          children: onlyChild.children,
        };
      }
      return current;
    });
    mapped.sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === "dir" ? -1 : 1;
      return collator.compare(left.name, right.name);
    });
    return mapped;
  };

  return compactAndSort(rootChildren);
}

function statusLetter(status: GitFileStatus): string {
  switch (status) {
    case "added":
      return "A";
    case "modified":
      return "M";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "copied":
      return "C";
    case "untracked":
      return "U";
    case "conflicted":
      return "!";
  }
}

function statusClassName(status: GitFileStatus): string {
  switch (status) {
    case "added":
    case "untracked":
      return css.badgeAdded;
    case "deleted":
      return css.badgeDeleted;
    case "renamed":
    case "copied":
      return css.badgeRenamed;
    case "conflicted":
      return css.badgeConflicted;
    case "modified":
    default:
      return css.badgeModified;
  }
}

function statusLabelKey(status: GitFileStatus) {
  switch (status) {
    case "added":
      return "status.added" as const;
    case "modified":
      return "status.modified" as const;
    case "deleted":
      return "status.deleted" as const;
    case "renamed":
      return "status.renamed" as const;
    case "copied":
      return "status.copied" as const;
    case "untracked":
      return "status.untracked" as const;
    case "conflicted":
      return "status.conflicted" as const;
  }
}

type PendingDiscard =
  | { readonly kind: "all"; readonly paths: readonly string[]; readonly includeUntracked: boolean }
  | { readonly kind: "file"; readonly path: string; readonly includeUntracked: boolean };

function renderIndentGuides(depth: number): ReactNode {
  if (depth <= 0) return null;
  const guides: ReactNode[] = [];
  for (let level = 0; level < depth; level++) {
    guides.push(
      <span
        key={level}
        className={css.indentGuide}
        style={{ left: `${14 + level * 14}px` }}
        aria-hidden="true"
      />,
    );
  }
  return guides;
}

export function GitSourceControl({
  status,
  statusLoading,
  statusError,
  statusErrorCode,
  selectedTarget,
  fileViewMode,
  busyAction,
  t,
  onFileViewModeChange,
  onSelectFile,
  onStageFiles,
  onUnstageFiles,
  onDiscardFiles,
  onCommit,
  onDraftCommitMessageWithAi,
  onRetry,
}: GitSourceControlProps): ReactNode {
  const [message, setMessage] = useState("");
  const [filterQuery, setFilterQuery] = useState("");
  const [commitMenuOpen, setCommitMenuOpen] = useState(false);
  const [stagedOpen, setStagedOpen] = useState(true);
  const [changesOpen, setChangesOpen] = useState(true);
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingDiscard, setPendingDiscard] = useState<PendingDiscard | null>(null);
  const commitMenuRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.max(
      MIN_COMMIT_TEXTAREA_HEIGHT,
      Math.min(MAX_COMMIT_TEXTAREA_HEIGHT, el.scrollHeight),
    );
    el.style.height = `${nextHeight}px`;
  }, [message]);

  useEffect(() => {
    if (!commitMenuOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && commitMenuRef.current?.contains(event.target)) return;
      setCommitMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent | globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") setCommitMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [commitMenuOpen]);

  const normalizedFilter = filterQuery.trim().toLowerCase();
  const filteredStaged = useMemo(() => {
    const items = status?.staged ?? [];
    if (!normalizedFilter) return items;
    return items.filter((item) => item.path.toLowerCase().includes(normalizedFilter));
  }, [status, normalizedFilter]);

  const filteredUnstaged = useMemo(() => {
    const items = status?.unstaged ?? [];
    if (!normalizedFilter) return items;
    return items.filter((item) => item.path.toLowerCase().includes(normalizedFilter));
  }, [status, normalizedFilter]);

  const stagedTree = useMemo(() => buildFileTree(filteredStaged), [filteredStaged]);
  const unstagedTree = useMemo(() => buildFileTree(filteredUnstaged), [filteredUnstaged]);

  if (statusLoading && status === undefined) {
    return (
      <div className={css.stateBox}>
        <p className={css.stateDescription}>{t("state.loading")}</p>
      </div>
    );
  }

  if (statusErrorCode === "git/remote-unsupported" || status?.reason === "remote-unsupported") {
    return (
      <div className={css.stateBox}>
        <div className={css.stateIconBadge} aria-hidden="true">
          <GitEmptyIcon size={20} />
        </div>
        <p className={css.stateTitle}>{t("state.remoteUnsupportedTitle")}</p>
        <p className={css.stateDescription}>{t("state.remoteUnsupportedDescription")}</p>
      </div>
    );
  }

  if (status?.reason === "no-workspace") {
    return (
      <div className={css.stateBox}>
        <div className={css.stateIconBadge} aria-hidden="true">
          <FolderIcon size={20} />
        </div>
        <p className={css.stateTitle}>{t("state.noWorkspaceTitle")}</p>
        <p className={css.stateDescription}>{t("state.noWorkspaceDescription")}</p>
      </div>
    );
  }

  if (statusErrorCode === "git/not-repo" || (status !== undefined && !status.isGitRepo)) {
    return (
      <div className={css.stateBox}>
        <div className={css.stateIconBadge} aria-hidden="true">
          <GitBranchIcon size={20} />
        </div>
        <p className={css.stateTitle}>{t("state.notRepoTitle")}</p>
        <p className={css.stateDescription}>{t("state.notRepoDescription")}</p>
      </div>
    );
  }

  if (statusError && status === undefined) {
    return (
      <div className={css.stateBox}>
        <p className={css.stateError}>{statusError}</p>
        <button type="button" className={css.retryButton} onClick={onRetry}>
          {t("state.retry")}
        </button>
      </div>
    );
  }

  if (!status) return null;

  const canWrite = status.canWrite;
  const isBusy = busyAction !== undefined;
  const hasStaged = status.staged.length > 0;
  const hasUnstaged = status.unstaged.length > 0;
  const hasConflicts = status.conflicted.length > 0;
  const isClean = !hasStaged && !hasUnstaged && !hasConflicts;
  const trimmedMessage = message.trim();
  const canCommit = canWrite && !isBusy && trimmedMessage.length > 0 && hasStaged;

  const submitCommit = async (options?: {
    readonly amend?: boolean;
    readonly push?: boolean;
  }): Promise<void> => {
    setCommitMenuOpen(false);
    if (!canWrite || isBusy) return;
    if (!options?.amend && trimmedMessage.length === 0) return;
    if (!options?.amend && !hasStaged) return;
    const ok = await onCommit(trimmedMessage, options);
    if (ok) setMessage("");
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (canCommit) {
        void submitCommit();
      }
    }
  };

  const toggleDir = (key: string): void => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const confirmDiscard = (): void => {
    if (!pendingDiscard) return;
    if (pendingDiscard.kind === "all") {
      onDiscardFiles(pendingDiscard.paths, pendingDiscard.includeUntracked);
    } else {
      onDiscardFiles([pendingDiscard.path], pendingDiscard.includeUntracked);
    }
    setPendingDiscard(null);
  };

  const renderFileRow = (
    scope: "staged" | "unstaged",
    entry: GitFileEntry,
    depth: number,
    showDirInline: boolean,
  ): ReactNode => {
    const { dir, name } = splitDirAndName(entry.path);
    const selected = selectedTarget?.scope === scope && selectedTarget.path === entry.path;
    const isUntracked = entry.status === "untracked";
    const rowPaddingLeft = depth > 0 ? 10 + depth * 14 : undefined;
    return (
      <div
        key={`${scope}:${entry.path}`}
        className={selected ? `${css.fileRow} ${css.fileRowSelected}` : css.fileRow}
        style={rowPaddingLeft !== undefined ? { paddingLeft: `${rowPaddingLeft}px` } : undefined}
        role="button"
        tabIndex={0}
        title={entry.path}
        onClick={() => onSelectFile(scope, entry)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelectFile(scope, entry);
          }
        }}
      >
        {!showDirInline && renderIndentGuides(depth)}
        <FileTypeIcon kind={classifyFileType(entry.path)} size={15} className={css.fileIcon} />
        <span className={css.fileMain}>
          <span className={css.fileName}>{name}</span>
          {showDirInline && dir && <span className={css.fileDir}>{dir}</span>}
        </span>

        <span className={css.fileMeta}>
          {((entry.additions ?? 0) > 0 || (entry.deletions ?? 0) > 0) && (
            <span className={css.diffStats}>
              {(entry.additions ?? 0) > 0 && (
                <span className={css.statAdd}>+{entry.additions}</span>
              )}
              {(entry.deletions ?? 0) > 0 && (
                <span className={css.statDel}>-{entry.deletions}</span>
              )}
            </span>
          )}

          {canWrite && (
            <span className={css.rowActions} onClick={(event) => event.stopPropagation()}>
              {scope === "staged" ? (
                <Tooltip portal side="top" label={t("file.unstage")}>
                  <button
                    type="button"
                    className={css.rowActionButton}
                    aria-label={t("file.unstage")}
                    disabled={isBusy}
                    onClick={() => onUnstageFiles([entry.path])}
                  >
                    <UnstageIcon size={13} />
                  </button>
                </Tooltip>
              ) : (
                <>
                  <Tooltip portal side="top" label={t("file.discard")}>
                    <button
                      type="button"
                      className={`${css.rowActionButton} ${css.rowActionDanger}`}
                      aria-label={t("file.discard")}
                      disabled={isBusy}
                      onClick={() =>
                        setPendingDiscard({
                          kind: "file",
                          path: entry.path,
                          includeUntracked: isUntracked,
                        })
                      }
                    >
                      <DiscardIcon size={13} />
                    </button>
                  </Tooltip>
                  <Tooltip portal side="top" label={t("file.stage")}>
                    <button
                      type="button"
                      className={css.rowActionButton}
                      aria-label={t("file.stage")}
                      disabled={isBusy}
                      onClick={() => onStageFiles([entry.path])}
                    >
                      <StageIcon size={13} />
                    </button>
                  </Tooltip>
                </>
              )}
            </span>
          )}

          <Tooltip portal side="left" label={t(statusLabelKey(entry.status))}>
            <span className={`${css.statusBadge} ${statusClassName(entry.status)}`}>
              {statusLetter(entry.status)}
            </span>
          </Tooltip>
        </span>
      </div>
    );
  };

  const renderTreeNodes = (
    scope: "staged" | "unstaged",
    nodes: readonly FileTreeNode[],
    depth: number,
  ): ReactNode => {
    return nodes.map((node) => {
      if (node.kind === "file") {
        return renderFileRow(scope, node.entry, depth, false);
      }
      const key = `${scope}:dir:${node.path}`;
      const collapsed = collapsedDirs.has(key);
      return (
        <div key={key} className={css.treeBranch}>
          <button
            type="button"
            className={css.dirRow}
            style={depth > 0 ? { paddingLeft: `${8 + depth * 14}px` } : undefined}
            aria-expanded={!collapsed}
            title={node.path}
            onClick={() => toggleDir(key)}
          >
            {renderIndentGuides(depth)}
            <ChevronDownIcon
              size={12}
              className={collapsed ? `${css.caret} ${css.caretCollapsed}` : css.caret}
            />
            {collapsed ? (
              <FolderIcon size={13.5} className={css.folderIcon} />
            ) : (
              <FolderOpenIcon size={13.5} className={css.folderIcon} />
            )}
            <span className={css.dirName}>{node.name}</span>
          </button>
          {!collapsed && renderTreeNodes(scope, node.children, depth + 1)}
        </div>
      );
    });
  };

  return (
    <div className={css.root}>
      {!canWrite && (
        <div className={css.readOnlyBanner}>{status.reason || t("state.readOnlyBanner")}</div>
      )}

      {/* Commit composer */}
      <div className={css.commitBox}>
        <div className={css.commitInputCard}>
          <textarea
            ref={textareaRef}
            className={css.commitInput}
            rows={1}
            value={message}
            disabled={!canWrite || isBusy}
            placeholder={t("commit.placeholder", { shortcut: COMMIT_SHORTCUT_LABEL })}
            onChange={(event) => setMessage(event.target.value)}
            onKeyDown={handleTextareaKeyDown}
          />
          <Tooltip portal side="top" label={t("commit.draftWithAi")}>
            <button
              type="button"
              className={css.aiDraftIconButton}
              aria-label={t("commit.draftWithAi")}
              disabled={isClean}
              onClick={onDraftCommitMessageWithAi}
            >
              <SparkleIcon size={14} />
            </button>
          </Tooltip>
        </div>

        <div
          className={css.splitButton}
          data-ready={canCommit ? "true" : "false"}
          ref={commitMenuRef}
        >
          <button
            type="button"
            className={css.commitPrimary}
            disabled={!canCommit}
            onClick={() => void submitCommit()}
          >
            <CheckIcon size={13} className={css.commitCheckIcon} />
            <span>{t("commit.button")}</span>
          </button>
          <span className={css.splitDivider} aria-hidden="true" />
          <button
            type="button"
            className={css.commitChevron}
            aria-label={t("commit.more")}
            aria-expanded={commitMenuOpen}
            disabled={!canWrite || isBusy}
            onClick={() => setCommitMenuOpen((prev) => !prev)}
          >
            <ChevronDownIcon size={13} />
          </button>

          {commitMenuOpen && (
            <div className={css.commitMenu} role="menu">
              <button
                type="button"
                role="menuitem"
                className={css.commitMenuItem}
                disabled={!canCommit}
                onClick={() => void submitCommit({ push: true })}
              >
                {t("commit.commitAndPush")}
              </button>
              <button
                type="button"
                role="menuitem"
                className={css.commitMenuItem}
                disabled={!canWrite || isBusy}
                onClick={() => void submitCommit({ amend: true })}
              >
                <span>{t("commit.amend")}</span>
                <span className={css.commitMenuHint}>{t("commit.amendHint")}</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Discard confirmation banner */}
      {pendingDiscard && (
        <div className={css.confirmBanner} role="alertdialog">
          <p className={css.confirmText}>
            {pendingDiscard.kind === "all"
              ? t("group.discardAllConfirm", { count: String(pendingDiscard.paths.length) })
              : t("file.discardConfirm", { path: pendingDiscard.path })}
          </p>
          <div className={css.confirmActions}>
            <button
              type="button"
              className={css.confirmCancel}
              onClick={() => setPendingDiscard(null)}
            >
              {t("group.cancel")}
            </button>
            <button
              type="button"
              className={css.confirmDanger}
              disabled={isBusy}
              onClick={confirmDiscard}
            >
              {t("group.confirm")}
            </button>
          </div>
        </div>
      )}

      {/* Filter & tree/flat switcher */}
      {!isClean && (
        <div className={css.filterRow}>
          <div className={css.filterInputWrap}>
            <SearchIcon size={13} className={css.filterSearchIcon} />
            <input
              type="text"
              className={css.filterInput}
              value={filterQuery}
              onChange={(event) => setFilterQuery(event.target.value)}
              placeholder={t("filter.placeholder")}
            />
            {filterQuery && (
              <button
                type="button"
                className={css.clearFilter}
                aria-label={t("filter.clear")}
                onClick={() => setFilterQuery("")}
              >
                <ClearIcon size={12} />
              </button>
            )}
          </div>
          <Tooltip
            portal
            side="bottom"
            label={fileViewMode === "tree" ? t("view.flat") : t("view.tree")}
          >
            <button
              type="button"
              className={css.viewModeButton}
              aria-label={fileViewMode === "tree" ? t("view.flat") : t("view.tree")}
              onClick={() => onFileViewModeChange(fileViewMode === "tree" ? "flat" : "tree")}
            >
              {fileViewMode === "tree" ? <TreeViewIcon size={14} /> : <FlatViewIcon size={14} />}
            </button>
          </Tooltip>
        </div>
      )}

      {/* Scrollable change groups */}
      <div className={css.groupsScroll}>
        {hasConflicts && (
          <div className={css.conflictBanner} role="alert">
            <div className={css.conflictTitle}>
              {t("group.conflicts")} ({status.conflicted.length})
            </div>
            <p className={css.conflictHint}>
              {t("group.conflictsHint", { count: String(status.conflicted.length) })}
            </p>
            <div className={css.conflictList}>
              {status.conflicted.map((entry) => (
                <button
                  key={`conflict:${entry.path}`}
                  type="button"
                  className={css.conflictFileButton}
                  onClick={() => onSelectFile("unstaged", entry)}
                >
                  <span className={`${css.statusBadge} ${css.badgeConflicted}`}>!</span>
                  <span className={css.conflictPath}>{entry.path}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {isClean ? (
          <div className={css.cleanState}>
            <div className={css.cleanIconBadge} aria-hidden="true">
              <CheckIcon size={19} />
            </div>
            <p className={css.stateTitle}>{t("state.cleanTitle")}</p>
            <p className={css.stateDescription}>{t("state.cleanDescription")}</p>
          </div>
        ) : (
          <>
            {hasStaged && (
              <section className={css.group}>
                <GroupHeader
                  title={t("group.staged")}
                  count={filteredStaged.length}
                  totals={status.stagedTotals}
                  expanded={stagedOpen}
                  onToggle={() => setStagedOpen((prev) => !prev)}
                  actions={
                    canWrite ? (
                      <Tooltip portal side="top" label={t("group.unstageAll")}>
                        <button
                          type="button"
                          className={css.groupActionButton}
                          aria-label={t("group.unstageAll")}
                          disabled={isBusy}
                          onClick={() => onUnstageFiles()}
                        >
                          <UnstageIcon size={13.5} />
                        </button>
                      </Tooltip>
                    ) : null
                  }
                />
                {stagedOpen && (
                  <div className={css.groupList}>
                    {filteredStaged.length === 0 ? (
                      <div className={css.noMatches}>{t("file.noMatches")}</div>
                    ) : fileViewMode === "tree" ? (
                      renderTreeNodes("staged", stagedTree, 0)
                    ) : (
                      filteredStaged.map((entry) => renderFileRow("staged", entry, 0, true))
                    )}
                  </div>
                )}
              </section>
            )}

            <section className={css.group}>
              <GroupHeader
                title={t("group.changes")}
                count={filteredUnstaged.length}
                totals={status.unstagedTotals}
                expanded={changesOpen}
                onToggle={() => setChangesOpen((prev) => !prev)}
                actions={
                  canWrite && hasUnstaged ? (
                    <>
                      <Tooltip portal side="top" label={t("group.discardAll")}>
                        <button
                          type="button"
                          className={`${css.groupActionButton} ${css.rowActionDanger}`}
                          aria-label={t("group.discardAll")}
                          disabled={isBusy}
                          onClick={() =>
                            setPendingDiscard({
                              kind: "all",
                              paths: status.unstaged.map((item) => item.path),
                              includeUntracked: status.unstaged.some(
                                (item) => item.status === "untracked",
                              ),
                            })
                          }
                        >
                          <DiscardIcon size={13.5} />
                        </button>
                      </Tooltip>
                      <Tooltip portal side="top" label={t("group.stageAll")}>
                        <button
                          type="button"
                          className={css.groupActionButton}
                          aria-label={t("group.stageAll")}
                          disabled={isBusy}
                          onClick={() => onStageFiles()}
                        >
                          <StageIcon size={13.5} />
                        </button>
                      </Tooltip>
                    </>
                  ) : null
                }
              />
              {changesOpen && (
                <div className={css.groupList}>
                  {filteredUnstaged.length === 0 ? (
                    <div className={css.noMatches}>
                      {normalizedFilter ? t("file.noMatches") : "—"}
                    </div>
                  ) : fileViewMode === "tree" ? (
                    renderTreeNodes("unstaged", unstagedTree, 0)
                  ) : (
                    filteredUnstaged.map((entry) => renderFileRow("unstaged", entry, 0, true))
                  )}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}

function GroupHeader({
  title,
  count,
  totals,
  expanded,
  onToggle,
  actions,
}: {
  readonly title: string;
  readonly count: number;
  readonly totals: GitDiffTotals;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly actions: ReactNode;
}): ReactNode {
  return (
    <div className={css.groupHeader}>
      <button type="button" className={css.groupToggle} aria-expanded={expanded} onClick={onToggle}>
        <ChevronDownIcon
          size={12}
          className={expanded ? css.caret : `${css.caret} ${css.caretCollapsed}`}
        />
        <span className={css.groupTitle}>{title}</span>
        {(totals.additions > 0 || totals.deletions > 0) && (
          <span className={css.groupTotals}>
            {totals.additions > 0 && <span className={css.statAdd}>+{totals.additions}</span>}
            {totals.deletions > 0 && <span className={css.statDel}>-{totals.deletions}</span>}
          </span>
        )}
      </button>
      <div className={css.groupRight}>
        {actions && <div className={css.groupActions}>{actions}</div>}
        <span className={css.groupCount}>{count}</span>
      </div>
    </div>
  );
}
