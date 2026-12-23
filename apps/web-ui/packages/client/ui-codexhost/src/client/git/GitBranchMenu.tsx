/** Top toolbar: unified search-or-create branch switcher with Worktree switching + pull / push / refresh controls. */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import {
  MenuSurface,
  Tooltip,
  useBackDismiss,
  usePresenceExit,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { GitBusyAction } from "./git-store.ts";
import {
  CheckIcon,
  ChevronDownIcon,
  ClearIcon,
  FolderPlusIcon,
  GitBranchIcon,
  PullIcon,
  PushIcon,
  RefreshIcon,
  SearchIcon,
  StageIcon,
} from "./git-workbench-icons.tsx";
import type {
  GitRepoDescriptor,
  WebGitBranchesResult,
  WebGitStatusResult,
} from "./git-workbench-types.ts";
import css from "./GitBranchMenu.module.css";

/**
 * Lightweight client-side Git branch name validation (mirrors `git check-ref-format --branch`).
 */
export function isValidNewBranchName(rawName: string): boolean {
  const name = rawName.trim();
  if (!name || name === "@" || name === "HEAD") return false;
  if (name.startsWith("-") || name.startsWith(".") || name.startsWith("/")) return false;
  if (name.endsWith(".") || name.endsWith("/") || name.endsWith(".lock")) return false;
  if (
    name.includes("..") ||
    name.includes("//") ||
    name.includes("@{") ||
    name.includes("/.") ||
    name.includes(".lock/")
  ) {
    return false;
  }
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
    const ch = name[i]!;
    if (
      ch === "~" ||
      ch === "^" ||
      ch === ":" ||
      ch === "?" ||
      ch === "*" ||
      ch === "[" ||
      ch === "\\"
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Find another Worktree repository in `repos` that already has `branchName` checked out.
 */
export function findWorktreeForBranch(
  repos: readonly GitRepoDescriptor[] | undefined,
  activeRepoRoot: string | undefined,
  branchName: string,
): GitRepoDescriptor | undefined {
  if (!repos || repos.length === 0 || !branchName) return undefined;
  return repos.find(
    (repo) =>
      repo.repoRoot !== activeRepoRoot &&
      (repo.kind === "worktree" || repo.isMainWorktree === true) &&
      !repo.detached &&
      repo.branch === branchName,
  );
}

export interface GitBranchMenuProps {
  readonly status: WebGitStatusResult | undefined;
  readonly repos?: readonly GitRepoDescriptor[];
  readonly activeRepoRoot?: string;
  readonly activeRepoName?: string;
  readonly branches: WebGitBranchesResult | undefined;
  readonly branchesLoading: boolean;
  readonly branchesError: string | undefined;
  readonly statusLoading: boolean;
  readonly busyAction: GitBusyAction | undefined;
  readonly showAddRepo?: boolean;
  readonly t: TranslateNS<"codexhostGit">;
  readonly onOpenBranches: () => void;
  readonly onOpenAddRepo?: () => void;
  readonly onSelectWorktree?: (repo: GitRepoDescriptor) => void;
  readonly onCheckout: (branch: string, create?: boolean) => Promise<boolean>;
  readonly onPull: () => void;
  readonly onPush: () => void;
  readonly onRefresh: () => void;
}

const POPOVER_EXIT_MS = 140;

export function GitBranchMenu({
  status,
  repos,
  activeRepoRoot,
  activeRepoName,
  branches,
  branchesLoading,
  branchesError,
  statusLoading,
  busyAction,
  showAddRepo = false,
  t,
  onOpenBranches,
  onOpenAddRepo,
  onSelectWorktree,
  onCheckout,
  onPull,
  onPush,
  onRefresh,
}: GitBranchMenuProps): ReactNode {
  const [open, setOpen] = useState(false);
  const { mounted, leaving } = usePresenceExit(open, POPOVER_EXIT_MS);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  useBackDismiss(popoverRef, open, () => setOpen(false));

  const isRepo = status?.isGitRepo === true;
  const canWrite = isRepo && status.canWrite;
  const isBusy = busyAction !== undefined;

  const onOpenBranchesRef = useRef(onOpenBranches);
  onOpenBranchesRef.current = onOpenBranches;

  useEffect(() => {
    if (!open) return;
    onOpenBranchesRef.current();
    const timer = window.setTimeout(() => {
      searchRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && containerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const trimmedQuery = query.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();

  const filteredLocal = useMemo(() => {
    const items = branches?.local ?? [];
    if (!normalizedQuery) return items;
    return items.filter((item) => item.name.toLowerCase().includes(normalizedQuery));
  }, [branches, normalizedQuery]);

  const filteredRemote = useMemo(() => {
    const items = branches?.remote ?? [];
    if (!normalizedQuery) return items;
    return items.filter((item) => item.name.toLowerCase().includes(normalizedQuery));
  }, [branches, normalizedQuery]);

  const exactLocalMatch = useMemo(
    () => (branches?.local ?? []).some((item) => item.name === trimmedQuery),
    [branches, trimmedQuery],
  );

  const canCreateFromQuery =
    canWrite && trimmedQuery.length > 0 && !exactLocalMatch && isValidNewBranchName(trimmedQuery);

  const branchLabel = useMemo(() => {
    if (!isRepo) return t("branch.unknown");
    if (status.detached) {
      return t("branch.detached", { sha: (status.headSha ?? "").slice(0, 7) || "HEAD" });
    }
    return status.branch || t("branch.unknown");
  }, [isRepo, status, t]);

  const handleSelectBranch = async (name: string): Promise<void> => {
    const wtRepo = findWorktreeForBranch(repos, activeRepoRoot, name);
    if (wtRepo && onSelectWorktree) {
      onSelectWorktree(wtRepo);
      setOpen(false);
      setQuery("");
      return;
    }
    if (!canWrite || isBusy) return;
    if (status?.branch === name && !status.detached) {
      setOpen(false);
      return;
    }
    const ok = await onCheckout(name, false);
    if (ok) {
      setOpen(false);
      setQuery("");
    }
  };

  const handleCreateFromQuery = async (): Promise<void> => {
    if (!canCreateFromQuery || isBusy) return;
    const ok = await onCheckout(trimmedQuery, true);
    if (ok) {
      setQuery("");
      setOpen(false);
    }
  };

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return;
    if (
      event.key === "Enter" &&
      canCreateFromQuery &&
      filteredLocal.length === 0 &&
      filteredRemote.length === 0
    ) {
      event.preventDefault();
      void handleCreateFromQuery();
    }
  };

  const branchTooltip = activeRepoName
    ? `${activeRepoName} · ${t("branch.switchTitle")}`
    : t("branch.switchTitle");
  const pullTooltip = activeRepoName ? `${t("branch.pull")} · ${activeRepoName}` : t("branch.pull");
  const pushTooltip = activeRepoName ? `${t("branch.push")} · ${activeRepoName}` : t("branch.push");

  return (
    <div className={css.bar} ref={containerRef}>
      <div className={css.branchPickerWrap}>
        <Tooltip portal side="bottom" label={branchTooltip}>
          <button
            type="button"
            className={open ? `${css.branchButton} ${css.branchButtonOpen}` : css.branchButton}
            disabled={!isRepo}
            aria-expanded={open}
            aria-haspopup="dialog"
            onClick={() => setOpen((prev) => !prev)}
          >
            <GitBranchIcon size={14} className={css.branchIcon} />
            {activeRepoName && (
              <>
                <span className={css.activeRepoName}>{activeRepoName}</span>
                <span className={css.branchSep} aria-hidden="true">
                  ·
                </span>
              </>
            )}
            <span className={css.branchName}>{branchLabel}</span>
            <ChevronDownIcon size={12} className={css.chevron} />
          </button>
        </Tooltip>

        {mounted && (
          <MenuSurface
            ref={popoverRef}
            compact
            material="translucent"
            animateSide="bottom"
            animateAlign="start"
            leaving={leaving}
            className={css.popover}
            role="dialog"
            aria-hidden={leaving || undefined}
            inert={leaving || undefined}
            aria-label={t("branch.switchTitle")}
          >
            <div className={css.searchRow}>
              <div className={css.searchInputWrap}>
                <SearchIcon size={13} className={css.searchIcon} />
                <input
                  ref={searchRef}
                  type="text"
                  className={css.searchInput}
                  disabled={leaving}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={handleSearchKeyDown}
                  placeholder={t("branch.searchPlaceholder")}
                  aria-label={t("branch.searchPlaceholder")}
                />
                {query && (
                  <button
                    type="button"
                    className={css.searchClear}
                    aria-label={t("filter.clear")}
                    onClick={() => setQuery("")}
                  >
                    <ClearIcon size={12} />
                  </button>
                )}
              </div>
            </div>

            <div className={css.branchList}>
              {branchesLoading && !branches && (
                <div className={css.emptyText}>{t("branch.loading")}</div>
              )}
              {branchesError && <div className={css.errorText}>{branchesError}</div>}

              {filteredLocal.length > 0 && (
                <div className={css.branchSection}>
                  <div className={css.sectionHeader}>{t("branch.local")}</div>
                  {filteredLocal.map((branch) => {
                    const wtRepo = findWorktreeForBranch(repos, activeRepoRoot, branch.name);
                    const disabled = wtRepo ? false : !canWrite || isBusy;
                    return (
                      <button
                        key={branch.name}
                        type="button"
                        className={
                          branch.current
                            ? `${css.branchItem} ${css.branchItemActive}`
                            : css.branchItem
                        }
                        title={
                          wtRepo ? t("branch.switchToWorktree", { name: wtRepo.name }) : branch.name
                        }
                        disabled={disabled}
                        onClick={() => void handleSelectBranch(branch.name)}
                      >
                        <span className={css.branchItemCheck} aria-hidden="true">
                          {branch.current ? <CheckIcon size={12} /> : null}
                        </span>
                        <span className={css.branchItemName}>{branch.name}</span>
                        {wtRepo && (
                          <span className={css.worktreeBadge}>{t("branch.worktreeBadge")}</span>
                        )}
                        {(branch.ahead ?? 0) > 0 || (branch.behind ?? 0) > 0 ? (
                          <span className={css.branchCounters}>
                            {(branch.ahead ?? 0) > 0 ? `+${branch.ahead}` : ""}
                            {(branch.behind ?? 0) > 0 ? ` -${branch.behind}` : ""}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              )}

              {filteredRemote.length > 0 && (
                <div className={css.branchSection}>
                  <div className={css.sectionHeader}>{t("branch.remote")}</div>
                  {filteredRemote.map((branch) => (
                    <button
                      key={`remote:${branch.name}`}
                      type="button"
                      className={css.branchItem}
                      disabled={!canWrite || isBusy}
                      onClick={() => void handleSelectBranch(branch.name)}
                    >
                      <span className={css.branchItemCheck} aria-hidden="true" />
                      <span className={css.branchItemName}>{branch.name}</span>
                    </button>
                  ))}
                </div>
              )}

              {!branchesLoading &&
                !branchesError &&
                filteredLocal.length === 0 &&
                filteredRemote.length === 0 &&
                !canCreateFromQuery && <div className={css.emptyText}>{t("branch.empty")}</div>}
            </div>

            {canCreateFromQuery && (
              <div className={css.createFooter}>
                <button
                  type="button"
                  className={css.createActionRow}
                  disabled={isBusy}
                  onClick={() => void handleCreateFromQuery()}
                >
                  <StageIcon size={13} className={css.createActionIcon} />
                  <span className={css.createActionText}>
                    {t("branch.createAndSwitch", { name: trimmedQuery })}
                  </span>
                </button>
              </div>
            )}
          </MenuSurface>
        )}
      </div>

      <div className={css.actions}>
        {showAddRepo && onOpenAddRepo && (
          <Tooltip portal side="bottom" label={t("repos.add")}>
            <button
              type="button"
              className={css.iconButton}
              aria-label={t("repos.add")}
              onClick={onOpenAddRepo}
            >
              <FolderPlusIcon size={14} />
            </button>
          </Tooltip>
        )}

        <Tooltip portal side="bottom" label={pullTooltip}>
          <button
            type="button"
            className={css.syncButton}
            disabled={!canWrite || isBusy}
            aria-label={pullTooltip}
            onClick={onPull}
          >
            <PullIcon size={14} className={busyAction === "pull" ? css.pulse : undefined} />
            {(status?.behind ?? 0) > 0 && (
              <span className={css.counterBadge}>{status?.behind}</span>
            )}
          </button>
        </Tooltip>

        <Tooltip portal side="bottom" label={pushTooltip}>
          <button
            type="button"
            className={css.syncButton}
            disabled={!canWrite || isBusy}
            aria-label={pushTooltip}
            onClick={onPush}
          >
            <PushIcon
              size={14}
              className={
                busyAction === "push" || busyAction === "commitAndPush" ? css.pulse : undefined
              }
            />
            {(status?.ahead ?? 0) > 0 && <span className={css.counterBadge}>{status?.ahead}</span>}
          </button>
        </Tooltip>

        <Tooltip portal side="bottom" label={t("branch.refresh")}>
          <button
            type="button"
            className={css.iconButton}
            disabled={statusLoading}
            aria-label={t("branch.refresh")}
            onClick={onRefresh}
          >
            <RefreshIcon size={14} className={statusLoading ? css.spin : undefined} />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
