/**
 * JetBrains-style "提交" (Commit) panel:
 * - Compact icon toolbar (refresh, rollback checked, stash checked, expand/collapse all, tree/flat, filter, add repo)
 * - Hierarchical change tree with tri-state checkboxes synchronized with the Git index
 * - Collapsible "Untracked Files" group with tri-state checkbox
 * - Fixed bottom Commit area (`GitCommitBox`)
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import { FileTypeIcon, Menu, Tooltip, type MenuEntry } from "@deepseek-ai/dsh-client-ui-primitives";
import { GitCommitBox } from "./GitCommitBox.tsx";
import { GitStashPanel } from "./GitStashPanel.tsx";
import { GitTriCheckbox } from "./GitTriCheckbox.tsx";
import type { GitBusyAction, RemoveWorktreeOutcome } from "./git-store.ts";
import {
  buildRepoUnifiedChanges,
  collectTreeDirKeys,
  combineTriStates,
  computeDiffStatBlocks,
  formatCompactDirHint,
  type ChangeTreeNode,
  type RepoUnifiedChanges,
  type UnifiedChangeFile,
} from "./git-tree-model.ts";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ClearIcon,
  CollapseAllIcon,
  CopyIcon,
  DiscardIcon,
  ExpandAllIcon,
  FlatViewIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  GitBranchIcon,
  GitEmptyIcon,
  MoreHorizontalIcon,
  RefreshIcon,
  RepoIcon,
  SearchIcon,
  StageIcon,
  StashIcon,
  TrashIcon,
  TreeViewIcon,
  UnstageIcon,
} from "./git-workbench-icons.tsx";
import type {
  GitCommitNode,
  GitDiffTarget,
  GitFileEntry,
  GitFileStatus,
  GitFileViewMode,
  GitRepoDescriptor,
  GitStashEntry,
  WebGitCommitFilesResult,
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
  readonly latestCommit?: GitCommitNode;
  readonly stashes: readonly GitStashEntry[];
  readonly stashesLoading: boolean;
  readonly stashesError: string | undefined;
  readonly expandedStashSha: string | undefined;
  readonly loadingStashSha: string | undefined;
  readonly stashFilesBySha: Readonly<Record<string, WebGitCommitFilesResult | undefined>>;
  readonly selectedStashFile?: { readonly sha: string; readonly path: string };
  readonly t: TranslateNS<"codexhostGit">;
  readonly onFileViewModeChange: (mode: GitFileViewMode) => void;
  readonly onToggleRepoExpanded: (repoRoot: string) => void;
  readonly onActivateRepo: (repoRoot: string) => void;
  readonly onOpenAddRepo: () => void;
  readonly onRemoveRepo: (repo: GitRepoDescriptor) => void;
  readonly onRemoveWorktree?: (
    repo: GitRepoDescriptor,
    force?: boolean,
  ) => Promise<RemoveWorktreeOutcome>;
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
  readonly onRefreshStashes: () => void;
  readonly onToggleStash: (sha: string) => void;
  readonly onSelectStashFile: (sha: string, file: GitFileEntry, stashRef: string) => void;
  readonly onCreateStash: (options: {
    readonly message?: string;
    readonly paths?: readonly string[];
    readonly includeUntracked?: boolean;
  }) => Promise<boolean>;
  readonly onApplyStash: (ref: string) => void;
  readonly onPopStash: (ref: string) => void;
  readonly onDropStash: (ref: string) => void;
  readonly onCommit: (
    message: string,
    options?: { readonly amend?: boolean; readonly push?: boolean; readonly repoRoot?: string },
  ) => Promise<boolean>;
  readonly onRequestLatestCommit?: (repoRoot?: string) => Promise<GitCommitNode | undefined>;
  readonly onDraftCommitMessageWithAi: (repo?: GitRepoDescriptor) => void;
  readonly onCopyNotice?: (kind: "path" | "name") => void;
  readonly onRetry: () => void;
}

interface PendingRollback {
  readonly repoRoot?: string;
  readonly paths: readonly string[];
  readonly includeUntracked: boolean;
  readonly singlePath?: string;
}

interface FileContextMenuState {
  readonly file: UnifiedChangeFile;
  readonly repoRoot?: string;
  readonly canWrite: boolean;
  readonly anchorRect: DOMRect;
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

/**
 * Select repositories belonging to a linked worktree family (main + linked worktrees), including
 * when the current workspace itself is a linked worktree (`kind === "current"` and `isMainWorktree === false`).
 */
export function selectWorktreeRepos(
  repos: readonly GitRepoDescriptor[],
): readonly GitRepoDescriptor[] {
  const hasLinkedWorktree = repos.some(
    (repo) => repo.kind === "worktree" || repo.isMainWorktree === false,
  );
  if (!hasLinkedWorktree) return [];
  const items = repos.filter(
    (repo) => repo.kind === "worktree" || repo.isMainWorktree !== undefined,
  );
  return items.length > 1 ? items : [];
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
  latestCommit,
  stashes,
  stashesLoading,
  stashesError,
  expandedStashSha,
  loadingStashSha,
  stashFilesBySha,
  selectedStashFile,
  t,
  onFileViewModeChange,
  onToggleRepoExpanded,
  onActivateRepo,
  onOpenAddRepo,
  onRemoveWorktree,
  onRefresh,
  onSelectFile,
  onStageFiles,
  onUnstageFiles,
  onDiscardFiles,
  onStashFiles,
  onRefreshStashes,
  onToggleStash,
  onSelectStashFile,
  onCreateStash,
  onApplyStash,
  onPopStash,
  onDropStash,
  onCommit,
  onRequestLatestCommit,
  onDraftCommitMessageWithAi,
  onCopyNotice,
  onRetry,
}: GitSourceControlProps): ReactNode {
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [worktreesExpanded, setWorktreesExpanded] = useState(true);
  const [pendingWorktreeRemove, setPendingWorktreeRemove] = useState<{
    readonly repo: GitRepoDescriptor;
    readonly dirty: boolean;
  } | null>(null);
  const worktreeRepos = useMemo(() => selectWorktreeRepos(repos), [repos]);
  useEffect(() => {
    setPendingWorktreeRemove((prev) =>
      prev && worktreeRepos.some((repo) => repo.repoRoot === prev.repo.repoRoot) ? prev : null,
    );
  }, [worktreeRepos]);
  const [changesExpanded, setChangesExpanded] = useState(true);
  const [untrackedExpanded, setUntrackedExpanded] = useState(false);
  const [stashExpanded, setStashExpanded] = useState(false);
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingRollback, setPendingRollback] = useState<PendingRollback | null>(null);
  const [fileMenu, setFileMenu] = useState<FileContextMenuState | null>(null);
  const stashSectionRef = useRef<HTMLDivElement | null>(null);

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
    setStashExpanded((prev) => {
      const next = !prev;
      if (next) {
        requestAnimationFrame(() => {
          stashSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
      }
      return next;
    });
  }, []);

  const openFileMenuAtRect = useCallback(
    (
      file: UnifiedChangeFile,
      repoRoot: string | undefined,
      canWrite: boolean,
      anchorRect: DOMRect,
    ) => {
      setFileMenu({
        file,
        ...(repoRoot ? { repoRoot } : {}),
        canWrite,
        anchorRect,
      });
    },
    [],
  );

  const handleFileContextMenu = useCallback(
    (
      event: ReactMouseEvent<HTMLDivElement>,
      file: UnifiedChangeFile,
      repoRoot: string | undefined,
      canWrite: boolean,
    ) => {
      event.preventDefault();
      event.stopPropagation();
      openFileMenuAtRect(file, repoRoot, canWrite, new DOMRect(event.clientX, event.clientY, 0, 0));
    },
    [openFileMenuAtRect],
  );

  const fileMenuItems = useMemo<MenuEntry[]>(() => {
    if (!fileMenu) return [];
    const { file, canWrite } = fileMenu;
    const writeDisabled = !canWrite || isBusy || file.isConflicted;
    const items: MenuEntry[] = [];

    if (file.stagedState !== "checked") {
      items.push({
        id: "stage",
        label: t("file.stage"),
        icon: <StageIcon size={13} />,
        disabled: writeDisabled,
      });
    }
    if (file.stagedState !== "unchecked") {
      items.push({
        id: "unstage",
        label: t("file.unstage"),
        icon: <UnstageIcon size={13} />,
        disabled: writeDisabled,
      });
    }
    items.push({
      id: "discard",
      label: t("file.discard"),
      icon: <DiscardIcon size={13} />,
      danger: true,
      disabled: writeDisabled,
    });
    items.push({
      id: "stash",
      label: t("file.stashFile"),
      icon: <StashIcon size={13} />,
      disabled: writeDisabled,
    });
    items.push({ type: "separator", id: "sep-copy" });
    items.push({
      id: "copyPath",
      label: t("file.copyPath"),
      icon: <CopyIcon size={13} />,
    });
    items.push({
      id: "copyName",
      label: t("file.copyName"),
      icon: <CopyIcon size={13} />,
    });
    return items;
  }, [fileMenu, isBusy, t]);

  const handleFileMenuSelect = useCallback(
    (id: string) => {
      const current = fileMenu;
      setFileMenu(null);
      if (!current) return;
      const { file, repoRoot } = current;

      if (id === "stage") {
        handleTogglePaths([file.path], true, repoRoot);
      } else if (id === "unstage") {
        handleTogglePaths([file.path], false, repoRoot);
      } else if (id === "discard") {
        setPendingRollback({
          ...(repoRoot ? { repoRoot } : {}),
          paths: [file.path],
          includeUntracked: file.isUntracked,
          singlePath: file.path,
        });
      } else if (id === "stash") {
        if (repoRoot) onActivateRepo(repoRoot);
        onStashFiles([file.path], file.isUntracked, repoRoot);
      } else if (id === "copyPath") {
        void navigator.clipboard?.writeText(file.path);
        onCopyNotice?.("path");
      } else if (id === "copyName") {
        const slash = file.path.lastIndexOf("/");
        const baseName = slash === -1 ? file.path : file.path.slice(slash + 1);
        void navigator.clipboard?.writeText(baseName);
        onCopyNotice?.("name");
      }
    },
    [fileMenu, handleTogglePaths, onActivateRepo, onCopyNotice, onStashFiles],
  );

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
    const dirHint = showDirHint ? formatCompactDirHint(file.path, 2) : "";
    const blocks = computeDiffStatBlocks(file.additions, file.deletions, 5);
    const hasStats = file.additions > 0 || file.deletions > 0;
    const isMenuOpen =
      fileMenu !== null &&
      fileMenu.file.path === file.path &&
      (fileMenu.repoRoot ?? "") === (repoRoot ?? "");

    return (
      <div
        key={`${repoRoot ?? ""}:${file.path}`}
        className={selected ? `${css.fileRow} ${css.fileRowSelected}` : css.fileRow}
        data-menu-open={isMenuOpen ? "true" : undefined}
        style={{ paddingLeft: `${depth * 14 + 8}px` }}
        role="treeitem"
        aria-selected={selected}
        tabIndex={0}
        title={file.path}
        onClick={() => onSelectFile(file, repoRoot)}
        onContextMenu={(event) => handleFileContextMenu(event, file, repoRoot, canWrite)}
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
        {dirHint && <span className={css.fileDir}>{dirHint}</span>}
        <span className={css.fileRight}>
          {hasStats && (
            <span className={css.fileStats}>
              {file.additions > 0 && <span className={css.statAdd}>+{file.additions}</span>}
              {file.deletions > 0 && <span className={css.statDel}>-{file.deletions}</span>}
              <span className={css.statBar} aria-hidden="true">
                {Array.from({ length: blocks.added }, (_, i) => (
                  <span key={`a-${i}`} className={`${css.statBlock} ${css.statBlockAdd}`} />
                ))}
                {Array.from({ length: blocks.deleted }, (_, i) => (
                  <span key={`d-${i}`} className={`${css.statBlock} ${css.statBlockDel}`} />
                ))}
                {Array.from({ length: blocks.neutral }, (_, i) => (
                  <span key={`n-${i}`} className={`${css.statBlock} ${css.statBlockNeutral}`} />
                ))}
              </span>
            </span>
          )}
          <span className={css.rowActions}>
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
            <Tooltip label={t("file.moreActions")} side="top" portal>
              <button
                type="button"
                className={`${css.rowActionBtn} ${css.moreActionBtn}`}
                aria-label={t("file.moreActions")}
                aria-haspopup="menu"
                aria-expanded={isMenuOpen}
                onClick={(event) => {
                  event.stopPropagation();
                  openFileMenuAtRect(
                    file,
                    repoRoot,
                    canWrite,
                    event.currentTarget.getBoundingClientRect(),
                  );
                }}
              >
                <MoreHorizontalIcon size={13} />
              </button>
            </Tooltip>
          </span>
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
            className={stashExpanded ? `${css.toolBtn} ${css.toolBtnActive}` : css.toolBtn}
            aria-label={t("toolbar.stashChecked")}
            aria-expanded={stashExpanded}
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

      {pendingWorktreeRemove && onRemoveWorktree && (
        <div className={css.confirmBar} role="alert" data-worktree-remove-confirm="">
          <div className={css.confirmText}>
            {pendingWorktreeRemove.dirty
              ? t("worktrees.removeDirtyConfirm", {
                  name: pendingWorktreeRemove.repo.branch ?? pendingWorktreeRemove.repo.name,
                })
              : t("worktrees.removeConfirm", {
                  name: pendingWorktreeRemove.repo.branch ?? pendingWorktreeRemove.repo.name,
                })}
          </div>
          <div className={css.confirmActions}>
            <button
              type="button"
              className={css.confirmDangerBtn}
              disabled={isBusy}
              onClick={() => {
                const { repo, dirty } = pendingWorktreeRemove;
                void onRemoveWorktree(repo, dirty).then((outcome) => {
                  if (outcome.ok) {
                    setPendingWorktreeRemove(null);
                  } else if (outcome.dirty) {
                    setPendingWorktreeRemove({ repo, dirty: true });
                  } else {
                    setPendingWorktreeRemove(null);
                  }
                });
              }}
            >
              {pendingWorktreeRemove.dirty
                ? t("worktrees.removeForceButton")
                : t("worktrees.removeButton")}
            </button>
            <button
              type="button"
              className={css.confirmCancelBtn}
              disabled={isBusy}
              onClick={() => setPendingWorktreeRemove(null)}
            >
              {t("group.cancel")}
            </button>
          </div>
        </div>
      )}

      {/* Scrollable hierarchical changes tree */}
      <div className={css.treeScroll} role="tree" aria-label={t("group.changes")}>
        {!hasAnyVisibleFiles ? (
          <div
            className={
              stashes.length > 0 || stashExpanded
                ? `${css.cleanState} ${css.cleanStateCompact}`
                : css.cleanState
            }
          >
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

        {/* Collapsible Worktrees section (shown when repository has linked worktrees) */}
        {worktreeRepos.length > 0 && (
          <div className={`${css.sectionBlock} ${css.worktreesSection}`} data-worktrees-section="">
            <div
              className={css.rootGroupRow}
              role="treeitem"
              tabIndex={0}
              aria-expanded={worktreesExpanded}
              onClick={() => setWorktreesExpanded((prev) => !prev)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  setWorktreesExpanded((prev) => !prev);
                }
              }}
            >
              <span className={css.chevron}>
                {worktreesExpanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
              </span>
              <GitBranchIcon size={13} className={css.stashHeaderIcon} />
              <span className={css.rootGroupTitle}>{t("worktrees.sectionTitle")}</span>
              <span className={css.stashBadge}>{worktreeRepos.length}</span>
            </div>

            {worktreesExpanded &&
              worktreeRepos.map((repo) => {
                const isActive = repo.repoRoot === activeRepoRoot;
                const label = repo.detached
                  ? (repo.headSha ?? "").slice(0, 7) || repo.name
                  : repo.branch || repo.name;
                const canClean =
                  onRemoveWorktree !== undefined &&
                  repo.kind === "worktree" &&
                  repo.isMainWorktree !== true &&
                  repo.managedWorktree === true;
                return (
                  <div
                    key={repo.repoRoot}
                    className={
                      isActive ? `${css.worktreeRow} ${css.worktreeRowActive}` : css.worktreeRow
                    }
                    role="treeitem"
                    tabIndex={0}
                    aria-selected={isActive}
                    data-worktree-row={repo.repoRoot}
                    title={t("worktrees.switchTooltip", {
                      name: label,
                      path: repo.displayPath,
                    })}
                    onClick={() => onActivateRepo(repo.repoRoot)}
                    onKeyDown={(event) => {
                      if (
                        event.target === event.currentTarget &&
                        (event.key === "Enter" || event.key === " ")
                      ) {
                        event.preventDefault();
                        onActivateRepo(repo.repoRoot);
                      }
                    }}
                  >
                    <GitBranchIcon size={12} className={css.worktreeIcon} />
                    <span className={css.worktreeLabel}>{label}</span>
                    {repo.kind === "current" && (
                      <span className={css.worktreeTag}>{t("worktrees.badgeCurrent")}</span>
                    )}
                    {repo.isMainWorktree === true && (
                      <span className={css.worktreeTag}>{t("worktrees.badgeMain")}</span>
                    )}
                    {repo.managedWorktree === true && (
                      <span className={css.worktreeTagManaged}>{t("worktrees.badgeManaged")}</span>
                    )}
                    {canClean && (
                      <Tooltip label={t("worktrees.removeAction")} side="left" portal>
                        <button
                          type="button"
                          className={css.worktreeRemoveBtn}
                          data-worktree-remove-btn=""
                          disabled={isBusy}
                          aria-label={t("worktrees.removeAction")}
                          onClick={(event) => {
                            event.stopPropagation();
                            setPendingRollback(null);
                            setPendingWorktreeRemove({ repo, dirty: false });
                          }}
                        >
                          <TrashIcon size={12} />
                        </button>
                      </Tooltip>
                    )}
                  </div>
                );
              })}
          </div>
        )}

        {/* Collapsible Stashed Changes section (shown when stashes exist or toolbar toggled) */}
        {(stashes.length > 0 || stashExpanded) && (
          <div ref={stashSectionRef} className={`${css.sectionBlock} ${css.stashSection}`}>
            <div
              className={css.rootGroupRow}
              role="treeitem"
              aria-expanded={stashExpanded}
              onClick={() => setStashExpanded((prev) => !prev)}
            >
              <span className={css.chevron}>
                {stashExpanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
              </span>
              <StashIcon size={13} className={css.stashHeaderIcon} />
              <span className={css.rootGroupTitle}>{t("stash.title")}</span>
              {stashes.length > 0 && <span className={css.stashBadge}>{stashes.length}</span>}
            </div>

            {stashExpanded && (
              <GitStashPanel
                entries={stashes}
                loading={stashesLoading}
                error={stashesError}
                expandedStashSha={expandedStashSha}
                loadingStashSha={loadingStashSha}
                stashFilesBySha={stashFilesBySha}
                selectedStashFile={selectedStashFile}
                canWrite={canWriteActive}
                busyAction={busyAction}
                hasChanges={
                  (activeModel?.tracked.length ?? 0) + (activeModel?.untracked.length ?? 0) > 0
                }
                checkedPaths={activeModel?.stagedPaths ?? []}
                t={t}
                onRefresh={onRefreshStashes}
                onToggleStash={onToggleStash}
                onSelectStashFile={onSelectStashFile}
                onCreateStash={onCreateStash}
                onApplyStash={onApplyStash}
                onPopStash={onPopStash}
                onDropStash={onDropStash}
              />
            )}
          </div>
        )}
      </div>

      {/* Fixed bottom JetBrains-style Commit area */}
      <GitCommitBox
        canWrite={canWriteActive}
        checkedCount={activeModel?.checkedCount ?? 0}
        busyAction={busyAction}
        repoRoot={activeRepo?.repoRoot}
        repoLabel={isMultiRepo ? activeRepo?.name : undefined}
        latestCommit={latestCommit}
        t={t}
        onRequestLatestCommit={onRequestLatestCommit}
        onCommit={onCommit}
        onDraftWithAi={() => onDraftCommitMessageWithAi(activeRepo)}
      />

      <Menu
        open={fileMenu !== null}
        anchor={null}
        portal
        dense
        align="end"
        side="bottom"
        getAnchorRect={() => fileMenu?.anchorRect ?? null}
        items={fileMenuItems}
        onSelect={handleFileMenuSelect}
        onClose={() => setFileMenu(null)}
      />
    </div>
  );
}
