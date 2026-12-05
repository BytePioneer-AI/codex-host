/** Top toolbar: branch switcher popover + pull / push / refresh controls. */
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import { Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import type { GitBusyAction } from "./git-store.ts";
import type { WebGitBranchesResult, WebGitStatusResult } from "./git-workbench-types.ts";
import css from "./GitBranchMenu.module.css";

function GitBranchIcon({
  size = 14,
  className,
}: {
  readonly size?: number;
  readonly className?: string;
}): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <circle cx="4.5" cy="3.5" r="1.75" />
      <circle cx="4.5" cy="12.5" r="1.75" />
      <circle cx="11.5" cy="5.5" r="1.75" />
      <path d="M4.5 5.25V10.75" />
      <path d="M11.5 7.25C11.5 9.25 9.8 10 6.25 10.25" />
    </svg>
  );
}

export interface GitBranchMenuProps {
  readonly status: WebGitStatusResult | undefined;
  readonly branches: WebGitBranchesResult | undefined;
  readonly branchesLoading: boolean;
  readonly branchesError: string | undefined;
  readonly statusLoading: boolean;
  readonly busyAction: GitBusyAction | undefined;
  readonly t: TranslateNS<"codexhostGit">;
  readonly onOpenBranches: () => void;
  readonly onCheckout: (branch: string, create?: boolean) => Promise<boolean>;
  readonly onPull: () => void;
  readonly onPush: () => void;
  readonly onRefresh: () => void;
}

export function GitBranchMenu({
  status,
  branches,
  branchesLoading,
  branchesError,
  statusLoading,
  busyAction,
  t,
  onOpenBranches,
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

  return (
    <div className={css.bar} ref={containerRef}>
      <div className={css.branchPickerWrap}>
        <Tooltip portal side="bottom" label={t("branch.switchTitle")}>
          <button
            type="button"
            className={css.branchButton}
            disabled={!isRepo}
            aria-expanded={open}
            aria-haspopup="dialog"
            onClick={() => setOpen((prev) => !prev)}
          >
            <GitBranchIcon size={14} className={css.branchIcon} />
            <span className={css.branchName}>{branchLabel}</span>
            <ChevronDownGlyph />
          </button>
        </Tooltip>

        {open && (
          <div className={css.popover} role="dialog" aria-label={t("branch.switchTitle")}>
            <div className={css.searchRow}>
              <input
                ref={searchRef}
                type="text"
                className={css.searchInput}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("branch.searchPlaceholder")}
              />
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
                        {branch.current ? "✓" : ""}
                      </span>
                      <span className={css.branchItemName}>{branch.name}</span>
                      {(branch.ahead ?? 0) > 0 || (branch.behind ?? 0) > 0 ? (
                        <span className={css.branchCounters}>
                          {(branch.ahead ?? 0) > 0 ? `↑${branch.ahead}` : ""}
                          {(branch.behind ?? 0) > 0 ? ` ↓${branch.behind}` : ""}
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
        <Tooltip portal side="bottom" label={t("branch.pull")}>
          <button
            type="button"
            className={css.syncButton}
            disabled={!canWrite || isBusy}
            aria-label={t("branch.pull")}
            onClick={onPull}
          >
            <PullGlyph spinning={busyAction === "pull"} />
            {(status?.behind ?? 0) > 0 && (
              <span className={css.counterBadge}>↓{status?.behind}</span>
            )}
          </button>
        </Tooltip>

        <Tooltip portal side="bottom" label={t("branch.push")}>
          <button
            type="button"
            className={css.syncButton}
            disabled={!canWrite || isBusy}
            aria-label={t("branch.push")}
            onClick={onPush}
          >
            <PushGlyph spinning={busyAction === "push" || busyAction === "commitAndPush"} />
            {(status?.ahead ?? 0) > 0 && <span className={css.counterBadge}>↑{status?.ahead}</span>}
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
            <RefreshGlyph spinning={statusLoading} />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

function ChevronDownGlyph(): ReactNode {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={css.chevron}
    >
      <path d="M3 4.5L6 7.5L9 4.5" />
    </svg>
  );
}

function PullGlyph({ spinning }: { readonly spinning: boolean }): ReactNode {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={spinning ? css.pulse : undefined}
    >
      <path d="M8 2.5V11.5" />
      <path d="M4.5 8.5L8 12L11.5 8.5" />
      <path d="M3 13.5H13" />
    </svg>
  );
}

function PushGlyph({ spinning }: { readonly spinning: boolean }): ReactNode {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={spinning ? css.pulse : undefined}
    >
      <path d="M8 13.5V4.5" />
      <path d="M4.5 7.5L8 4L11.5 7.5" />
      <path d="M3 2.5H13" />
    </svg>
  );
}

function RefreshGlyph({ spinning }: { readonly spinning: boolean }): ReactNode {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={spinning ? css.spin : undefined}
    >
      <path d="M13 8A5 5 0 1 1 11.4 4.3" />
      <path d="M13 2.75V5.25H10.5" />
    </svg>
  );
}
