/**
 * JetBrains-style "贮藏" (Stash) panel:
 * - Quick create stash bar (optional message, include untracked, checked-only toggle)
 * - Stash entries list with branch tag, relative timestamp, short SHA
 * - Click entry to expand/load files via `commitFiles(sha)`, click file to open diff
 * - Per-entry Apply, Pop, Drop (with inline confirmation before Drop)
 */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import {
  Checkbox,
  FileTypeIcon,
  Tooltip,
  observeComposition,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { GitBusyAction } from "./git-store.ts";
import {
  ApplyStashIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  GitBranchIcon,
  PopStashIcon,
  RefreshIcon,
  StashIcon,
  TrashIcon,
} from "./git-workbench-icons.tsx";
import type {
  GitFileEntry,
  GitFileStatus,
  GitStashEntry,
  WebGitCommitFilesResult,
} from "./git-workbench-types.ts";
import css from "./GitStashPanel.module.css";

export interface GitStashPanelProps {
  readonly entries: readonly GitStashEntry[];
  readonly loading: boolean;
  readonly error: string | undefined;
  readonly expandedStashSha: string | undefined;
  readonly loadingStashSha: string | undefined;
  readonly stashFilesBySha: Readonly<Record<string, WebGitCommitFilesResult | undefined>>;
  readonly selectedStashFile?: { readonly sha: string; readonly path: string };
  readonly canWrite: boolean;
  readonly busyAction: GitBusyAction | undefined;
  readonly hasChanges: boolean;
  readonly checkedPaths: readonly string[];
  readonly t: TranslateNS<"codexhostGit">;
  readonly onRefresh: () => void;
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
}

function formatRelativeTime(iso: string, t: TranslateNS<"codexhostGit">): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return t("commits.relativeNow");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t("commits.relativeMinutes", { n: String(diffMin) });
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return t("commits.relativeHours", { n: String(diffHours) });
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return t("commits.relativeDays", { n: String(diffDays) });
  const diffMonths = Math.floor(diffDays / 30);
  if (diffMonths < 12) return t("commits.relativeMonths", { n: String(diffMonths) });
  return t("commits.relativeYears", { n: String(Math.floor(diffMonths / 12)) });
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

export function GitStashPanel({
  entries,
  loading,
  error,
  expandedStashSha,
  loadingStashSha,
  stashFilesBySha,
  selectedStashFile,
  canWrite,
  busyAction,
  hasChanges,
  checkedPaths,
  t,
  onRefresh,
  onToggleStash,
  onSelectStashFile,
  onCreateStash,
  onApplyStash,
  onPopStash,
  onDropStash,
}: GitStashPanelProps): ReactNode {
  const [message, setMessage] = useState("");
  const [includeUntracked, setIncludeUntracked] = useState(true);
  const [onlyChecked, setOnlyChecked] = useState(false);
  const [pendingDropRef, setPendingDropRef] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);

  useEffect(() => {
    const tracker = observeComposition(document);
    compositionRef.current = tracker;
    return () => {
      tracker.dispose();
      if (compositionRef.current === tracker) compositionRef.current = null;
    };
  }, []);

  const isBusy = busyAction !== undefined;
  const canCreate = canWrite && !isBusy && (onlyChecked ? checkedPaths.length > 0 : hasChanges);

  const submitStash = async (): Promise<void> => {
    if (!canCreate) return;
    const ok = await onCreateStash({
      ...(message.trim() ? { message: message.trim() } : {}),
      ...(onlyChecked ? { paths: checkedPaths } : { includeUntracked }),
    });
    if (ok) {
      setMessage("");
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || compositionRef.current?.guards(event.nativeEvent)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void submitStash();
    }
  };

  return (
    <div className={css.root}>
      <div className={css.createBox}>
        <div className={css.createInputRow}>
          <input
            ref={inputRef}
            type="text"
            className={css.input}
            value={message}
            disabled={!canWrite || isBusy}
            placeholder={t("stash.createPlaceholder")}
            aria-label={t("stash.createPlaceholder")}
            onChange={(event) => setMessage(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          <button
            type="button"
            className={css.createBtn}
            disabled={!canCreate}
            onClick={() => void submitStash()}
          >
            <StashIcon size={13} />
            <span>{t("stash.createAction")}</span>
          </button>
          <Tooltip label={t("toolbar.refresh")} side="bottom" portal>
            <button
              type="button"
              className={css.iconBtn}
              disabled={loading}
              aria-label={t("toolbar.refresh")}
              onClick={onRefresh}
            >
              <RefreshIcon size={13} />
            </button>
          </Tooltip>
        </div>
        <div className={css.createOptions}>
          <Checkbox
            checked={includeUntracked}
            disabled={!canWrite || isBusy || onlyChecked}
            label={t("stash.includeUntracked")}
            className={css.optionCheck}
            onChange={setIncludeUntracked}
          />
          {checkedPaths.length > 0 && (
            <Checkbox
              checked={onlyChecked}
              disabled={!canWrite || isBusy}
              label={`${t("stash.onlyChecked")} (${checkedPaths.length})`}
              className={css.optionCheck}
              onChange={setOnlyChecked}
            />
          )}
        </div>
      </div>

      <div className={css.listScroll}>
        {loading && entries.length === 0 ? (
          <div className={css.stateBox}>{t("stash.loading")}</div>
        ) : error ? (
          <div className={css.stateBox}>
            <div className={css.errorText}>{error}</div>
            <button type="button" className={css.retryBtn} onClick={onRefresh}>
              {t("state.retry")}
            </button>
          </div>
        ) : entries.length === 0 ? (
          <div className={css.stateBox}>
            <StashIcon size={24} className={css.emptyIcon} />
            <div className={css.emptyTitle}>{t("stash.empty")}</div>
            <div className={css.emptyHint}>{t("stash.emptyHint")}</div>
          </div>
        ) : (
          <div className={css.list} role="list">
            {entries.map((entry) => {
              const expanded = expandedStashSha === entry.sha;
              const loadingFiles = loadingStashSha === entry.sha;
              const details = stashFilesBySha[entry.sha];
              const confirmingDrop = pendingDropRef === entry.ref;
              const relTime = formatRelativeTime(entry.authoredAt, t);

              return (
                <div key={entry.sha} className={css.item} role="listitem">
                  <div
                    className={expanded ? `${css.itemRow} ${css.itemRowExpanded}` : css.itemRow}
                    role="button"
                    tabIndex={0}
                    aria-expanded={expanded}
                    onClick={() => onToggleStash(entry.sha)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onToggleStash(entry.sha);
                      }
                    }}
                  >
                    <span className={css.chevron}>
                      {expanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                    </span>
                    <div className={css.itemMain}>
                      <div className={css.itemMessage} title={entry.message}>
                        {entry.message}
                      </div>
                      <div className={css.itemMeta}>
                        {entry.branch && (
                          <span className={css.branchTag}>
                            <GitBranchIcon size={10} />
                            <span>{entry.branch}</span>
                          </span>
                        )}
                        <span className={css.metaSha}>{entry.shortSha}</span>
                        {relTime && <span className={css.metaTime}>{relTime}</span>}
                      </div>
                    </div>

                    {canWrite && (
                      <div className={css.itemActions} onClick={(event) => event.stopPropagation()}>
                        <Tooltip label={t("stash.apply")} side="top" portal>
                          <button
                            type="button"
                            className={css.actionBtn}
                            disabled={isBusy}
                            aria-label={t("stash.apply")}
                            onClick={() => onApplyStash(entry.ref)}
                          >
                            <ApplyStashIcon size={13} />
                          </button>
                        </Tooltip>
                        <Tooltip label={t("stash.pop")} side="top" portal>
                          <button
                            type="button"
                            className={css.actionBtn}
                            disabled={isBusy}
                            aria-label={t("stash.pop")}
                            onClick={() => onPopStash(entry.ref)}
                          >
                            <PopStashIcon size={13} />
                          </button>
                        </Tooltip>
                        <Tooltip label={t("stash.drop")} side="top" portal>
                          <button
                            type="button"
                            className={`${css.actionBtn} ${css.actionBtnDanger}`}
                            disabled={isBusy}
                            aria-label={t("stash.drop")}
                            onClick={() => setPendingDropRef(entry.ref)}
                          >
                            <TrashIcon size={13} />
                          </button>
                        </Tooltip>
                      </div>
                    )}
                  </div>

                  {confirmingDrop && (
                    <div className={css.confirmBar} role="alert">
                      <span className={css.confirmText}>
                        {t("stash.dropConfirm", { message: entry.message })}
                      </span>
                      <div className={css.confirmActions}>
                        <button
                          type="button"
                          className={css.confirmDangerBtn}
                          disabled={isBusy}
                          onClick={() => {
                            setPendingDropRef(null);
                            onDropStash(entry.ref);
                          }}
                        >
                          {t("stash.confirmDrop")}
                        </button>
                        <button
                          type="button"
                          className={css.confirmCancelBtn}
                          onClick={() => setPendingDropRef(null)}
                        >
                          {t("group.cancel")}
                        </button>
                      </div>
                    </div>
                  )}

                  {expanded && (
                    <div className={css.filesWrap}>
                      {loadingFiles ? (
                        <div className={css.filesPlaceholder}>{t("stash.loadingFiles")}</div>
                      ) : !details || details.files.length === 0 ? (
                        <div className={css.filesPlaceholder}>{t("stash.noFiles")}</div>
                      ) : (
                        details.files.map((file) => {
                          const selected =
                            selectedStashFile?.sha === entry.sha &&
                            selectedStashFile.path === file.path;
                          const slash = file.path.lastIndexOf("/");
                          const dir = slash === -1 ? "" : file.path.slice(0, slash);
                          const name = slash === -1 ? file.path : file.path.slice(slash + 1);

                          return (
                            <button
                              key={file.path}
                              type="button"
                              className={
                                selected ? `${css.fileRow} ${css.fileRowSelected}` : css.fileRow
                              }
                              title={file.path}
                              onClick={() => onSelectStashFile(entry.sha, file, entry.ref)}
                            >
                              <FileTypeIcon path={file.path} size={14} className={css.fileIcon} />
                              <span className={css.fileName} data-status={file.status}>
                                {name}
                              </span>
                              {dir && <span className={css.fileDir}>{dir}</span>}
                              <span className={css.fileStatus} data-status={file.status}>
                                {statusLetter(file.status)}
                              </span>
                            </button>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
