/**
 * JetBrains-style "提交" (Commit) panel:
 * - Compact icon toolbar (refresh, rollback checked, stash checked, expand/collapse all, tree/flat, filter, add repo)
 * - Hierarchical change tree with tri-state checkboxes synchronized with the Git index
 * - Collapsible "Untracked Files" group with tri-state checkbox
 * - Fixed bottom Commit area (`GitCommitBox`)
 */
import { useCallback, useMemo, useState, type ReactNode } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import { FileTypeIcon, Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import { GitCommitBox } from "./GitCommitBox.tsx";
import { GitTriCheckbox } from "./GitTriCheckbox.tsx";
import type { GitBusyAction } from "./git-store.ts";
import {
  buildRepoUnifiedChanges,
  collectTreeDirKeys,
  combineTriStates,
  type ChangeTreeNode,
  type RepoUnifiedChanges,
  type UnifiedChangeFile,
} from "./git-tree-model.ts";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ClearIcon,
  CollapseAllIcon,
  DiscardIcon,
  ExpandAllIcon,
  FlatViewIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  GitBranchIcon,
  GitEmptyIcon,
  RefreshIcon,
  RepoIcon,
  SearchIcon,
  StashIcon,
  TreeViewIcon,
} from "./git-workbench-icons.tsx";
import type {
  GitDiffTarget,
  GitFileStatus,
  GitFileViewMode,
  GitRepoDescriptor,
  WebGitStatusResult,
} from "./git-workbench-types.ts";
import css from "./GitSourceControl.module.css";

export interface GitSourceControlProps {
  readonly repos: readonly GitRepoDescriptor[];
  readonly activeRepoRoot: string | undefined;
  readonly expandedRepos: readonly string[];
  readonly statusByRepo: Readonly<Record<string, WebGitStatusResult | undefined>>;
  readonly status: WebGitStatusResult | undefined;
  readonly statusLoading: boolean;
  readonly statusError: string | undefined;
  readonly statusErrorCode: string | undefined;
  readonly selectedTarget: GitDiffTarget | undefined;
  readonly fileViewMode: GitFileViewMode;
  readonly busyAction: GitBusyAction | undefined;
  readonly busyRepoRoot: string | undefined;
  readonly canAddRepo: boolean;
  readonly t: TranslateNS<"codexhostGit">;
  readonly onFileViewModeChange: (mode: GitFileViewMode) => void;
  readonly onToggleRepoExpanded: (repoRoot: string) => void;
  readonly onActivateRepo: (repoRoot: string) => void;
  readonly onOpenAddRepo: () => void;
  readonly onRemoveRepo: (repo: GitRepoDescriptor) => void;
  readonly onRefresh: () => void;
  readonly onSelectFile: (file: UnifiedChangeFile, repoRoot?: string) => void;
  readonly onStageFiles: (paths?: readonly string[], repoRoot?: string) => void;
  readonly onUnstageFiles: (paths?: readonly string[], repoRoot?: string) => void;
  readonly onDiscardFiles: (
    paths: readonly string[],
    includeUntracked: boolean,
    repoRoot?: string,
  ) => void;
  readonly onStashFiles: (
    paths: readonly string[],
    includeUntracked: boolean,
    repoRoot?: string,
  ) => void;
  readonly onCommit: (
    message: string,
    options?: { readonly amend?: boolean; readonly push?: boolean; readonly repoRoot?: string },
  ) => Promise<boolean>;
  readonly onDraftCommitMessageWithAi: (repo?: GitRepoDescriptor) => void;
  readonly onRetry: () => void;
}

interface PendingRollback {
  readonly repoRoot?: string;
  readonly paths: readonly string[];
  readonly includeUntracked: boolean;
  readonly singlePath?: string;
}

function statusClassName(status: GitFileStatus): string {
  switch (status) {
    case "added":
      return css.statusAdded;
    case "untracked":
      return css.statusUntracked;
    case "deleted":
      return css.statusDeleted;
    case "renamed":
    case "copied":
      return css.statusRenamed;
    case "conflicted":
      return css.statusConflicted;
    case "modified":
    default:
      return css.statusModified;
  }
}

export function GitSourceControl({
  repos,
  activeRepoRoot,
  expandedRepos,
  statusByRepo,
  status,
  statusLoading,
  statusError,
  statusErrorCode,
  selectedTarget,
  fileViewMode,
  busyAction,
  canAddRepo,
  t,
  onFileViewModeChange,
  onToggleRepoExpanded,
  onActivateRepo,
  onOpenAddRepo,
  onRefresh,
  onSelectFile,
  onStageFiles,
  onUnstageFiles,
  onDiscardFiles,
  onStashFiles,
  onCommit,
  onDraftCommitMessageWithAi,
  onRetry,
}: GitSourceControlProps): ReactNode {
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [changesExpanded, setChangesExpanded] = useState(true);
  const [untrackedExpanded, setUntrackedExpanded] = useState(false);
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingRollback, setPendingRollback] = useState<PendingRollback | null>(null);

  const isMultiRepo = repos.length >= 2;
  const isBusy = busyAction !== undefined;
  const trimmedFilter = filterQuery.trim();

  const repoModels = useMemo<
    readonly { readonly repo?: GitRepoDescriptor; readonly model: RepoUnifiedChanges }[]
  >(() => {
    if (repos.length > 0) {
      return repos.map((repo) => ({
        repo,
        model: buildRepoUnifiedChanges(statusByRepo[repo.repoRoot], repo.repoRoot, trimmedFilter),
      }));
    }
    return [
      {
        model: buildRepoUnifiedChanges(status, status?.repoRoot, trimmedFilter),
      },
    ];
  }, [repos, statusByRepo, status, trimmedFilter]);

  const activeRepo = useMemo(
    () => repos.find((r) => r.repoRoot === activeRepoRoot) ?? repos[0],
    [repos, activeRepoRoot],
  );
  const activeModel = useMemo(
    () =>
      repoModels.find((item) => item.repo?.repoRoot === activeRepo?.repoRoot)?.model ??
      repoModels[0]?.model,
    [repoModels, activeRepo],
  );

  const allTrackedCount = useMemo(
    () => repoModels.reduce((sum, item) => sum + item.model.tracked.length, 0),
    [repoModels],
  );
  const allUntrackedCount = useMemo(
    () => repoModels.reduce((sum, item) => sum + item.model.untracked.length, 0),
    [repoModels],
  );
  const allTrackedState = useMemo(
    () =>
      combineTriStates(repoModels.flatMap((item) => item.model.tracked.map((f) => f.stagedState))),
    [repoModels],
  );
  const allUntrackedState = useMemo(
    () =>
      combineTriStates(
        repoModels.flatMap((item) => item.model.untracked.map((f) => f.stagedState)),
      ),
    [repoModels],
  );

  const canWriteActive = (activeRepo ? activeRepo.canWrite : status?.canWrite) === true;

  // Determine non-repo / loading / error states.
  const isRemote =
    statusErrorCode === "git/remote-unsupported" || status?.reason === "remote-unsupported";
  const hasAnyRepo = repos.length > 0 || status?.isGitRepo === true;

  const toggleDir = useCallback((dirKey: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirKey)) next.delete(dirKey);
      else next.add(dirKey);
      return next;
    });
  }, []);

  const handleExpandAll = useCallback(() => {
    setChangesExpanded(true);
    setUntrackedExpanded(true);
    setCollapsedDirs(new Set());
  }, []);

  const handleCollapseAll = useCallback(() => {
    const allKeys: string[] = [];
    for (const item of repoModels) {
      const prefix = item.repo?.repoRoot ?? "";
      collectTreeDirKeys(item.model.trackedTree, `${prefix}:tracked`, allKeys);
      collectTreeDirKeys(item.model.untrackedTree, `${prefix}:untracked`, allKeys);
    }
    setCollapsedDirs(new Set(allKeys));
    setUntrackedExpanded(false);
  }, [repoModels]);

  const handleTogglePaths = useCallback(
    (paths: readonly string[], nextChecked: boolean, repoRoot?: string) => {
      if (paths.length === 0) return;
      if (repoRoot) onActivateRepo(repoRoot);
      if (nextChecked) {
        onStageFiles(paths, repoRoot);
      } else {
        onUnstageFiles(paths, repoRoot);
      }
    },
    [onActivateRepo, onStageFiles, onUnstageFiles],
  );

  const handleToggleAllTracked = useCallback(
    (nextChecked: boolean) => {
      for (const item of repoModels) {
        if (item.model.tracked.length === 0) continue;
        const paths = item.model.tracked.map((f) => f.path);
        if (nextChecked) onStageFiles(paths, item.repo?.repoRoot);
        else onUnstageFiles(paths, item.repo?.repoRoot);
      }
    },
    [repoModels, onStageFiles, onUnstageFiles],
  );

  const handleToggleAllUntracked = useCallback(
    (nextChecked: boolean) => {
      for (const item of repoModels) {
        if (item.model.untracked.length === 0) continue;
        const paths = item.model.untracked.map((f) => f.path);
        if (nextChecked) onStageFiles(paths, item.repo?.repoRoot);
        else onUnstageFiles(paths, item.repo?.repoRoot);
      }
    },
    [repoModels, onStageFiles, onUnstageFiles],
  );

  const handleToolbarRollback = useCallback(() => {
    if (!activeModel) return;
    const checked = activeModel.stagedPaths;
    const targetFiles = checked.length > 0 ? checked : activeModel.tracked.map((f) => f.path);
    if (targetFiles.length === 0) return;
    setPendingRollback({
      ...(activeModel.repoRoot ? { repoRoot: activeModel.repoRoot } : {}),
      paths: targetFiles,
      includeUntracked: false,
    });
  }, [activeModel]);

  const handleToolbarStash = useCallback(() => {
    if (!activeModel) return;
    const checked = activeModel.stagedPaths;
    if (checked.length > 0) {
      onStashFiles(checked, false, activeModel.repoRoot);
    } else if (activeModel.tracked.length > 0 || activeModel.untracked.length > 0) {
      onStashFiles([], activeModel.untracked.length > 0, activeModel.repoRoot);
    }
  }, [activeModel, onStashFiles]);

  const isFileSelected = (file: UnifiedChangeFile, repoRoot?: string): boolean => {
    if (!selectedTarget || selectedTarget.scope === "commit") return false;
    if (selectedTarget.path !== file.path) return false;
    if (repoRoot && selectedTarget.repoRoot && selectedTarget.repoRoot !== repoRoot) return false;
    return true;
  };

  const renderFileRow = (
    file: UnifiedChangeFile,
    depth: number,
    repoRoot: string | undefined,
    canWrite: boolean,
    showDirHint: boolean,
  ): ReactNode => {
    const selected = isFileSelected(file, repoRoot);
    const slash = file.path.lastIndexOf("/");
    const name = slash === -1 ? file.path : file.path.slice(slash + 1);
    const dir = slash === -1 ? "" : file.path.slice(0, slash);

    return (
      <div
        key={`${repoRoot ?? ""}:${file.path}`}
        className={selected ? `${css.fileRow} ${css.fileRowSelected}` : css.fileRow}
        style={{ paddingLeft: `${depth * 14 + 8}px` }}
        role="treeitem"
        aria-selected={selected}
        tabIndex={0}
        title={file.path}
        onClick={() => onSelectFile(file, repoRoot)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelectFile(file, repoRoot);
          }
        }}
      >
        <GitTriCheckbox
          state={file.stagedState}
          disabled={!canWrite || isBusy || file.isConflicted}
          ariaLabel={file.stagedState === "checked" ? t("file.unstage") : t("file.stage")}
          size="sm"
          onToggle={(nextChecked) => handleTogglePaths([file.path], nextChecked, repoRoot)}
        />
        <FileTypeIcon path={file.path} size={14} className={css.fileIcon} />
        <span className={`${css.fileName} ${statusClassName(file.status)}`}>{name}</span>
        {showDirHint && dir && <span className={css.fileDir}>{dir}</span>}
        <span className={css.fileRight}>
          {(file.additions > 0 || file.deletions > 0) && (
            <span className={css.fileStats}>
              {file.additions > 0 && <span className={css.statAdd}>+{file.additions}</span>}
              {file.deletions > 0 && <span className={css.statDel}>-{file.deletions}</span>}
            </span>
          )}
          {canWrite && !file.isConflicted && (
            <Tooltip label={t("file.discard")} side="top" portal>
              <button
                type="button"
                className={css.rowActionBtn}
                disabled={isBusy}
                aria-label={t("file.discard")}
                onClick={(event) => {
                  event.stopPropagation();
                  setPendingRollback({
                    ...(repoRoot ? { repoRoot } : {}),
                    paths: [file.path],
                    includeUntracked: file.isUntracked,
                    singlePath: file.path,
                  });
                }}
              >
                <DiscardIcon size={12} />
              </button>
            </Tooltip>
          )}
        </span>
      </div>
    );
  };

  const renderTreeNodes = (
    nodes: readonly ChangeTreeNode[],
    depth: number,
    prefix: string,
    repoRoot: string | undefined,
    canWrite: boolean,
  ): ReactNode =>
    nodes.map((node) => {
      if (node.kind === "file") {
        return renderFileRow(node.file, depth, repoRoot, canWrite, false);
      }
      const dirKey = `${prefix}:${node.path}`;
      const expanded = !collapsedDirs.has(dirKey);
      return (
        <div key={dirKey} className={css.dirGroup}>
          <div
            className={css.dirRow}
            style={{ paddingLeft: `${depth * 14 + 6}px` }}
            role="treeitem"
            aria-expanded={expanded}
            onClick={() => toggleDir(dirKey)}
          >
            <span className={css.chevron}>
              {expanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
            </span>
            <GitTriCheckbox
              state={node.checkState}
              disabled={!canWrite || isBusy}
              ariaLabel={node.name}
              size="sm"
              onToggle={(nextChecked) => handleTogglePaths(node.filePaths, nextChecked, repoRoot)}
            />
            <span className={css.folderIcon}>
              {expanded ? <FolderOpenIcon size={14} /> : <FolderIcon size={14} />}
            </span>
            <span className={css.dirName} title={node.path}>
              {node.name}
            </span>
            <span className={css.countLabel}>
              {t("repos.fileCount", { count: String(node.fileCount) })}
            </span>
          </div>
          {expanded && renderTreeNodes(node.children, depth + 1, prefix, repoRoot, canWrite)}
        </div>
      );
    });

  // Render empty/non-repo states.
  if (statusLoading && !hasAnyRepo) {
    return <div className={css.stateContainer}>{t("state.loading")}</div>;
  }

  if (statusError && !hasAnyRepo) {
    return (
      <div className={css.stateContainer}>
        <GitEmptyIcon size={28} className={css.emptyIcon} />
        <div className={css.stateTitle}>
          {isRemote ? t("state.remoteUnsupportedTitle") : statusError}
        </div>
        {isRemote ? (
          <div className={css.stateDesc}>{t("state.remoteUnsupportedDescription")}</div>
        ) : (
          <button type="button" className={css.retryBtn} onClick={onRetry}>
            {t("state.retry")}
          </button>
        )}
      </div>
    );
  }

  if (!hasAnyRepo) {
    const noWs = status?.reason === "no-workspace";
    return (
      <div className={css.stateContainer}>
        <GitEmptyIcon size={28} className={css.emptyIcon} />
        <div className={css.stateTitle}>
          {isRemote
            ? t("state.remoteUnsupportedTitle")
            : noWs
              ? t("state.noWorkspaceTitle")
              : t("state.notRepoTitle")}
        </div>
        <div className={css.stateDesc}>
          {isRemote
            ? t("state.remoteUnsupportedDescription")
            : noWs
              ? t("state.noWorkspaceDescription")
              : t("state.notRepoDescription")}
        </div>
        {canAddRepo && (
          <button type="button" className={css.addRepoBtn} onClick={onOpenAddRepo}>
            <FolderPlusIcon size={14} />
            <span>{t("repos.add")}</span>
          </button>
        )}
      </div>
    );
  }

  const hasAnyVisibleFiles = allTrackedCount > 0 || allUntrackedCount > 0;
  const totalChangesAllRepos = repoModels.reduce(
    (sum, item) => sum + item.model.tracked.length + item.model.untracked.length,
    0,
  );
  const effectiveUntrackedExpanded =
    untrackedExpanded || (allTrackedCount === 0 && allUntrackedCount > 0);

  return (
    <div className={css.root}>
      {/* JetBrains-style compact top icon toolbar */}
      <div className={css.toolbar} role="toolbar" aria-label={t("tabs.changes")}>
        <Tooltip label={t("toolbar.refresh")} side="bottom" portal>
          <button
            type="button"
            className={css.toolBtn}
            disabled={statusLoading || isBusy}
            aria-label={t("toolbar.refresh")}
            onClick={onRefresh}
          >
            <RefreshIcon size={14} />
          </button>
        </Tooltip>

        <Tooltip label={t("toolbar.rollbackChecked")} side="bottom" portal>
          <button
            type="button"
            className={css.toolBtn}
            disabled={!canWriteActive || isBusy || (activeModel?.tracked.length ?? 0) === 0}
            aria-label={t("toolbar.rollbackChecked")}
            onClick={handleToolbarRollback}
          >
            <DiscardIcon size={14} />
          </button>
        </Tooltip>

        <Tooltip label={t("toolbar.stashChecked")} side="bottom" portal>
          <button
            type="button"
            className={css.toolBtn}
            disabled={!canWriteActive || isBusy || totalChangesAllRepos === 0}
            aria-label={t("toolbar.stashChecked")}
            onClick={handleToolbarStash}
          >
            <StashIcon size={14} />
          </button>
        </Tooltip>

        <span className={css.toolSep} aria-hidden="true" />

        <Tooltip label={t("toolbar.expandAll")} side="bottom" portal>
          <button
            type="button"
            className={css.toolBtn}
            aria-label={t("toolbar.expandAll")}
            onClick={handleExpandAll}
          >
            <ExpandAllIcon size={14} />
          </button>
        </Tooltip>

        <Tooltip label={t("toolbar.collapseAll")} side="bottom" portal>
          <button
            type="button"
            className={css.toolBtn}
            aria-label={t("toolbar.collapseAll")}
            onClick={handleCollapseAll}
          >
            <CollapseAllIcon size={14} />
          </button>
        </Tooltip>

        <Tooltip
          label={fileViewMode === "tree" ? t("view.flat") : t("view.tree")}
          side="bottom"
          portal
        >
          <button
            type="button"
            className={
              fileViewMode === "tree" ? `${css.toolBtn} ${css.toolBtnActive}` : css.toolBtn
            }
            aria-label={fileViewMode === "tree" ? t("view.flat") : t("view.tree")}
            onClick={() => onFileViewModeChange(fileViewMode === "tree" ? "flat" : "tree")}
          >
            {fileViewMode === "tree" ? <TreeViewIcon size={14} /> : <FlatViewIcon size={14} />}
          </button>
        </Tooltip>

        <Tooltip label={t("toolbar.toggleFilter")} side="bottom" portal>
          <button
            type="button"
            className={
              filterOpen || filterQuery ? `${css.toolBtn} ${css.toolBtnActive}` : css.toolBtn
            }
            aria-label={t("toolbar.toggleFilter")}
            onClick={() => {
              setFilterOpen((prev) => {
                if (prev) setFilterQuery("");
                return !prev;
              });
            }}
          >
            <SearchIcon size={14} />
          </button>
        </Tooltip>

        {canAddRepo && (
          <Tooltip label={t("repos.add")} side="bottom" portal>
            <button
              type="button"
              className={css.toolBtn}
              aria-label={t("repos.add")}
              onClick={onOpenAddRepo}
            >
              <FolderPlusIcon size={14} />
            </button>
          </Tooltip>
        )}
      </div>

      {filterOpen && (
        <div className={css.filterBar}>
          <SearchIcon size={13} className={css.filterIcon} />
          <input
            type="text"
            className={css.filterInput}
            value={filterQuery}
            placeholder={t("filter.placeholder")}
            aria-label={t("filter.placeholder")}
            autoFocus
            onChange={(event) => setFilterQuery(event.target.value)}
          />
          {filterQuery && (
            <button
              type="button"
              className={css.filterClear}
              aria-label={t("filter.clear")}
              onClick={() => setFilterQuery("")}
            >
              <ClearIcon size={12} />
            </button>
          )}
        </div>
      )}

      {!canWriteActive && <div className={css.readOnlyBanner}>{t("state.readOnlyBanner")}</div>}

      {pendingRollback && (
        <div className={css.confirmBar} role="alert">
          <div className={css.confirmText}>
            {pendingRollback.singlePath
              ? t("file.discardConfirm", { path: pendingRollback.singlePath })
              : t("group.discardAllConfirm", { count: String(pendingRollback.paths.length) })}
          </div>
          <div className={css.confirmActions}>
            <button
              type="button"
              className={css.confirmDangerBtn}
              disabled={isBusy}
              onClick={() => {
                const payload = pendingRollback;
                setPendingRollback(null);
                onDiscardFiles(payload.paths, payload.includeUntracked, payload.repoRoot);
              }}
            >
              {t("group.confirm")}
            </button>
            <button
              type="button"
              className={css.confirmCancelBtn}
              onClick={() => setPendingRollback(null)}
            >
              {t("group.cancel")}
            </button>
          </div>
        </div>
      )}

      {/* Scrollable hierarchical changes tree */}
      <div className={css.treeScroll} role="tree" aria-label={t("group.changes")}>
        {!hasAnyVisibleFiles ? (
          <div className={css.cleanState}>
            {trimmedFilter ? t("file.noMatches") : t("state.cleanTitle")}
          </div>
        ) : (
          <>
            {/* Tracked Changes root node: `更改 N 个文件` */}
            {allTrackedCount > 0 && (
              <div className={css.sectionBlock}>
                <div
                  className={css.rootGroupRow}
                  role="treeitem"
                  aria-expanded={changesExpanded}
                  onClick={() => setChangesExpanded((prev) => !prev)}
                >
                  <span className={css.chevron}>
                    {changesExpanded ? (
                      <ChevronDownIcon size={12} />
                    ) : (
                      <ChevronRightIcon size={12} />
                    )}
                  </span>
                  <GitTriCheckbox
                    state={allTrackedState}
                    disabled={!canWriteActive || isBusy}
                    ariaLabel={t("group.changes")}
                    onToggle={handleToggleAllTracked}
                  />
                  <span className={css.rootGroupTitle}>{t("group.changes")}</span>
                  <span className={css.countLabel}>
                    {t("repos.fileCount", { count: String(allTrackedCount) })}
                  </span>
                </div>

                {changesExpanded &&
                  repoModels.map(({ repo, model }) => {
                    if (model.tracked.length === 0) return null;
                    const repoRoot = repo?.repoRoot;
                    const repoCanWrite = repo ? repo.canWrite : status?.canWrite === true;
                    const repoExpanded = !repoRoot || expandedRepos.includes(repoRoot);
                    const prefix = `${repoRoot ?? ""}:tracked`;

                    if (!isMultiRepo) {
                      return (
                        <div key={prefix}>
                          {fileViewMode === "tree"
                            ? renderTreeNodes(model.trackedTree, 1, prefix, repoRoot, repoCanWrite)
                            : model.tracked.map((f) =>
                                renderFileRow(f, 1, repoRoot, repoCanWrite, true),
                              )}
                        </div>
                      );
                    }

                    return (
                      <div key={prefix} className={css.repoBlock}>
                        <div
                          className={
                            repoRoot === activeRepoRoot
                              ? `${css.repoRow} ${css.repoRowActive}`
                              : css.repoRow
                          }
                          style={{ paddingLeft: "20px" }}
                          role="treeitem"
                          aria-expanded={repoExpanded}
                          onClick={() => {
                            if (repoRoot) {
                              onActivateRepo(repoRoot);
                              onToggleRepoExpanded(repoRoot);
                            }
                          }}
                        >
                          <span className={css.chevron}>
                            {repoExpanded ? (
                              <ChevronDownIcon size={12} />
                            ) : (
                              <ChevronRightIcon size={12} />
                            )}
                          </span>
                          <GitTriCheckbox
                            state={model.trackedCheckState}
                            disabled={!repoCanWrite || isBusy}
                            ariaLabel={repo?.name ?? t("group.changes")}
                            size="sm"
                            onToggle={(nextChecked) =>
                              handleTogglePaths(
                                model.tracked.map((f) => f.path),
                                nextChecked,
                                repoRoot,
                              )
                            }
                          />
                          <RepoIcon size={13} className={css.repoIcon} />
                          <span className={css.repoName}>{repo?.name}</span>
                          <span className={css.countLabel}>
                            {t("repos.fileCount", { count: String(model.tracked.length) })}
                          </span>
                          {repo?.branch && (
                            <span className={css.repoBranch}>
                              <GitBranchIcon size={11} />
                              <span>{repo.branch}</span>
                            </span>
                          )}
                        </div>
                        {repoExpanded &&
                          (fileViewMode === "tree"
                            ? renderTreeNodes(model.trackedTree, 2, prefix, repoRoot, repoCanWrite)
                            : model.tracked.map((f) =>
                                renderFileRow(f, 2, repoRoot, repoCanWrite, true),
                              ))}
                      </div>
                    );
                  })}
              </div>
            )}

            {/* Untracked Files collapsible group: `未跟踪的文件 M 个文件` */}
            {allUntrackedCount > 0 && (
              <div className={css.sectionBlock}>
                <div
                  className={css.rootGroupRow}
                  role="treeitem"
                  aria-expanded={effectiveUntrackedExpanded}
                  onClick={() => setUntrackedExpanded((prev) => !prev)}
                >
                  <span className={css.chevron}>
                    {effectiveUntrackedExpanded ? (
                      <ChevronDownIcon size={12} />
                    ) : (
                      <ChevronRightIcon size={12} />
                    )}
                  </span>
                  <GitTriCheckbox
                    state={allUntrackedState}
                    disabled={!canWriteActive || isBusy}
                    ariaLabel={t("group.untracked")}
                    onToggle={handleToggleAllUntracked}
                  />
                  <span className={css.rootGroupTitle}>{t("group.untracked")}</span>
                  <span className={css.countLabel}>
                    {t("repos.fileCount", { count: String(allUntrackedCount) })}
                  </span>
                </div>

                {effectiveUntrackedExpanded &&
                  repoModels.map(({ repo, model }) => {
                    if (model.untracked.length === 0) return null;
                    const repoRoot = repo?.repoRoot;
                    const repoCanWrite = repo ? repo.canWrite : status?.canWrite === true;
                    const prefix = `${repoRoot ?? ""}:untracked`;
                    return (
                      <div key={prefix}>
                        {fileViewMode === "tree"
                          ? renderTreeNodes(model.untrackedTree, 1, prefix, repoRoot, repoCanWrite)
                          : model.untracked.map((f) =>
                              renderFileRow(f, 1, repoRoot, repoCanWrite, true),
                            )}
                      </div>
                    );
                  })}
              </div>
            )}
          </>
        )}
      </div>

      {/* Fixed bottom JetBrains-style Commit area */}
      <GitCommitBox
        canWrite={canWriteActive}
        checkedCount={activeModel?.checkedCount ?? 0}
        busyAction={busyAction}
        repoRoot={activeRepo?.repoRoot}
        repoLabel={isMultiRepo ? activeRepo?.name : undefined}
        t={t}
        onCommit={onCommit}
        onDraftWithAi={() => onDraftCommitMessageWithAi(activeRepo)}
      />
    </div>
  );
}
