/** Top toolbar: branch switcher popover + pull / push / refresh controls. */
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import { Tooltip, useBackDismiss } from "@deepseek-ai/dsh-client-ui-primitives";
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
} from "./git-workbench-icons.tsx";
import type { WebGitBranchesResult, WebGitStatusResult } from "./git-workbench-types.ts";
import css from "./GitBranchMenu.module.css";

export interface GitBranchMenuProps {
  readonly status: WebGitStatusResult | undefined;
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
  readonly onCheckout: (branch: string, create?: boolean) => Promise<boolean>;
  readonly onPull: () => void;
  readonly onPush: () => void;
  readonly onRefresh: () => void;
}

export function GitBranchMenu({
  status,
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
  onCheckout,
  onPull,
  onPush,
  onRefresh,
}: GitBranchMenuProps): ReactNode {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [newBranchName, setNewBranchName] = useState("");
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

  const normalizedQuery = query.trim().toLowerCase();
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

  const branchLabel = useMemo(() => {
    if (!isRepo) return t("branch.unknown");
    if (status.detached) {
      return t("branch.detached", { sha: (status.headSha ?? "").slice(0, 7) || "HEAD" });
    }
    return status.branch || t("branch.unknown");
  }, [isRepo, status, t]);

  const handleSelectBranch = async (name: string): Promise<void> => {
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

  const handleCreateBranch = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const trimmed = newBranchName.trim();
    if (!trimmed || !canWrite || isBusy) return;
    const ok = await onCheckout(trimmed, true);
    if (ok) {
      setNewBranchName("");
      setQuery("");
      setOpen(false);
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

        {open && (
          <div
            ref={popoverRef}
            className={css.popover}
            role="dialog"
            aria-label={t("branch.switchTitle")}
          >
            <div className={css.searchRow}>
              <div className={css.searchInputWrap}>
                <SearchIcon size={13} className={css.searchIcon} />
                <input
                  ref={searchRef}
                  type="text"
                  className={css.searchInput}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t("branch.searchPlaceholder")}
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

            {canWrite && (
              <form className={css.createForm} onSubmit={(event) => void handleCreateBranch(event)}>
                <label className={css.createLabel}>{t("branch.createLabel")}</label>
                <div className={css.createRow}>
                  <input
                    type="text"
                    className={css.createInput}
                    value={newBranchName}
                    onChange={(event) => setNewBranchName(event.target.value)}
                    placeholder={t("branch.createPlaceholder")}
                    disabled={isBusy}
                  />
                  <button
                    type="submit"
                    className={css.createButton}
                    disabled={isBusy || newBranchName.trim().length === 0}
                  >
                    {t("branch.createAction")}
                  </button>
                </div>
              </form>
            )}

            <div className={css.branchList}>
              {branchesLoading && !branches && (
                <div className={css.emptyText}>{t("branch.loading")}</div>
              )}
              {branchesError && <div className={css.errorText}>{branchesError}</div>}

              {filteredLocal.length > 0 && (
                <div className={css.branchSection}>
                  <div className={css.sectionHeader}>{t("branch.local")}</div>
                  {filteredLocal.map((branch) => (
                    <button
                      key={branch.name}
                      type="button"
                      className={
                        branch.current
                          ? `${css.branchItem} ${css.branchItemActive}`
                          : css.branchItem
                      }
                      disabled={!canWrite || isBusy}
                      onClick={() => void handleSelectBranch(branch.name)}
                    >
                      <span className={css.branchItemCheck} aria-hidden="true">
                        {branch.current ? <CheckIcon size={12} /> : null}
                      </span>
                      <span className={css.branchItemName}>{branch.name}</span>
                      {(branch.ahead ?? 0) > 0 || (branch.behind ?? 0) > 0 ? (
                        <span className={css.branchCounters}>
                          {(branch.ahead ?? 0) > 0 ? `+${branch.ahead}` : ""}
                          {(branch.behind ?? 0) > 0 ? ` -${branch.behind}` : ""}
                        </span>
                      ) : null}
                    </button>
                  ))}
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
                filteredRemote.length === 0 && (
                  <div className={css.emptyText}>{t("branch.empty")}</div>
                )}
            </div>
          </div>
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
