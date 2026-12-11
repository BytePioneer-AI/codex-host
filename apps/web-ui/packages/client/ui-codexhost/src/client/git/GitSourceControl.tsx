/** VS Code-style Source Control panel: single-repo or stacked multi-repo sections. */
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
  CloseIcon,
  DiscardIcon,
  FlatViewIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  GitBranchIcon,
  GitEmptyIcon,
  PullIcon,
  PushIcon,
  RepoIcon,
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
  GitRepoDescriptor,
  GitRepoKind,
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
  readonly keyboardNavDisabled?: boolean;
  readonly t: TranslateNS<"codexhostGit">;
  readonly onFileViewModeChange: (mode: GitFileViewMode) => void;
  readonly onToggleRepoExpanded: (repoRoot: string) => void;
  readonly onActivateRepo: (repoRoot: string) => void;
  readonly onOpenAddRepo: () => void;
  readonly onRemoveRepo: (repo: GitRepoDescriptor) => void;
  readonly onPullRepo: (repoRoot: string) => void;
  readonly onPushRepo: (repoRoot: string) => void;
  readonly onSelectFile: (
    scope: "staged" | "unstaged",
    entry: GitFileEntry,
    repoRoot?: string,
  ) => void;
  readonly onStageFiles: (paths?: readonly string[], repoRoot?: string) => void;
  readonly onUnstageFiles: (paths?: readonly string[], repoRoot?: string) => void;
  readonly onDiscardFiles: (
    paths: readonly string[],
    includeUntracked: boolean,
    repoRoot?: string,
  ) => void;
  readonly onCommit: (
    message: string,
    options?: {
      readonly amend?: boolean;
      readonly push?: boolean;
      readonly repoRoot?: string;
    },
  ) => Promise<boolean>;
  readonly onDraftCommitMessageWithAi: (repo?: GitRepoDescriptor) => void;
  readonly onRetry: () => void;
}

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform ?? "");
const COMMIT_SHORTCUT_LABEL = isMac ? "⌘↵" : "Ctrl+↵";
const MIN_COMMIT_TEXTAREA_HEIGHT = 32;
const MIN_COMPACT_COMMIT_TEXTAREA_HEIGHT = 30;
const MAX_COMMIT_TEXTAREA_HEIGHT = 112;

interface NavigableFileItem {
  readonly key: string;
  readonly repoRoot: string | undefined;
  readonly scope: "staged" | "unstaged";
  readonly entry: GitFileEntry;
}

function makeFileNavKey(
  repoRoot: string | undefined,
  scope: "staged" | "unstaged",
  filePath: string,
): string {
  return `${repoRoot ?? ""}\0${scope}\0${filePath}`;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable || target.closest('[contenteditable="true"]') !== null;
}

function collectVisibleTreeFiles(
  nodes: readonly FileTreeNode[],
  repoRoot: string | undefined,
  scope: "staged" | "unstaged",
  collapsedDirs: ReadonlySet<string>,
  out: NavigableFileItem[],
): void {
  for (const node of nodes) {
    if (node.kind === "file") {
      out.push({
        key: makeFileNavKey(repoRoot, scope, node.entry.path),
        repoRoot,
        scope,
        entry: node.entry,
      });
      continue;
    }
    const dirKey = `${repoRoot ?? ""}:${scope}:dir:${node.path}`;
    if (!collapsedDirs.has(dirKey)) {
      collectVisibleTreeFiles(node.children, repoRoot, scope, collapsedDirs, out);
    }
  }
}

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

function repoKindBadgeText(kind: GitRepoKind, t: TranslateNS<"codexhostGit">): string | undefined {
  switch (kind) {
    case "worktree":
      return t("repos.kindWorktree");
    case "subrepo":
      return t("repos.kindSubrepo");
    case "manual":
      return t("repos.kindManual");
    case "current":
      return undefined;
  }
}

function countRepoChanges(status: WebGitStatusResult | undefined): number {
  if (!status || !status.isGitRepo) return 0;
  return status.staged.length + status.unstaged.length + status.conflicted.length;
}

type PendingDiscard =
  | {
      readonly kind: "all";
      readonly repoRoot?: string;
      readonly paths: readonly string[];
      readonly includeUntracked: boolean;
    }
  | {
      readonly kind: "file";
      readonly repoRoot?: string;
      readonly path: string;
      readonly includeUntracked: boolean;
    };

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

/* ── Reusable Borderless Soft-Fill Commit Composer ───────────────────────── */

interface RepoCommitComposerProps {
  readonly message: string;
  readonly canWrite: boolean;
  readonly isBusy: boolean;
  readonly hasStaged: boolean;
  readonly isClean: boolean;
  readonly compact?: boolean;
  readonly t: TranslateNS<"codexhostGit">;
  readonly onActivate?: () => void;
  readonly onChangeMessage: (value: string) => void;
  readonly onCommit: (
    message: string,
    options?: { readonly amend?: boolean; readonly push?: boolean },
  ) => Promise<boolean>;
  readonly onDraftWithAi: () => void;
}

function RepoCommitComposer({
  message,
  canWrite,
  isBusy,
  hasStaged,
  isClean,
  compact = false,
  t,
  onActivate,
  onChangeMessage,
  onCommit,
  onDraftWithAi,
}: RepoCommitComposerProps): ReactNode {
  const [commitMenuOpen, setCommitMenuOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const commitMenuRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const minHeight = compact ? MIN_COMPACT_COMMIT_TEXTAREA_HEIGHT : MIN_COMMIT_TEXTAREA_HEIGHT;
    el.style.height = "auto";
    const nextHeight = Math.max(minHeight, Math.min(MAX_COMMIT_TEXTAREA_HEIGHT, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [message, compact]);

  useEffect(() => {
    if (!commitMenuOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && commitMenuRef.current?.contains(event.target)) return;
      setCommitMenuOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") setCommitMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [commitMenuOpen]);

  const trimmedMessage = message.trim();
  const canCommit = canWrite && !isBusy && trimmedMessage.length > 0 && hasStaged;
  const showSplitButton =
    !compact || focused || trimmedMessage.length > 0 || hasStaged || commitMenuOpen;

  const submitCommit = async (options?: {
    readonly amend?: boolean;
    readonly push?: boolean;
  }): Promise<void> => {
    setCommitMenuOpen(false);
    if (!canWrite || isBusy) return;
    if (!options?.amend && trimmedMessage.length === 0) return;
    if (!options?.amend && !hasStaged) return;
    const ok = await onCommit(trimmedMessage, options);
    if (ok) onChangeMessage("");
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (canCommit) {
        void submitCommit();
      }
    }
  };

  return (
    <div
      className={compact ? `${css.commitBox} ${css.commitBoxCompact}` : css.commitBox}
      onFocus={() => {
        setFocused(true);
        onActivate?.();
      }}
      onBlur={(event) => {
        const nextTarget = event.relatedTarget;
        if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
        setFocused(false);
      }}
    >
      <div className={css.commitInputCard}>
        <textarea
          ref={textareaRef}
          className={css.commitInput}
          rows={1}
          value={message}
          disabled={!canWrite || isBusy}
          placeholder={t("commit.placeholder", { shortcut: COMMIT_SHORTCUT_LABEL })}
          onChange={(event) => onChangeMessage(event.target.value)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onKeyDown={handleTextareaKeyDown}
        />
        <Tooltip portal side="top" label={t("commit.draftWithAi")}>
          <button
            type="button"
            className={css.aiDraftIconButton}
            aria-label={t("commit.draftWithAi")}
            disabled={isClean}
            onClick={onDraftWithAi}
          >
            <SparkleIcon size={14} />
          </button>
        </Tooltip>
      </div>

      {showSplitButton && (
        <div
          className={css.splitButton}
          data-ready={canCommit ? "true" : "false"}
          ref={commitMenuRef}
          onMouseDown={(event) => {
            event.preventDefault();
          }}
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
      )}
    </div>
  );
}

/* ── Main GitSourceControl Component ─────────────────────────────────────── */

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
  busyRepoRoot,
  canAddRepo,
  keyboardNavDisabled = false,
  t,
  onFileViewModeChange,
  onToggleRepoExpanded,
  onActivateRepo,
  onOpenAddRepo,
  onRemoveRepo,
  onPullRepo,
  onPushRepo,
  onSelectFile,
  onStageFiles,
  onUnstageFiles,
  onDiscardFiles,
  onCommit,
  onDraftCommitMessageWithAi,
  onRetry,
}: GitSourceControlProps): ReactNode {
  const [messagesByRepo, setMessagesByRepo] = useState<Readonly<Record<string, string>>>({});
  const [filterQuery, setFilterQuery] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingDiscard, setPendingDiscard] = useState<PendingDiscard | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fileRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const normalizedFilter = filterQuery.trim().toLowerCase();
  const isMultiRepo = repos.length >= 2;
  const hasAnyRepo = repos.length > 0 || status?.isGitRepo === true;

  const navigableFiles = useMemo<readonly NavigableFileItem[]>(() => {
    if (!hasAnyRepo) return [];
    const result: NavigableFileItem[] = [];

    const appendRepoFiles = (
      repoRoot: string | undefined,
      repoStatus: WebGitStatusResult | undefined,
    ): void => {
      if (!repoStatus || !repoStatus.isGitRepo) return;
      const stagedKey = `${repoRoot ?? ""}:staged`;
      if (repoStatus.staged.length > 0 && !collapsedGroups.has(stagedKey)) {
        const filteredStaged = normalizedFilter
          ? repoStatus.staged.filter((item) => item.path.toLowerCase().includes(normalizedFilter))
          : repoStatus.staged;
        if (fileViewMode === "tree") {
          collectVisibleTreeFiles(
            buildFileTree(filteredStaged),
            repoRoot,
            "staged",
            collapsedDirs,
            result,
          );
        } else {
          for (const entry of filteredStaged) {
            result.push({
              key: makeFileNavKey(repoRoot, "staged", entry.path),
              repoRoot,
              scope: "staged",
              entry,
            });
          }
        }
      }

      const unstagedKey = `${repoRoot ?? ""}:unstaged`;
      if (repoStatus.unstaged.length > 0 && !collapsedGroups.has(unstagedKey)) {
        const filteredUnstaged = normalizedFilter
          ? repoStatus.unstaged.filter((item) => item.path.toLowerCase().includes(normalizedFilter))
          : repoStatus.unstaged;
        if (fileViewMode === "tree") {
          collectVisibleTreeFiles(
            buildFileTree(filteredUnstaged),
            repoRoot,
            "unstaged",
            collapsedDirs,
            result,
          );
        } else {
          for (const entry of filteredUnstaged) {
            result.push({
              key: makeFileNavKey(repoRoot, "unstaged", entry.path),
              repoRoot,
              scope: "unstaged",
              entry,
            });
          }
        }
      }
    };

    if (isMultiRepo) {
      const expandedSet = new Set(expandedRepos);
      for (const repo of repos) {
        if (!expandedSet.has(repo.repoRoot)) continue;
        appendRepoFiles(repo.repoRoot, statusByRepo[repo.repoRoot]);
      }
    } else {
      const singleRoot = repos[0]?.repoRoot ?? status?.repoRoot;
      const singleStatus = (singleRoot ? statusByRepo[singleRoot] : undefined) ?? status;
      appendRepoFiles(singleRoot, singleStatus);
    }

    return result;
  }, [
    hasAnyRepo,
    isMultiRepo,
    repos,
    expandedRepos,
    statusByRepo,
    status,
    collapsedGroups,
    collapsedDirs,
    fileViewMode,
    normalizedFilter,
  ]);

  const navStateRef = useRef({
    navigableFiles,
    selectedTarget,
    onSelectFile,
    keyboardNavDisabled,
    hasPendingDiscard: pendingDiscard !== null,
  });
  navStateRef.current = {
    navigableFiles,
    selectedTarget,
    onSelectFile,
    keyboardNavDisabled,
    hasPendingDiscard: pendingDiscard !== null,
  };

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing
      ) {
        return;
      }

      const current = navStateRef.current;
      if (
        current.keyboardNavDisabled ||
        current.hasPendingDiscard ||
        current.navigableFiles.length === 0
      ) {
        return;
      }
      if (isEditableElement(document.activeElement) || isEditableElement(event.target)) {
        return;
      }

      // Skip when any menu/listbox/modal dialog or Git popover is open.
      if (document.querySelector('[role="menu"], [role="listbox"], [aria-modal="true"]')) {
        return;
      }
      const workbenchRoot = rootRef.current?.closest("[data-git-layout]");
      const activeEl = document.activeElement;
      if (
        activeEl instanceof Element &&
        activeEl !== document.body &&
        activeEl !== document.documentElement &&
        (!workbenchRoot || !workbenchRoot.contains(activeEl))
      ) {
        return;
      }
      if (workbenchRoot?.querySelector('[role="dialog"]')) {
        return;
      }

      const files = current.navigableFiles;
      const sel = current.selectedTarget;
      const currentIndex =
        sel && sel.scope !== "commit"
          ? files.findIndex((item) => {
              const matchesRepo =
                item.repoRoot === undefined ||
                sel.repoRoot === undefined ||
                item.repoRoot === sel.repoRoot;
              return item.scope === sel.scope && item.entry.path === sel.path && matchesRepo;
            })
          : -1;

      const nextIndex =
        event.key === "ArrowDown"
          ? currentIndex === -1
            ? 0
            : Math.min(files.length - 1, currentIndex + 1)
          : currentIndex === -1
            ? files.length - 1
            : Math.max(0, currentIndex - 1);

      event.preventDefault();
      if (nextIndex === currentIndex) return;

      const nextItem = files[nextIndex]!;
      const wasRowFocused =
        document.activeElement instanceof HTMLElement &&
        rootRef.current?.contains(document.activeElement) === true &&
        document.activeElement.getAttribute("role") === "button";

      current.onSelectFile(nextItem.scope, nextItem.entry, nextItem.repoRoot);
      const nextEl = fileRowRefs.current.get(nextItem.key);
      nextEl?.scrollIntoView({ block: "nearest" });
      if (wasRowFocused) {
        nextEl?.focus({ preventScroll: true });
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const setRepoMessage = (repoKey: string, value: string): void => {
    setMessagesByRepo((prev) => (prev[repoKey] === value ? prev : { ...prev, [repoKey]: value }));
  };

  const toggleGroup = (key: string): void => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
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
      onDiscardFiles(
        pendingDiscard.paths,
        pendingDiscard.includeUntracked,
        pendingDiscard.repoRoot,
      );
    } else {
      onDiscardFiles(
        [pendingDiscard.path],
        pendingDiscard.includeUntracked,
        pendingDiscard.repoRoot,
      );
    }
    setPendingDiscard(null);
  };

  // Loading / Remote / No-workspace / Not-repo / Error states (only when 0 repos discovered).
  if (!hasAnyRepo) {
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

    if (statusErrorCode === "git/not-repo" || (status !== undefined && !status.isGitRepo)) {
      return (
        <div className={css.stateBox}>
          <div className={css.stateIconBadge} aria-hidden="true">
            <GitBranchIcon size={20} />
          </div>
          <p className={css.stateTitle}>{t("state.notRepoTitle")}</p>
          <p className={css.stateDescription}>{t("state.notRepoDescription")}</p>
          {canAddRepo && (
            <button type="button" className={css.addRepoCta} onClick={onOpenAddRepo}>
              <FolderPlusIcon size={14} />
              <span>{t("repos.add")}</span>
            </button>
          )}
        </div>
      );
    }

    return null;
  }

  const isBusyGlobal = busyAction !== undefined;

  const renderFileRow = (
    repoRoot: string | undefined,
    scope: "staged" | "unstaged",
    entry: GitFileEntry,
    depth: number,
    showDirInline: boolean,
    canWrite: boolean,
  ): ReactNode => {
    const { dir, name } = splitDirAndName(entry.path);
    const targetMatchesRepo =
      repoRoot === undefined ||
      selectedTarget?.repoRoot === undefined ||
      selectedTarget.repoRoot === repoRoot;
    const selected =
      selectedTarget?.scope === scope && selectedTarget.path === entry.path && targetMatchesRepo;
    const isUntracked = entry.status === "untracked";
    const rowPaddingLeft = depth > 0 ? 10 + depth * 14 : undefined;
    const navKey = makeFileNavKey(repoRoot, scope, entry.path);

    return (
      <div
        key={`${repoRoot ?? ""}:${scope}:${entry.path}`}
        ref={(el) => {
          const map = fileRowRefs.current;
          if (el) map.set(navKey, el);
          else map.delete(navKey);
        }}
        className={selected ? `${css.fileRow} ${css.fileRowSelected}` : css.fileRow}
        style={rowPaddingLeft !== undefined ? { paddingLeft: `${rowPaddingLeft}px` } : undefined}
        role="button"
        tabIndex={0}
        title={entry.path}
        onClick={() => onSelectFile(scope, entry, repoRoot)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelectFile(scope, entry, repoRoot);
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
                    disabled={isBusyGlobal}
                    onClick={() => onUnstageFiles([entry.path], repoRoot)}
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
                      disabled={isBusyGlobal}
                      onClick={() =>
                        setPendingDiscard({
                          kind: "file",
                          ...(repoRoot ? { repoRoot } : {}),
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
                      disabled={isBusyGlobal}
                      onClick={() => onStageFiles([entry.path], repoRoot)}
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
    repoRoot: string | undefined,
    scope: "staged" | "unstaged",
    nodes: readonly FileTreeNode[],
    depth: number,
    canWrite: boolean,
  ): ReactNode => {
    return nodes.map((node) => {
      if (node.kind === "file") {
        return renderFileRow(repoRoot, scope, node.entry, depth, false, canWrite);
      }
      const key = `${repoRoot ?? ""}:${scope}:dir:${node.path}`;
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
          {!collapsed && renderTreeNodes(repoRoot, scope, node.children, depth + 1, canWrite)}
        </div>
      );
    });
  };

  const renderRepoChangeGroups = (
    repoRoot: string | undefined,
    repoStatus: WebGitStatusResult,
    inlineCleanMode: boolean,
  ): ReactNode => {
    const canWrite = repoStatus.canWrite;
    const hasStaged = repoStatus.staged.length > 0;
    const hasUnstaged = repoStatus.unstaged.length > 0;
    const hasConflicts = repoStatus.conflicted.length > 0;
    const isClean = !hasStaged && !hasUnstaged && !hasConflicts;

    const filteredStaged = normalizedFilter
      ? repoStatus.staged.filter((item) => item.path.toLowerCase().includes(normalizedFilter))
      : repoStatus.staged;
    const filteredUnstaged = normalizedFilter
      ? repoStatus.unstaged.filter((item) => item.path.toLowerCase().includes(normalizedFilter))
      : repoStatus.unstaged;

    const stagedKey = `${repoRoot ?? ""}:staged`;
    const unstagedKey = `${repoRoot ?? ""}:unstaged`;
    const stagedOpen = !collapsedGroups.has(stagedKey);
    const changesOpen = !collapsedGroups.has(unstagedKey);

    if (isClean) {
      if (inlineCleanMode) {
        return <div className={css.repoCleanInline}>{t("repos.cleanInline")}</div>;
      }
      return (
        <div className={css.cleanState}>
          <div className={css.cleanIconBadge} aria-hidden="true">
            <CheckIcon size={19} />
          </div>
          <p className={css.stateTitle}>{t("state.cleanTitle")}</p>
          <p className={css.stateDescription}>{t("state.cleanDescription")}</p>
        </div>
      );
    }

    const stagedTree = fileViewMode === "tree" ? buildFileTree(filteredStaged) : [];
    const unstagedTree = fileViewMode === "tree" ? buildFileTree(filteredUnstaged) : [];

    return (
      <>
        {hasConflicts && (
          <div className={css.conflictBanner} role="alert">
            <div className={css.conflictTitle}>
              {t("group.conflicts")} ({repoStatus.conflicted.length})
            </div>
            <p className={css.conflictHint}>
              {t("group.conflictsHint", { count: String(repoStatus.conflicted.length) })}
            </p>
            <div className={css.conflictList}>
              {repoStatus.conflicted.map((entry) => (
                <button
                  key={`${repoRoot ?? ""}:conflict:${entry.path}`}
                  type="button"
                  className={css.conflictFileButton}
                  onClick={() => onSelectFile("unstaged", entry, repoRoot)}
                >
                  <span className={`${css.statusBadge} ${css.badgeConflicted}`}>!</span>
                  <span className={css.conflictPath}>{entry.path}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {hasStaged && (
          <section className={css.group}>
            <GroupHeader
              title={t("group.staged")}
              count={filteredStaged.length}
              totals={repoStatus.stagedTotals}
              expanded={stagedOpen}
              onToggle={() => toggleGroup(stagedKey)}
              actions={
                canWrite ? (
                  <Tooltip portal side="top" label={t("group.unstageAll")}>
                    <button
                      type="button"
                      className={css.groupActionButton}
                      aria-label={t("group.unstageAll")}
                      disabled={isBusyGlobal}
                      onClick={() => onUnstageFiles(undefined, repoRoot)}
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
                  renderTreeNodes(repoRoot, "staged", stagedTree, 0, canWrite)
                ) : (
                  filteredStaged.map((entry) =>
                    renderFileRow(repoRoot, "staged", entry, 0, true, canWrite),
                  )
                )}
              </div>
            )}
          </section>
        )}

        {(hasUnstaged || !inlineCleanMode) && (
          <section className={css.group}>
            <GroupHeader
              title={t("group.changes")}
              count={filteredUnstaged.length}
              totals={repoStatus.unstagedTotals}
              expanded={changesOpen}
              onToggle={() => toggleGroup(unstagedKey)}
              actions={
                canWrite && hasUnstaged ? (
                  <>
                    <Tooltip portal side="top" label={t("group.discardAll")}>
                      <button
                        type="button"
                        className={`${css.groupActionButton} ${css.rowActionDanger}`}
                        aria-label={t("group.discardAll")}
                        disabled={isBusyGlobal}
                        onClick={() =>
                          setPendingDiscard({
                            kind: "all",
                            ...(repoRoot ? { repoRoot } : {}),
                            paths: repoStatus.unstaged.map((item) => item.path),
                            includeUntracked: repoStatus.unstaged.some(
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
                        disabled={isBusyGlobal}
                        onClick={() => onStageFiles(undefined, repoRoot)}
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
                  renderTreeNodes(repoRoot, "unstaged", unstagedTree, 0, canWrite)
                ) : (
                  filteredUnstaged.map((entry) =>
                    renderFileRow(repoRoot, "unstaged", entry, 0, true, canWrite),
                  )
                )}
              </div>
            )}
          </section>
        )}
      </>
    );
  };

  const renderFilterBar = (): ReactNode => (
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
  );

  const renderDiscardBanner = (): ReactNode => {
    if (!pendingDiscard) return null;
    return (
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
            disabled={isBusyGlobal}
            onClick={confirmDiscard}
          >
            {t("group.confirm")}
          </button>
        </div>
      </div>
    );
  };

  /* ── Multi-Repo VS Code Stacked Flat Sections (≥ 2 repos) ─────────────── */
  if (isMultiRepo) {
    const expandedSet = new Set(expandedRepos);
    return (
      <div ref={rootRef} className={css.root}>
        <div className={css.multiFilterWrap}>{renderFilterBar()}</div>
        {renderDiscardBanner()}

        <div className={css.groupsScroll}>
          {repos.map((repo, index) => {
            const repoStatus = statusByRepo[repo.repoRoot];
            const isExpanded = expandedSet.has(repo.repoRoot);
            const isActive = activeRepoRoot === repo.repoRoot;
            const repoChangeCount = countRepoChanges(repoStatus);
            const kindLabel = repoKindBadgeText(repo.kind, t);
            const branchText = repo.detached
              ? (repo.headSha ?? "").slice(0, 7) || "HEAD"
              : repo.branch || "";
            const isRepoBusy = isBusyGlobal && busyRepoRoot === repo.repoRoot;
            const hasStaged = (repoStatus?.staged.length ?? 0) > 0;
            const isClean = repoChangeCount === 0;
            const canWrite = repoStatus?.canWrite ?? repo.canWrite;

            return (
              <section
                key={repo.repoRoot}
                className={
                  index > 0 ? `${css.repoSection} ${css.repoSectionSeparated}` : css.repoSection
                }
                data-repo-active={isActive || undefined}
              >
                <div className={css.repoHeader}>
                  <button
                    type="button"
                    className={css.repoToggle}
                    aria-expanded={isExpanded}
                    title={repo.displayPath}
                    onClick={() => {
                      onActivateRepo(repo.repoRoot);
                      onToggleRepoExpanded(repo.repoRoot);
                    }}
                  >
                    <ChevronDownIcon
                      size={12}
                      className={isExpanded ? css.caret : `${css.caret} ${css.caretCollapsed}`}
                    />
                    <RepoIcon size={13} className={css.repoIcon} />
                    <span className={css.repoName}>{repo.name}</span>
                    {kindLabel && <span className={css.repoKindPill}>{kindLabel}</span>}
                    {branchText && (
                      <span className={css.repoBranch}>
                        <GitBranchIcon size={11} className={css.repoBranchIcon} />
                        <span className={css.repoBranchText}>{branchText}</span>
                      </span>
                    )}
                  </button>

                  <div className={css.repoHeaderRight}>
                    <div className={css.repoQuickActions}>
                      {canWrite && (
                        <>
                          <Tooltip portal side="top" label={t("branch.pull")}>
                            <button
                              type="button"
                              className={css.repoMiniBtn}
                              aria-label={t("branch.pull")}
                              disabled={isBusyGlobal}
                              onClick={() => onPullRepo(repo.repoRoot)}
                            >
                              <PullIcon size={12.5} />
                              {(repoStatus?.behind ?? 0) > 0 && (
                                <span className={css.miniCounter}>{repoStatus?.behind}</span>
                              )}
                            </button>
                          </Tooltip>
                          <Tooltip portal side="top" label={t("branch.push")}>
                            <button
                              type="button"
                              className={css.repoMiniBtn}
                              aria-label={t("branch.push")}
                              disabled={isBusyGlobal}
                              onClick={() => onPushRepo(repo.repoRoot)}
                            >
                              <PushIcon size={12.5} />
                              {(repoStatus?.ahead ?? 0) > 0 && (
                                <span className={css.miniCounter}>{repoStatus?.ahead}</span>
                              )}
                            </button>
                          </Tooltip>
                        </>
                      )}
                      {repo.removable && (
                        <Tooltip portal side="top" label={t("repos.remove")}>
                          <button
                            type="button"
                            className={`${css.repoMiniBtn} ${css.rowActionDanger}`}
                            aria-label={t("repos.remove")}
                            disabled={isBusyGlobal}
                            onClick={() => onRemoveRepo(repo)}
                          >
                            <CloseIcon size={11.5} />
                          </button>
                        </Tooltip>
                      )}
                    </div>

                    {repoChangeCount > 0 && (
                      <span className={css.groupCount}>{repoChangeCount}</span>
                    )}
                  </div>
                </div>

                {isExpanded && (
                  <div className={css.repoBody}>
                    {repoStatus && !isClean && (
                      <RepoCommitComposer
                        message={messagesByRepo[repo.repoRoot] ?? ""}
                        canWrite={canWrite}
                        isBusy={isRepoBusy || isBusyGlobal}
                        hasStaged={hasStaged}
                        isClean={isClean}
                        compact
                        t={t}
                        onActivate={() => onActivateRepo(repo.repoRoot)}
                        onChangeMessage={(val) => setRepoMessage(repo.repoRoot, val)}
                        onCommit={(msg, opts) =>
                          onCommit(msg, { ...opts, repoRoot: repo.repoRoot })
                        }
                        onDraftWithAi={() => onDraftCommitMessageWithAi(repo)}
                      />
                    )}
                    {repoStatus ? (
                      renderRepoChangeGroups(repo.repoRoot, repoStatus, true)
                    ) : (
                      <div className={css.repoCleanInline}>{t("state.loading")}</div>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </div>
    );
  }

  /* ── Single-Repo V3 Layout (100% preserved) ───────────────────────────── */
  const singleRepo = repos[0];
  const singleRoot = singleRepo?.repoRoot ?? status?.repoRoot;
  const singleStatus = (singleRoot ? statusByRepo[singleRoot] : undefined) ?? status;
  if (!singleStatus) return null;

  const canWrite = singleStatus.canWrite;
  const hasStaged = singleStatus.staged.length > 0;
  const hasUnstaged = singleStatus.unstaged.length > 0;
  const hasConflicts = singleStatus.conflicted.length > 0;
  const isClean = !hasStaged && !hasUnstaged && !hasConflicts;
  const singleMsgKey = singleRoot ?? "__default__";

  return (
    <div ref={rootRef} className={css.root}>
      {!canWrite && (
        <div className={css.readOnlyBanner}>{singleStatus.reason || t("state.readOnlyBanner")}</div>
      )}

      <RepoCommitComposer
        message={messagesByRepo[singleMsgKey] ?? ""}
        canWrite={canWrite}
        isBusy={isBusyGlobal}
        hasStaged={hasStaged}
        isClean={isClean}
        t={t}
        onChangeMessage={(val) => setRepoMessage(singleMsgKey, val)}
        onCommit={(msg, opts) =>
          onCommit(msg, { ...opts, ...(singleRoot ? { repoRoot: singleRoot } : {}) })
        }
        onDraftWithAi={() => onDraftCommitMessageWithAi(singleRepo)}
      />

      {renderDiscardBanner()}

      {!isClean && renderFilterBar()}

      <div className={css.groupsScroll}>
        {renderRepoChangeGroups(singleRoot, singleStatus, false)}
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
