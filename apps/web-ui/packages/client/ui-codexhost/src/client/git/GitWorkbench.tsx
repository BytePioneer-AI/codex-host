/**
 * Main VS Code-style Git workbench shell (loaded lazily via `LazyGitBody`).
 *
 * Coordinates responsive master-detail layout, event-driven refresh triggers
 * (mount/activation, throttled focus/visibility, session turn completion),
 * Source Control actions, Commit Graph browsing, and chat composer feedback.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import { GitBranchMenu } from "./GitBranchMenu.tsx";
import { GitSourceControl } from "./GitSourceControl.tsx";
import { GitCommitGraphSlot, GitDiffViewSlot } from "./git-view-slots.tsx";
import type { GitWorkbenchStore } from "./git-store.ts";
import type {
  GitCommitGraphLabels,
  GitDiffLineComment,
  GitDiffTarget,
  GitDiffViewLabels,
  GitFileEntry,
  WebGitStatusResult,
} from "./git-workbench-types.ts";
import css from "./GitWorkbench.module.css";

function totalGitChangesCount(status: WebGitStatusResult | undefined): number {
  if (!status || !status.isGitRepo) return 0;
  return status.staged.length + status.unstaged.length + status.conflicted.length;
}

function findFirstWorkingTarget(status: WebGitStatusResult | undefined): GitDiffTarget | undefined {
  if (!status || !status.isGitRepo) return undefined;
  const firstUnstaged = status.unstaged[0];
  if (firstUnstaged) return { scope: "unstaged", path: firstUnstaged.path };
  const firstStaged = status.staged[0];
  if (firstStaged) return { scope: "staged", path: firstStaged.path };
  return undefined;
}

function buildGitDiffViewLabels(t: TranslateNS<"codexhostGit">): GitDiffViewLabels {
  return {
    back: t("diff.back"),
    unified: t("diff.unified"),
    split: t("diff.split"),
    loading: t("diff.loading"),
    empty: t("diff.empty"),
    binaryFile: t("diff.binaryFile"),
    tooLargeTitle: t("diff.tooLargeTitle", { lines: "{lines}" }),
    tooLargeDescription: t("diff.tooLargeDescription"),
    forceLoad: t("diff.forceLoad"),
    expandContext: t("diff.expandContext"),
    addComment: t("diff.addComment"),
    commentRangeHint: t("diff.commentRangeHint"),
    commentPlaceholder: t("diff.commentPlaceholder"),
    sendToChat: t("diff.sendToChat"),
    cancel: t("diff.cancel"),
    stagedBadge: t("diff.stagedBadge"),
    unstagedBadge: t("diff.unstagedBadge"),
    commitBadge: t("diff.commitBadge"),
  };
}

function buildGitCommitGraphLabels(t: TranslateNS<"codexhostGit">): GitCommitGraphLabels {
  return {
    loading: t("commits.loading"),
    empty: t("commits.empty"),
    loadMore: t("commits.loadMore"),
    loadingMore: t("commits.loadingMore"),
    loadingFiles: t("commits.loadingFiles"),
    noFiles: t("commits.noFiles"),
    filesChanged: (count: number) => t("commits.filesChanged", { count: String(count) }),
    mergeCommit: t("commits.mergeCommit"),
    copySha: t("commits.copySha"),
    copiedSha: t("commits.copiedSha"),
    relativeNow: t("commits.relativeNow"),
    relativeMinutes: (n: number) => t("commits.relativeMinutes", { n: String(n) }),
    relativeHours: (n: number) => t("commits.relativeHours", { n: String(n) }),
    relativeDays: (n: number) => t("commits.relativeDays", { n: String(n) }),
    relativeMonths: (n: number) => t("commits.relativeMonths", { n: String(n) }),
    relativeYears: (n: number) => t("commits.relativeYears", { n: String(n) }),
  };
}

const WIDE_LAYOUT_BREAKPOINT = 680;
const DEFAULT_SIDEBAR_WIDTH = 300;
const MIN_SIDEBAR_WIDTH = 220;
const MAX_SIDEBAR_WIDTH = 480;
const MIN_DIFF_PANE_WIDTH = 280;

export interface GitWorkbenchInjected {
  readonly store: GitWorkbenchStore;
  readonly insertTextToChat: (sessionId: string, text: string) => boolean;
  readonly getLocale: () => string;
}

export type GitWorkbenchProps = PropsRuntime<"sidebar.right.pane.tab"> &
  PropsLocale<"codexhostGit"> &
  GitWorkbenchInjected;

function inferCodeFenceLang(filePath: string): string {
  const dot = filePath.lastIndexOf(".");
  if (dot === -1) return "";
  const ext = filePath.slice(dot + 1).toLowerCase();
  const known: Readonly<Record<string, string>> = {
    ts: "ts",
    tsx: "tsx",
    mts: "ts",
    cts: "ts",
    js: "js",
    jsx: "jsx",
    mjs: "js",
    cjs: "js",
    json: "json",
    css: "css",
    scss: "scss",
    html: "html",
    md: "md",
    py: "python",
    rs: "rust",
    go: "go",
    java: "java",
    kt: "kotlin",
    swift: "swift",
    sh: "bash",
    zsh: "bash",
    yml: "yaml",
    yaml: "yaml",
    toml: "toml",
    sql: "sql",
    xml: "xml",
  };
  return known[ext] ?? "";
}

export function formatDiffCommentForChat(comment: GitDiffLineComment, locale: string): string {
  const isZh = locale.toLowerCase().startsWith("zh");
  const rangeText =
    comment.lineStart === comment.lineEnd
      ? isZh
        ? `第 ${comment.lineStart} 行`
        : `line ${comment.lineStart}`
      : isZh
        ? `第 ${comment.lineStart}-${comment.lineEnd} 行`
        : `lines ${comment.lineStart}-${comment.lineEnd}`;
  const header = isZh
    ? `关于 \`${comment.path}\` ${rangeText}：`
    : `About \`${comment.path}\` ${rangeText}:`;
  const trimmedSnippet = comment.codeSnippet.trimEnd();
  const trimmedNote = comment.note.trim();
  if (!trimmedSnippet) {
    return `${header}\n${trimmedNote}`;
  }
  const lang = inferCodeFenceLang(comment.path);
  return `${header}\n\`\`\`${lang}\n${trimmedSnippet}\n\`\`\`\n${trimmedNote}`;
}

export function GitWorkbench({
  sessionId,
  useTabInfo,
  useSessionStatus,
  t,
  store,
  insertTextToChat,
  getLocale,
}: GitWorkbenchProps): ReactNode {
  const { tab } = useTabInfo();
  const isVisible = tab.visible;
  const sessionRunning = useSessionStatus((map) => map.get(sessionId)?.running === true);

  const state = useSyncExternalStore(
    useCallback((listener) => store.subscribe(sessionId, listener), [store, sessionId]),
    useCallback(() => store.getSnapshot(sessionId), [store, sessionId]),
    useCallback(() => store.getSnapshot(sessionId), [store, sessionId]),
  );

  const prefs = useSyncExternalStore(
    store.subscribePreferences,
    store.getPreferences,
    store.getPreferences,
  );

  const rootRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [sidebarWidth, setSidebarWidth] = useState<number>(DEFAULT_SIDEBAR_WIDTH);
  const [resizing, setResizing] = useState(false);
  const [mobileShowingDiff, setMobileShowingDiff] = useState(false);

  const isWide = containerWidth >= WIDE_LAYOUT_BREAKPOINT;

  // Measure container width for responsive master-detail vs mobile single-pane switching.
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const updateWidth = (): void => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 0) setContainerWidth(next);
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = Math.round(entries[0]?.contentRect.width ?? 0);
      if (width > 0) setContainerWidth(width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Reset mobile diff view if selection is cleared (e.g. after commit or discard).
  useEffect(() => {
    if (!state.selectedTarget) {
      setMobileShowingDiff(false);
    }
  }, [state.selectedTarget]);

  // Initial fetch & fetch when the Git tab becomes visible.
  useEffect(() => {
    if (!isVisible) return;
    const current = store.getSnapshot(sessionId);
    void store.refreshStatus(sessionId, {
      silent: current.status !== undefined,
      refreshDiff: current.selectedTarget !== undefined,
    });
    if (current.activeSection === "commits" && !current.commitsLoaded && !current.commitsLoading) {
      void store.loadCommits(sessionId);
    }
  }, [isVisible, sessionId, store]);

  // Register right-sidebar native refresh command (Cmd/Ctrl+R).
  useEffect(() => {
    return tab.actions.bindCommands({
      refresh: () => {
        void store.refreshAll(sessionId);
      },
    });
  }, [tab.actions, sessionId, store]);

  // Throttled refresh on tab/window focus recovery, only while Git tab is visible.
  useEffect(() => {
    if (!isVisible) return;
    const onRecover = (): void => {
      if (document.visibilityState === "visible") {
        void store.refreshStatusThrottled(sessionId);
      }
    };
    document.addEventListener("visibilitychange", onRecover);
    window.addEventListener("focus", onRecover);
    return () => {
      document.removeEventListener("visibilitychange", onRecover);
      window.removeEventListener("focus", onRecover);
    };
  }, [isVisible, sessionId, store]);

  // Refresh quietly once when the active session transitions from running -> idle.
  const prevRunningRef = useRef<boolean>(sessionRunning);
  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = sessionRunning;
    if (wasRunning && !sessionRunning && isVisible) {
      void store.refreshAfterSessionTurn(sessionId);
    }
  }, [sessionRunning, isVisible, sessionId, store]);

  // Auto-select the first changed file in wide master-detail mode when nothing is selected yet.
  useEffect(() => {
    if (!isWide || state.activeSection !== "changes") return;
    if (state.selectedTarget !== undefined) return;
    const first = findFirstWorkingTarget(state.status);
    if (first) {
      void store.selectTarget(sessionId, first);
    }
  }, [isWide, state.activeSection, state.selectedTarget, state.status, sessionId, store]);

  // Auto-dismiss non-error notices after 4 seconds.
  useEffect(() => {
    const notice = state.notice;
    if (!notice || notice.tone === "error") return;
    const timer = window.setTimeout(() => {
      if (store.getSnapshot(sessionId).notice?.id === notice.id) {
        store.clearNotice(sessionId);
      }
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [state.notice, sessionId, store]);

  // Resizable splitter drag handling in wide mode.
  const startResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!isWide) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = sidebarWidth;
      const maxAllowed = Math.max(
        MIN_SIDEBAR_WIDTH,
        Math.min(MAX_SIDEBAR_WIDTH, containerWidth - MIN_DIFF_PANE_WIDTH),
      );
      setResizing(true);

      const onMove = (moveEvent: PointerEvent): void => {
        const delta = moveEvent.clientX - startX;
        const clamped = Math.max(MIN_SIDEBAR_WIDTH, Math.min(maxAllowed, startWidth + delta));
        setSidebarWidth(clamped);
      };
      const onUp = (): void => {
        setResizing(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [isWide, sidebarWidth, containerWidth],
  );

  const handleSelectWorkingFile = useCallback(
    (scope: "staged" | "unstaged", entry: GitFileEntry) => {
      void store.selectTarget(sessionId, { scope, path: entry.path });
      if (!isWide) setMobileShowingDiff(true);
    },
    [store, sessionId, isWide],
  );

  const handleSelectCommitFile = useCallback(
    (sha: string, file: GitFileEntry) => {
      void store.selectCommitFile(sessionId, sha, file);
      if (!isWide) setMobileShowingDiff(true);
    },
    [store, sessionId, isWide],
  );

  const handleCheckout = useCallback(
    async (branch: string, create?: boolean): Promise<boolean> => {
      const checkedOut = await store.checkout(sessionId, branch, { create });
      if (checkedOut) {
        store.showNotice(
          sessionId,
          "success",
          t(create ? "notice.createdBranch" : "notice.checkedOut", { branch: checkedOut }),
        );
        return true;
      }
      return false;
    },
    [store, sessionId, t],
  );

  const handlePull = useCallback(() => {
    void store.pull(sessionId).then((ok) => {
      if (ok) store.showNotice(sessionId, "success", t("notice.pulled"));
    });
  }, [store, sessionId, t]);

  const handlePush = useCallback(() => {
    void store.push(sessionId).then((ok) => {
      if (ok) store.showNotice(sessionId, "success", t("notice.pushed"));
    });
  }, [store, sessionId, t]);

  const handleCommit = useCallback(
    async (
      message: string,
      options?: { readonly amend?: boolean; readonly push?: boolean },
    ): Promise<boolean> => {
      const result = await store.commit(sessionId, message, options);
      if (!result) return false;
      store.showNotice(
        sessionId,
        "success",
        t(options?.push ? "notice.committedAndPushed" : "notice.committed", {
          sha: result.shortSha,
        }),
      );
      return true;
    },
    [store, sessionId, t],
  );

  const handleDiscard = useCallback(
    (paths: readonly string[], includeUntracked: boolean) => {
      void store.discard(sessionId, paths, { includeUntracked }).then((ok) => {
        if (ok) store.showNotice(sessionId, "info", t("notice.discarded"));
      });
    },
    [store, sessionId, t],
  );

  const handleDraftCommitMessageWithAi = useCallback(() => {
    const ok = insertTextToChat(sessionId, t("commit.draftPrompt"));
    store.showNotice(
      sessionId,
      ok ? "info" : "error",
      t(ok ? "notice.addedToChat" : "notice.chatUnavailable"),
    );
  }, [insertTextToChat, sessionId, store, t]);

  const handleSendCommentToChat = useCallback(
    (comment: GitDiffLineComment) => {
      const formatted = formatDiffCommentForChat(comment, getLocale());
      const ok = insertTextToChat(sessionId, formatted);
      store.showNotice(
        sessionId,
        ok ? "info" : "error",
        t(ok ? "notice.addedToChat" : "notice.chatUnavailable"),
      );
    },
    [getLocale, insertTextToChat, sessionId, store, t],
  );

  const diffLabels = useMemo(() => buildGitDiffViewLabels(t), [t]);
  const commitLabels = useMemo(() => buildGitCommitGraphLabels(t), [t]);
  const changeCount = totalGitChangesCount(state.status);
  const selectedCommitFile =
    state.selectedTarget?.scope === "commit"
      ? { sha: state.selectedTarget.sha, path: state.selectedTarget.path }
      : undefined;

  const handleOpenBranches = useCallback(() => {
    void store.loadBranches(sessionId);
  }, [store, sessionId]);

  const handleRefresh = useCallback(() => {
    void store.refreshAll(sessionId);
  }, [store, sessionId]);

  const isRepo = state.status?.isGitRepo === true;
  const clampedSidebarWidth = isWide
    ? Math.max(
        MIN_SIDEBAR_WIDTH,
        Math.min(sidebarWidth, Math.max(MIN_SIDEBAR_WIDTH, containerWidth - MIN_DIFF_PANE_WIDTH)),
      )
    : undefined;

  const listPane = (
    <div
      className={css.sidebarPane}
      style={isWide ? { width: `${clampedSidebarWidth}px` } : undefined}
    >
      <GitBranchMenu
        status={state.status}
        branches={state.branches}
        branchesLoading={state.branchesLoading}
        branchesError={state.branchesError}
        statusLoading={state.statusLoading}
        busyAction={state.busyAction}
        t={t}
        onOpenBranches={handleOpenBranches}
        onCheckout={handleCheckout}
        onPull={handlePull}
        onPush={handlePush}
        onRefresh={handleRefresh}
      />

      {isRepo && (
        <div className={css.sectionTabs} role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={state.activeSection === "changes"}
            className={
              state.activeSection === "changes"
                ? `${css.sectionTab} ${css.sectionTabActive}`
                : css.sectionTab
            }
            onClick={() => store.setActiveSection(sessionId, "changes")}
          >
            <span>{t("tabs.changes")}</span>
            {changeCount > 0 && <span className={css.tabBadge}>{changeCount}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={state.activeSection === "commits"}
            className={
              state.activeSection === "commits"
                ? `${css.sectionTab} ${css.sectionTabActive}`
                : css.sectionTab
            }
            onClick={() => store.setActiveSection(sessionId, "commits")}
          >
            <span>{t("tabs.commits")}</span>
          </button>
        </div>
      )}

      {state.notice && (
        <div
          className={`${css.noticeBar} ${
            state.notice.tone === "error"
              ? css.noticeError
              : state.notice.tone === "success"
                ? css.noticeSuccess
                : css.noticeInfo
          }`}
          role={state.notice.tone === "error" ? "alert" : "status"}
        >
          <span className={css.noticeText}>{state.notice.text}</span>
          <button
            type="button"
            className={css.noticeClose}
            aria-label={t("notice.dismiss")}
            onClick={() => store.clearNotice(sessionId)}
          >
            ×
          </button>
        </div>
      )}

      {!isRepo || state.activeSection === "changes" ? (
        <GitSourceControl
          status={state.status}
          statusLoading={state.statusLoading}
          statusError={state.statusError}
          statusErrorCode={state.statusErrorCode}
          selectedTarget={state.selectedTarget}
          fileViewMode={prefs.fileViewMode}
          busyAction={state.busyAction}
          t={t}
          onFileViewModeChange={(mode) => store.setFileViewMode(mode)}
          onSelectFile={handleSelectWorkingFile}
          onStageFiles={(paths) => void store.stage(sessionId, paths)}
          onUnstageFiles={(paths) => void store.unstage(sessionId, paths)}
          onDiscardFiles={handleDiscard}
          onCommit={handleCommit}
          onDraftCommitMessageWithAi={handleDraftCommitMessageWithAi}
          onRetry={() => void store.refreshStatus(sessionId)}
        />
      ) : (
        <GitCommitGraphSlot
          commits={state.commits}
          loading={state.commitsLoading}
          hasMore={state.commitsHasMore}
          loadingMore={state.commitsLoadingMore}
          error={state.commitsError}
          expandedCommitSha={state.expandedCommitSha}
          commitFilesBySha={state.commitFilesBySha}
          loadingCommitSha={state.loadingCommitSha}
          selectedCommitFile={selectedCommitFile}
          onToggleCommit={(sha) => void store.toggleCommit(sessionId, sha)}
          onSelectCommitFile={handleSelectCommitFile}
          onLoadMore={() => void store.loadCommits(sessionId)}
          labels={commitLabels}
        />
      )}
    </div>
  );

  const diffPane = (
    <div className={css.diffPane}>
      <GitDiffViewSlot
        diff={state.diff}
        loading={state.diffLoading}
        error={state.diffError}
        mode={prefs.diffMode}
        onModeChange={(mode) => store.setDiffMode(mode)}
        onForceLoad={() => void store.forceLoadCurrentDiff(sessionId)}
        onSendCommentToChat={handleSendCommentToChat}
        onBack={isWide ? undefined : () => setMobileShowingDiff(false)}
        labels={diffLabels}
      />
    </div>
  );

  return (
    <div
      ref={rootRef}
      className={resizing ? `${css.root} ${css.resizing}` : css.root}
      data-git-layout={isWide ? "wide" : "narrow"}
    >
      {isWide ? (
        isRepo ? (
          <div className={css.splitLayout}>
            {listPane}
            <div
              className={css.splitter}
              role="separator"
              aria-orientation="vertical"
              onPointerDown={startResize}
            />
            {diffPane}
          </div>
        ) : (
          <div className={css.singleLayout}>{listPane}</div>
        )
      ) : mobileShowingDiff && state.selectedTarget ? (
        <div className={css.singleLayout}>
          {state.notice && (
            <div
              className={`${css.noticeBar} ${
                state.notice.tone === "error"
                  ? css.noticeError
                  : state.notice.tone === "success"
                    ? css.noticeSuccess
                    : css.noticeInfo
              }`}
              role={state.notice.tone === "error" ? "alert" : "status"}
            >
              <span className={css.noticeText}>{state.notice.text}</span>
              <button
                type="button"
                className={css.noticeClose}
                aria-label={t("notice.dismiss")}
                onClick={() => store.clearNotice(sessionId)}
              >
                ×
              </button>
            </div>
          )}
          {diffPane}
        </div>
      ) : (
        <div className={css.singleLayout}>{listPane}</div>
      )}
    </div>
  );
}
