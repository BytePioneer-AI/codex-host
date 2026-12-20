/**
 * Main VS Code-style Git workbench shell (loaded lazily via `LazyGitBody`).
 *
 * Coordinates responsive master-detail layout, event-driven refresh triggers
 * (mount/activation, throttled focus/visibility, session turn completion),
 * single- & multi-repo Source Control, Commit Graph browsing, open diff tabs,
 * manual repository addition, and chat composer feedback.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import {
  FileTypeIcon,
  SelectField,
  SlidingTabs,
  type SelectFieldOption,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { GitAddRepoModal } from "./GitAddRepoModal.tsx";
import { GitBranchMenu } from "./GitBranchMenu.tsx";
import { GitSourceControl } from "./GitSourceControl.tsx";
import { GitSyncBanner } from "./GitSyncBanner.tsx";
import {
  flattenAllChangeTargets,
  lookupFileStagingState,
  type UnifiedChangeFile,
} from "./git-tree-model.ts";
import { GitCommitGraphSlot, GitDiffViewSlot } from "./git-view-slots.tsx";
import { ArrowLeftIcon, CloseIcon, RepoIcon } from "./git-workbench-icons.tsx";
import {
  computeOverlayStateAfterCommentSent,
  computeOverlayStateAfterFileClick,
  computeOverlayStateAfterTabClose,
  resolveDiffPresentationMode,
  shouldCloseOverlayOnEscape,
  shouldShowCenterOverlay,
  WIDE_LAYOUT_BREAKPOINT,
} from "./git-workbench-layout.ts";
import { buildGitCommitGraphLabels, buildGitDiffViewLabels } from "./git-locales.ts";
import type { AddRepoOutcome, GitWorkbenchStore } from "./git-store.ts";
import type {
  GitApplyPatchMode,
  GitDiffLineComment,
  GitDiffTarget,
  GitDirectoryListing,
  GitFileEntry,
  GitFileStatus,
  GitRepoDescriptor,
  WebGitCommitFilesResult,
  WebGitStatusResult,
} from "./git-workbench-types.ts";
import {
  PREVIEW_QUOTE_ASK_EVENT,
  type PreviewQuoteAskDetail,
} from "../preview-floating-chat/model.ts";
import css from "./GitWorkbench.module.css";

const DEFAULT_SIDEBAR_WIDTH = 300;
const MIN_SIDEBAR_WIDTH = 220;
const MAX_SIDEBAR_WIDTH = 480;
const MIN_DIFF_PANE_WIDTH = 280;
const MAX_OPEN_TABS = 8;

interface OpenDiffTab {
  readonly key: string;
  readonly target: GitDiffTarget;
  readonly status?: GitFileStatus;
}

function diffTargetKey(target: GitDiffTarget): string {
  const repoPrefix = target.repoRoot ? `${target.repoRoot}\0` : "";
  return target.scope === "commit"
    ? `${repoPrefix}commit:${target.sha}:${target.path}`
    : `${repoPrefix}${target.scope}:${target.path}`;
}

function splitBaseName(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  return idx === -1 ? filePath : filePath.slice(idx + 1);
}

function totalChangesAcrossRepos(
  statusByRepo: Readonly<Record<string, WebGitStatusResult | undefined>>,
  fallbackStatus: WebGitStatusResult | undefined,
): number {
  const countUnique = (st: WebGitStatusResult | undefined): number => {
    if (!st || !st.isGitRepo) return 0;
    const set = new Set<string>();
    for (const f of st.staged) set.add(f.path);
    for (const f of st.unstaged) set.add(f.path);
    for (const f of st.conflicted) set.add(f.path);
    return set.size;
  };
  const entries = Object.values(statusByRepo);
  if (entries.length > 0) {
    let total = 0;
    for (const st of entries) total += countUnique(st);
    return total;
  }
  return countUnique(fallbackStatus);
}

function findFirstWorkingTargetAcrossRepos(
  repos: readonly GitRepoDescriptor[],
  statusByRepo: Readonly<Record<string, WebGitStatusResult | undefined>>,
  fallbackStatus: WebGitStatusResult | undefined,
): GitDiffTarget | undefined {
  const all = flattenAllChangeTargets(repos, statusByRepo, fallbackStatus);
  return all[0];
}

function lookupTargetStatus(
  target: GitDiffTarget,
  statusByRepo: Readonly<Record<string, WebGitStatusResult | undefined>>,
  fallbackStatus: WebGitStatusResult | undefined,
  commitFilesBySha: Readonly<Record<string, WebGitCommitFilesResult | undefined>>,
  stashFilesBySha: Readonly<Record<string, WebGitCommitFilesResult | undefined>>,
  fallbackEntryStatus?: GitFileStatus,
): GitFileStatus | undefined {
  if (target.scope === "commit") {
    const file =
      commitFilesBySha[target.sha]?.files.find((item) => item.path === target.path) ??
      stashFilesBySha[target.sha]?.files.find((item) => item.path === target.path);
    return file?.status ?? fallbackEntryStatus;
  }
  const status = target.repoRoot ? statusByRepo[target.repoRoot] : fallbackStatus;
  if (!status?.isGitRepo) return fallbackEntryStatus;
  if (target.scope === "staged") {
    return status.staged.find((item) => item.path === target.path)?.status ?? fallbackEntryStatus;
  }
  return (
    status.unstaged.find((item) => item.path === target.path)?.status ??
    status.staged.find((item) => item.path === target.path)?.status ??
    status.conflicted.find((item) => item.path === target.path)?.status ??
    fallbackEntryStatus
  );
}

function workingTabExists(
  target: GitDiffTarget,
  statusByRepo: Readonly<Record<string, WebGitStatusResult | undefined>>,
  fallbackStatus: WebGitStatusResult | undefined,
): boolean {
  if (target.scope === "commit") return true;
  const status = target.repoRoot ? statusByRepo[target.repoRoot] : fallbackStatus;
  if (!status || !status.isGitRepo) return false;
  if (target.scope === "head") {
    return (
      status.staged.some((item) => item.path === target.path) ||
      status.unstaged.some((item) => item.path === target.path) ||
      status.conflicted.some((item) => item.path === target.path)
    );
  }
  if (target.scope === "staged") {
    return status.staged.some((item) => item.path === target.path);
  }
  return (
    status.unstaged.some((item) => item.path === target.path) ||
    status.conflicted.some((item) => item.path === target.path)
  );
}

export interface GitWorkbenchInjected {
  readonly store: GitWorkbenchStore;
  readonly insertTextToChat: (sessionId: string, text: string) => boolean;
  readonly getLocale: () => string;
  readonly listDirectory?: (path?: string, signal?: AbortSignal) => Promise<GitDirectoryListing>;
  readonly pickDirectory?: () => Promise<string | null>;
  readonly canBrowseDirectories?: () => boolean;
  readonly canPickNativeDirectory?: () => boolean;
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

export function formatDiffCommentForChat(
  comment: GitDiffLineComment,
  locale: string,
  repoName?: string,
): string {
  const isZh = locale.toLowerCase().startsWith("zh");
  const rangeText =
    comment.lineStart === comment.lineEnd
      ? isZh
        ? `第 ${comment.lineStart} 行`
        : `line ${comment.lineStart}`
      : isZh
        ? `第 ${comment.lineStart}-${comment.lineEnd} 行`
        : `lines ${comment.lineStart}-${comment.lineEnd}`;
  const header = repoName
    ? isZh
      ? `关于 \`${repoName}\` 的 \`${comment.path}\` ${rangeText}：`
      : `About \`${comment.path}\` in \`${repoName}\` ${rangeText}:`
    : isZh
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
  listDirectory,
  pickDirectory,
  canBrowseDirectories,
  canPickNativeDirectory,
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
  const suppressAutoSelectRef = useRef<boolean>(false);
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [centerColEl, setCenterColEl] = useState<HTMLElement | null>(null);
  const [centerColWidth, setCenterColWidth] = useState<number>(0);
  const [isPhoneFrame, setIsPhoneFrame] = useState<boolean>(false);
  const [centerOverlayOpen, setCenterOverlayOpen] = useState<boolean>(false);
  const [sidebarWidth, setSidebarWidth] = useState<number>(DEFAULT_SIDEBAR_WIDTH);
  const [resizing, setResizing] = useState(false);
  const [mobileShowingDiff, setMobileShowingDiff] = useState(false);
  const [openTabs, setOpenTabs] = useState<readonly OpenDiffTab[]>([]);
  const [addRepoOpen, setAddRepoOpen] = useState(false);

  const presentation = resolveDiffPresentationMode({
    containerWidth,
    isVisible,
    isPhone: isPhoneFrame,
    hasCenterAnchor: centerColEl !== null,
    centerWidth: centerColWidth,
  });
  const isWide = presentation === "inline-wide";
  const showingCenterOverlay = shouldShowCenterOverlay({
    presentation,
    overlayOpen: centerOverlayOpen,
    hasSelectedTarget: state.selectedTarget !== undefined,
  });
  const isMultiRepo = state.repos.length >= 2;
  const hasAnyRepo = state.repos.length > 0 || state.status?.isGitRepo === true;
  const isRemote =
    state.statusErrorCode === "git/remote-unsupported" ||
    state.status?.reason === "remote-unsupported";
  const canAddRepo = !isRemote && state.status?.reason !== "no-workspace";

  const repoByRoot = useMemo(() => {
    const map = new Map<string, GitRepoDescriptor>();
    for (const repo of state.repos) {
      map.set(repo.repoRoot, repo);
    }
    return map;
  }, [state.repos]);

  // Reset open diff tabs, overlay & modal when switching sessions.
  useEffect(() => {
    setOpenTabs([]);
    setAddRepoOpen(false);
    setCenterOverlayOpen(false);
    suppressAutoSelectRef.current = false;
  }, [sessionId]);

  // Close center review overlay when the Git tab hides or widens to inline split mode.
  useEffect(() => {
    if (!isVisible || isWide) {
      setCenterOverlayOpen(false);
    }
  }, [isVisible, isWide]);

  // Locate and observe the main conversation center column for desktop Center-Stage Diff overlay.
  useLayoutEffect(() => {
    const doc = rootRef.current?.ownerDocument ?? document;
    const target = doc.querySelector<HTMLElement>("[data-layout-center-col]");
    setCenterColEl(target);

    const readPhoneState = (): void => {
      setIsPhoneFrame(doc.querySelector("[data-phone]") !== null);
    };
    const readCenterWidth = (): void => {
      if (!target) {
        setCenterColWidth(0);
        return;
      }
      const next = Math.round(target.getBoundingClientRect().width);
      setCenterColWidth(next);
    };

    readPhoneState();
    readCenterWidth();

    if (!target) return;

    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver((entries) => {
        const width = Math.round(entries[0]?.contentRect.width ?? 0);
        setCenterColWidth(width);
        readPhoneState();
      });
      resizeObserver.observe(target);
    }

    const frameEl = target.closest<HTMLElement>("[data-cx-region='app']") ?? target.parentElement;
    let mutationObserver: MutationObserver | undefined;
    if (frameEl && typeof MutationObserver !== "undefined") {
      mutationObserver = new MutationObserver(() => {
        readPhoneState();
      });
      mutationObserver.observe(frameEl, { attributes: true, attributeFilter: ["data-phone"] });
    }

    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [isVisible]);

  // Close center overlay on Escape unless an input, inline comment, menu, or modal handles it first.
  useEffect(() => {
    if (!showingCenterOverlay) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      const doc = rootRef.current?.ownerDocument ?? document;
      const activeEl = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
      const hasBlockingPopup =
        doc.querySelector(
          '[role="dialog"]:not([data-git-center-overlay]), [role="menu"], [role="listbox"]',
        ) !== null;
      const insideInlineComment = activeEl?.closest("[data-inline-comment-composer]") !== null;

      if (
        shouldCloseOverlayOnEscape({
          defaultPrevented: event.defaultPrevented,
          activeTagName: activeEl?.tagName,
          isContentEditable: activeEl?.isContentEditable,
          hasBlockingPopup,
          insideInlineComment,
        })
      ) {
        event.preventDefault();
        setCenterOverlayOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showingCenterOverlay]);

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

  // Reset mobile diff view & center overlay if selection is cleared.
  useEffect(() => {
    if (!state.selectedTarget) {
      setMobileShowingDiff(false);
      setCenterOverlayOpen(false);
    }
  }, [state.selectedTarget]);

  // Track opened diff files in a lightweight MRU-bounded tab bar (max 8).
  useEffect(() => {
    const target = state.selectedTarget;
    if (!target) return;
    suppressAutoSelectRef.current = false;
    const key = diffTargetKey(target);
    const resolvedStatus = lookupTargetStatus(
      target,
      state.statusByRepo,
      state.status,
      state.commitFilesBySha,
      state.stashFilesBySha,
      state.diff?.path === target.path ? state.diff.status : undefined,
    );

    setOpenTabs((prev) => {
      const existingIdx = prev.findIndex((item) => item.key === key);
      if (existingIdx !== -1) {
        const existing = prev[existingIdx]!;
        if (existing.status === resolvedStatus || resolvedStatus === undefined) return prev;
        const copy = [...prev];
        copy[existingIdx] = { ...existing, status: resolvedStatus };
        return copy;
      }
      const next: OpenDiffTab[] = [...prev, { key, target, status: resolvedStatus }];
      if (next.length <= MAX_OPEN_TABS) return next;
      return next.slice(next.length - MAX_OPEN_TABS);
    });
  }, [
    state.selectedTarget,
    state.statusByRepo,
    state.status,
    state.commitFilesBySha,
    state.stashFilesBySha,
    state.diff,
  ]);

  // Prune stale working-tree tabs after stage/unstage/commit/discard/removeRepo.
  useEffect(() => {
    if (!state.status && Object.keys(state.statusByRepo).length === 0) return;
    setOpenTabs((prev) => {
      if (prev.length === 0) return prev;
      let changed = false;
      const next: OpenDiffTab[] = [];
      for (const item of prev) {
        if (
          item.target.repoRoot &&
          state.repos.length > 0 &&
          !repoByRoot.has(item.target.repoRoot)
        ) {
          changed = true;
          continue;
        }
        if (!workingTabExists(item.target, state.statusByRepo, state.status)) {
          changed = true;
          continue;
        }
        const refreshedStatus = lookupTargetStatus(
          item.target,
          state.statusByRepo,
          state.status,
          state.commitFilesBySha,
          state.stashFilesBySha,
          item.status,
        );
        if (refreshedStatus !== item.status) {
          changed = true;
          next.push({ ...item, status: refreshedStatus });
        } else {
          next.push(item);
        }
      }
      return changed ? next : prev;
    });
  }, [
    state.status,
    state.statusByRepo,
    state.repos,
    state.commitFilesBySha,
    state.stashFilesBySha,
    repoByRoot,
  ]);

  // Initial fetch & fetch when the Git tab becomes visible.
  useEffect(() => {
    if (!isVisible) return;
    const current = store.getSnapshot(sessionId);
    void store
      .refreshStatus(sessionId, {
        silent: current.status !== undefined,
        refreshDiff: current.selectedTarget !== undefined,
      })
      .then((st) => {
        if (st?.isGitRepo && !store.getSnapshot(sessionId).stashesLoaded) {
          void store.loadStashes(sessionId, { silent: true });
        }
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
    if (state.selectedTarget !== undefined || suppressAutoSelectRef.current) return;
    const first = findFirstWorkingTargetAcrossRepos(state.repos, state.statusByRepo, state.status);
    if (first) {
      void store.selectTarget(sessionId, first);
    }
  }, [
    isWide,
    state.activeSection,
    state.selectedTarget,
    state.repos,
    state.statusByRepo,
    state.status,
    sessionId,
    store,
  ]);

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
    (file: UnifiedChangeFile, repoRoot?: string) => {
      suppressAutoSelectRef.current = false;
      if (repoRoot) store.setActiveRepo(sessionId, repoRoot);
      void store.selectTarget(sessionId, {
        scope: "head",
        path: file.path,
        ...(repoRoot ? { repoRoot } : {}),
      });
      if (presentation === "center-overlay") {
        setCenterOverlayOpen((prev) => computeOverlayStateAfterFileClick(prev, presentation));
      } else if (presentation === "mobile-swap") {
        setMobileShowingDiff(true);
      }
    },
    [store, sessionId, presentation],
  );

  const handleSelectCommitFile = useCallback(
    (sha: string, file: GitFileEntry) => {
      suppressAutoSelectRef.current = false;
      void store.selectCommitFile(sessionId, sha, file, state.activeRepoRoot);
      if (presentation === "center-overlay") {
        setCenterOverlayOpen((prev) => computeOverlayStateAfterFileClick(prev, presentation));
      } else if (presentation === "mobile-swap") {
        setMobileShowingDiff(true);
      }
    },
    [store, sessionId, presentation, state.activeRepoRoot],
  );

  const handleSelectStashFile = useCallback(
    (sha: string, file: GitFileEntry, stashRef: string) => {
      suppressAutoSelectRef.current = false;
      void store.selectStashFile(sessionId, sha, file, {
        stashRef,
        ...(state.activeRepoRoot ? { repoRoot: state.activeRepoRoot } : {}),
      });
      if (presentation === "center-overlay") {
        setCenterOverlayOpen((prev) => computeOverlayStateAfterFileClick(prev, presentation));
      } else if (presentation === "mobile-swap") {
        setMobileShowingDiff(true);
      }
    },
    [store, sessionId, presentation, state.activeRepoRoot],
  );

  const handleStashFiles = useCallback(
    (paths: readonly string[], includeUntracked: boolean, repoRoot?: string) => {
      void store
        .stashPush(sessionId, {
          ...(paths.length > 0 ? { paths } : {}),
          ...(includeUntracked ? { includeUntracked: true } : {}),
          ...(repoRoot ? { repoRoot } : {}),
        })
        .then((ok) => {
          if (ok) store.showNotice(sessionId, "success", t("stash.created"));
        });
    },
    [store, sessionId, t],
  );

  const handleCreateStash = useCallback(
    async (options: {
      readonly message?: string;
      readonly paths?: readonly string[];
      readonly includeUntracked?: boolean;
    }): Promise<boolean> => {
      const ok = await store.stashPush(sessionId, {
        ...options,
        ...(state.activeRepoRoot ? { repoRoot: state.activeRepoRoot } : {}),
      });
      if (ok) store.showNotice(sessionId, "success", t("stash.created"));
      return ok;
    },
    [store, sessionId, state.activeRepoRoot, t],
  );

  const handleApplyStash = useCallback(
    (ref: string) => {
      void store.stashApply(sessionId, ref, state.activeRepoRoot).then((ok) => {
        if (ok) store.showNotice(sessionId, "success", t("stash.applied"));
      });
    },
    [store, sessionId, state.activeRepoRoot, t],
  );

  const handlePopStash = useCallback(
    (ref: string) => {
      void store.stashPop(sessionId, ref, state.activeRepoRoot).then((ok) => {
        if (ok) store.showNotice(sessionId, "success", t("stash.popped"));
      });
    },
    [store, sessionId, state.activeRepoRoot, t],
  );

  const handleDropStash = useCallback(
    (ref: string) => {
      void store.stashDrop(sessionId, ref, state.activeRepoRoot).then((ok) => {
        if (ok) store.showNotice(sessionId, "info", t("stash.dropped"));
      });
    },
    [store, sessionId, state.activeRepoRoot, t],
  );

  const handleApplyPatch = useCallback(
    (patch: string, mode: GitApplyPatchMode) => {
      const targetRoot = state.selectedTarget?.repoRoot ?? state.activeRepoRoot;
      void store.applyPatch(sessionId, patch, mode, targetRoot).then((ok) => {
        if (ok && mode === "revert") {
          store.showNotice(sessionId, "info", t("notice.hunkReverted"));
        }
      });
    },
    [store, sessionId, state.selectedTarget?.repoRoot, state.activeRepoRoot, t],
  );

  const handleToggleCurrentFileStage = useCallback(
    (nextStage: boolean) => {
      const target = state.selectedTarget;
      if (!target || target.scope === "commit") return;
      const targetRoot = target.repoRoot ?? state.activeRepoRoot;
      if (nextStage) {
        void store.stage(sessionId, [target.path], targetRoot);
      } else {
        void store.unstage(sessionId, [target.path], targetRoot);
      }
    },
    [store, sessionId, state.selectedTarget, state.activeRepoRoot],
  );

  const handleActivateOpenTab = useCallback(
    (target: GitDiffTarget) => {
      suppressAutoSelectRef.current = false;
      if (target.repoRoot) store.setActiveRepo(sessionId, target.repoRoot);
      void store.selectTarget(sessionId, target);
    },
    [store, sessionId],
  );

  const handleCloseOpenTab = useCallback(
    (tabKey: string) => {
      const activeKey = state.selectedTarget ? diffTargetKey(state.selectedTarget) : undefined;
      const idx = openTabs.findIndex((item) => item.key === tabKey);
      if (idx === -1) return;
      const remaining = openTabs.filter((item) => item.key !== tabKey);
      setOpenTabs(remaining);

      if (activeKey === tabKey) {
        if (remaining.length > 0) {
          const fallback = remaining[Math.min(idx, remaining.length - 1)]!;
          void store.selectTarget(sessionId, fallback.target);
        } else {
          suppressAutoSelectRef.current = true;
          store.clearSelectedTarget(sessionId);
          setCenterOverlayOpen(computeOverlayStateAfterTabClose(remaining.length));
        }
      } else if (!computeOverlayStateAfterTabClose(remaining.length)) {
        setCenterOverlayOpen(false);
      }
    },
    [openTabs, sessionId, state.selectedTarget, store],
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

  const handlePull = useCallback(
    (repoRoot?: string) => {
      void store.pull(sessionId, repoRoot).then((ok) => {
        if (ok) store.showNotice(sessionId, "success", t("notice.pulled"));
      });
    },
    [store, sessionId, t],
  );

  const handlePush = useCallback(
    (repoRoot?: string) => {
      void store.push(sessionId, repoRoot).then((ok) => {
        if (ok) store.showNotice(sessionId, "success", t("notice.pushed"));
      });
    },
    [store, sessionId, t],
  );

  const handleCommit = useCallback(
    async (
      message: string,
      options?: { readonly amend?: boolean; readonly push?: boolean; readonly repoRoot?: string },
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
    (paths: readonly string[], includeUntracked: boolean, repoRoot?: string) => {
      void store.discard(sessionId, paths, { includeUntracked, repoRoot }).then((ok) => {
        if (ok) store.showNotice(sessionId, "info", t("notice.discarded"));
      });
    },
    [store, sessionId, t],
  );

  const handleAddRepo = useCallback(
    async (rawPath: string): Promise<AddRepoOutcome> => {
      const outcome = await store.addRepo(sessionId, rawPath);
      if (outcome.ok) {
        store.showNotice(sessionId, "success", t("repos.addedNotice", { name: outcome.repo.name }));
      }
      return outcome;
    },
    [store, sessionId, t],
  );

  const handleRemoveRepo = useCallback(
    (repo: GitRepoDescriptor) => {
      void store.removeRepo(sessionId, repo.repoRoot).then((ok) => {
        if (ok) {
          store.showNotice(sessionId, "info", t("repos.removedNotice", { name: repo.name }));
        }
      });
    },
    [store, sessionId, t],
  );

  const handleDraftCommitMessageWithAi = useCallback(
    (repo?: GitRepoDescriptor) => {
      const prompt =
        isMultiRepo && repo
          ? t("commit.draftPromptRepo", { repo: repo.name, path: repo.displayPath })
          : t("commit.draftPrompt");
      const ok = insertTextToChat(sessionId, prompt);
      store.showNotice(
        sessionId,
        ok ? "info" : "error",
        t(ok ? "notice.addedToChat" : "notice.chatUnavailable"),
      );
    },
    [insertTextToChat, isMultiRepo, sessionId, store, t],
  );

  const handleHandOffConflict = useCallback(() => {
    const activeStatus = state.status;
    if (!activeStatus) return;
    const activeRepo = state.activeRepoRoot ? repoByRoot.get(state.activeRepoRoot) : undefined;
    let prompt: string;
    if (activeStatus.conflicted.length > 0) {
      const files = activeStatus.conflicted.map((f) => `- \`${f.path}\``).join("\n");
      prompt =
        isMultiRepo && activeRepo
          ? t("sync.conflictPromptRepo", {
              repo: activeRepo.name,
              path: activeRepo.displayPath,
              count: String(activeStatus.conflicted.length),
              files,
            })
          : t("sync.conflictPrompt", {
              count: String(activeStatus.conflicted.length),
              files,
            });
    } else if (activeStatus.inProgressOperation) {
      const op = activeStatus.inProgressOperation;
      prompt =
        isMultiRepo && activeRepo
          ? t("sync.operationPromptRepo", {
              repo: activeRepo.name,
              path: activeRepo.displayPath,
              op,
            })
          : t("sync.operationPrompt", { op });
    } else {
      return;
    }
    const ok = insertTextToChat(sessionId, prompt);
    store.showNotice(
      sessionId,
      ok ? "info" : "error",
      t(ok ? "notice.addedToChat" : "notice.chatUnavailable"),
    );
  }, [
    insertTextToChat,
    isMultiRepo,
    repoByRoot,
    sessionId,
    state.activeRepoRoot,
    state.status,
    store,
    t,
  ]);

  const handleAbortOperation = useCallback(() => {
    const op = state.status?.inProgressOperation;
    void store.abortOperation(sessionId).then((ok) => {
      if (!ok) return;
      const noticeKey =
        op === "merge"
          ? "notice.abortedMerge"
          : op === "rebase"
            ? "notice.abortedRebase"
            : op === "cherry-pick"
              ? "notice.abortedCherryPick"
              : op === "revert"
                ? "notice.abortedRevert"
                : "notice.abortedOperation";
      store.showNotice(sessionId, "success", t(noticeKey));
    });
  }, [sessionId, state.status?.inProgressOperation, store, t]);

  const handleHandOffDiverged = useCallback(() => {
    const activeStatus = state.status;
    if (!activeStatus) return;
    const branch = activeStatus.branch || activeStatus.headSha?.slice(0, 7) || "HEAD";
    const activeRepo = state.activeRepoRoot ? repoByRoot.get(state.activeRepoRoot) : undefined;
    const prompt =
      isMultiRepo && activeRepo
        ? t("sync.divergedPromptRepo", {
            repo: activeRepo.name,
            path: activeRepo.displayPath,
            branch,
            ahead: String(activeStatus.ahead),
            behind: String(activeStatus.behind),
          })
        : t("sync.divergedPrompt", {
            branch,
            ahead: String(activeStatus.ahead),
            behind: String(activeStatus.behind),
          });
    const ok = insertTextToChat(sessionId, prompt);
    store.showNotice(
      sessionId,
      ok ? "info" : "error",
      t(ok ? "notice.addedToChat" : "notice.chatUnavailable"),
    );
  }, [
    insertTextToChat,
    isMultiRepo,
    repoByRoot,
    sessionId,
    state.activeRepoRoot,
    state.status,
    store,
    t,
  ]);

  const handleSelectWorktree = useCallback(
    (repo: GitRepoDescriptor) => {
      store.setActiveRepo(sessionId, repo.repoRoot);
      store.showNotice(sessionId, "info", t("notice.switchedWorktree", { name: repo.name }));
    },
    [sessionId, store, t],
  );

  const handleRequestLatestCommit = useCallback(
    (repoRoot?: string) => store.ensureLatestCommit(sessionId, repoRoot),
    [sessionId, store],
  );

  const handleCopyNotice = useCallback(
    (kind: "path" | "name") => {
      store.showNotice(
        sessionId,
        "info",
        t(kind === "path" ? "notice.copiedPath" : "notice.copiedName"),
      );
    },
    [sessionId, store, t],
  );

  const activeLatestCommit = useMemo(() => {
    const list = state.commits;
    if (list.length === 0) return undefined;
    const headSha = state.status?.headSha;
    if (headSha) {
      const exact = list.find((c) => c.sha === headSha);
      if (exact) return exact;
    }
    return list.find((c) => c.refs.some((ref) => ref.kind === "head")) ?? list[0];
  }, [state.commits, state.status?.headSha]);

  const handleSendCommentToChat = useCallback(
    (comment: GitDiffLineComment) => {
      const quoteEvent = new CustomEvent<PreviewQuoteAskDetail>(PREVIEW_QUOTE_ASK_EVENT, {
        cancelable: true,
        detail: {
          sessionId,
          text: comment.codeSnippet,
          filePath: comment.path,
          startLine: comment.lineStart,
          endLine: comment.lineEnd,
          annotation: comment.note,
          action: "ask",
        },
      });
      if (typeof window !== "undefined" && !window.dispatchEvent(quoteEvent)) {
        return;
      }
      const targetRoot = state.selectedTarget?.repoRoot;
      const repoName = isMultiRepo && targetRoot ? repoByRoot.get(targetRoot)?.name : undefined;
      const formatted = formatDiffCommentForChat(comment, getLocale(), repoName);
      const ok = insertTextToChat(sessionId, formatted);
      store.showNotice(
        sessionId,
        ok ? "info" : "error",
        t(ok ? "notice.addedToChat" : "notice.chatUnavailable"),
      );
      setCenterOverlayOpen((prev) => computeOverlayStateAfterCommentSent(ok, presentation, prev));
    },
    [
      getLocale,
      insertTextToChat,
      isMultiRepo,
      presentation,
      repoByRoot,
      sessionId,
      state.selectedTarget,
      store,
      t,
    ],
  );

  const diffLabels = useMemo(() => buildGitDiffViewLabels(t), [t]);
  const commitLabels = useMemo(() => buildGitCommitGraphLabels(t), [t]);
  const changeCount = totalChangesAcrossRepos(state.statusByRepo, state.status);
  const sectionTabOptions = useMemo<SlidingTabOption<"changes" | "commits">[]>(
    () => [
      {
        value: "changes",
        label: t("tabs.changes"),
        count: changeCount > 0 ? changeCount : undefined,
      },
      { value: "commits", label: t("tabs.commits") },
    ],
    [changeCount, t],
  );

  const navigableTargets = useMemo(() => {
    const target = state.selectedTarget;
    if (target?.scope === "commit") {
      const files =
        state.commitFilesBySha[target.sha]?.files ?? state.stashFilesBySha[target.sha]?.files ?? [];
      return files.map((file): GitDiffTarget => ({
        scope: "commit",
        sha: target.sha,
        path: file.path,
        ...(target.repoRoot ? { repoRoot: target.repoRoot } : {}),
        ...(target.stashRef ? { stashRef: target.stashRef } : {}),
      }));
    }
    return flattenAllChangeTargets(state.repos, state.statusByRepo, state.status);
  }, [
    state.selectedTarget,
    state.commitFilesBySha,
    state.stashFilesBySha,
    state.repos,
    state.statusByRepo,
    state.status,
  ]);

  const currentFileIndex = useMemo(() => {
    const target = state.selectedTarget;
    if (!target) return -1;
    const idx = navigableTargets.findIndex(
      (item) => item.path === target.path && (item.repoRoot ?? "") === (target.repoRoot ?? ""),
    );
    return idx;
  }, [navigableTargets, state.selectedTarget]);

  const handlePrevFile = useCallback(() => {
    if (currentFileIndex <= 0) return;
    const prevTarget = navigableTargets[currentFileIndex - 1];
    if (prevTarget) {
      if (prevTarget.repoRoot) store.setActiveRepo(sessionId, prevTarget.repoRoot);
      void store.selectTarget(sessionId, prevTarget);
    }
  }, [currentFileIndex, navigableTargets, sessionId, store]);

  const handleNextFile = useCallback(() => {
    if (currentFileIndex < 0 || currentFileIndex >= navigableTargets.length - 1) return;
    const nextTarget = navigableTargets[currentFileIndex + 1];
    if (nextTarget) {
      if (nextTarget.repoRoot) store.setActiveRepo(sessionId, nextTarget.repoRoot);
      void store.selectTarget(sessionId, nextTarget);
    }
  }, [currentFileIndex, navigableTargets, sessionId, store]);

  const selectedTargetStatusObj = state.selectedTarget?.repoRoot
    ? state.statusByRepo[state.selectedTarget.repoRoot]
    : state.status;
  const currentFileStagedState =
    state.selectedTarget && state.selectedTarget.scope !== "commit"
      ? lookupFileStagingState(selectedTargetStatusObj, state.selectedTarget.path)
      : undefined;
  const currentDiffCanWrite =
    state.selectedTarget?.scope !== "commit" && selectedTargetStatusObj?.canWrite === true;
  const currentDiffHeadSha = selectedTargetStatusObj?.headSha;

  const selectedCommitFile =
    state.selectedTarget?.scope === "commit" &&
    !state.selectedTarget.stashRef &&
    (state.selectedTarget.repoRoot === undefined ||
      state.selectedTarget.repoRoot === state.activeRepoRoot)
      ? { sha: state.selectedTarget.sha, path: state.selectedTarget.path }
      : undefined;

  const selectedStashFile =
    state.selectedTarget?.scope === "commit" &&
    (state.selectedTarget.repoRoot === undefined ||
      state.selectedTarget.repoRoot === state.activeRepoRoot)
      ? { sha: state.selectedTarget.sha, path: state.selectedTarget.path }
      : undefined;

  const commitRepoOptions = useMemo<readonly SelectFieldOption<string>[]>(
    () =>
      state.repos.map((repo) => {
        const kindLabel =
          repo.kind === "worktree"
            ? t("repos.kindWorktree")
            : repo.kind === "subrepo"
              ? t("repos.kindSubrepo")
              : repo.kind === "manual"
                ? t("repos.kindManual")
                : "";
        const branchDesc = repo.detached
          ? (repo.headSha ?? "").slice(0, 7) || "HEAD"
          : repo.branch || "";
        const description = [kindLabel, branchDesc].filter(Boolean).join(" · ");
        return {
          value: repo.repoRoot,
          label: repo.name,
          ...(description ? { description } : {}),
        };
      }),
    [state.repos, t],
  );

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of openTabs) {
      const base = splitBaseName(item.target.path);
      counts.set(base, (counts.get(base) ?? 0) + 1);
    }
    return counts;
  }, [openTabs]);

  const handleOpenBranches = useCallback(() => {
    void store.loadBranches(sessionId);
  }, [store, sessionId]);

  const handleRefresh = useCallback(() => {
    void store.refreshAll(sessionId);
  }, [store, sessionId]);

  const clampedSidebarWidth = isWide
    ? Math.max(
        MIN_SIDEBAR_WIDTH,
        Math.min(sidebarWidth, Math.max(MIN_SIDEBAR_WIDTH, containerWidth - MIN_DIFF_PANE_WIDTH)),
      )
    : undefined;

  const activeTargetKey = state.selectedTarget ? diffTargetKey(state.selectedTarget) : undefined;
  const activeRepoName =
    isMultiRepo && state.activeRepoRoot ? repoByRoot.get(state.activeRepoRoot)?.name : undefined;

  const renderNoticeBar = (): ReactNode => {
    if (!state.notice) return null;
    return (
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
          <CloseIcon size={12} />
        </button>
      </div>
    );
  };

  const listPane = (
    <div
      className={css.sidebarPane}
      style={isWide ? { width: `${clampedSidebarWidth}px` } : undefined}
    >
      <GitBranchMenu
        status={state.status}
        repos={state.repos}
        activeRepoRoot={state.activeRepoRoot}
        activeRepoName={activeRepoName}
        branches={state.branches}
        branchesLoading={state.branchesLoading}
        branchesError={state.branchesError}
        statusLoading={state.statusLoading}
        busyAction={state.busyAction}
        showAddRepo={canAddRepo}
        t={t}
        onOpenBranches={handleOpenBranches}
        onOpenAddRepo={() => setAddRepoOpen(true)}
        onSelectWorktree={handleSelectWorktree}
        onCheckout={handleCheckout}
        onPull={() => handlePull()}
        onPush={() => handlePush()}
        onRefresh={handleRefresh}
      />

      {hasAnyRepo && (
        <div className={css.sectionTabs}>
          <SlidingTabs
            className={css.sectionTabsControl}
            variant="underline"
            size="sm"
            kind="tabs"
            aria-label={t("tabs.changes")}
            value={state.activeSection === "commits" ? "commits" : "changes"}
            options={sectionTabOptions}
            onChange={(next) => store.setActiveSection(sessionId, next)}
          />
        </div>
      )}

      {hasAnyRepo && (
        <GitSyncBanner
          status={state.status}
          busyAction={state.busyAction}
          sessionKey={state.activeRepoRoot ? `${sessionId}:${state.activeRepoRoot}` : sessionId}
          t={t}
          onPull={() => handlePull()}
          onPush={() => handlePush()}
          onAbortOperation={handleAbortOperation}
          onHandOffConflict={handleHandOffConflict}
          onHandOffDiverged={handleHandOffDiverged}
        />
      )}

      {renderNoticeBar()}

      {!hasAnyRepo || state.activeSection !== "commits" ? (
        <GitSourceControl
          repos={state.repos}
          activeRepoRoot={state.activeRepoRoot}
          expandedRepos={state.expandedRepos}
          statusByRepo={state.statusByRepo}
          status={state.status}
          statusLoading={state.statusLoading}
          statusError={state.statusError}
          statusErrorCode={state.statusErrorCode}
          selectedTarget={state.selectedTarget}
          fileViewMode={prefs.fileViewMode}
          busyAction={state.busyAction}
          busyRepoRoot={state.busyRepoRoot}
          canAddRepo={canAddRepo}
          latestCommit={activeLatestCommit}
          stashes={state.stashes}
          stashesLoading={state.stashesLoading}
          stashesError={state.stashesError}
          expandedStashSha={state.expandedStashSha}
          loadingStashSha={state.loadingStashSha}
          stashFilesBySha={state.stashFilesBySha}
          selectedStashFile={selectedStashFile}
          t={t}
          onFileViewModeChange={(mode) => store.setFileViewMode(mode)}
          onToggleRepoExpanded={(repoRoot) => store.toggleRepoExpanded(sessionId, repoRoot)}
          onActivateRepo={(repoRoot) => store.setActiveRepo(sessionId, repoRoot)}
          onOpenAddRepo={() => setAddRepoOpen(true)}
          onRemoveRepo={handleRemoveRepo}
          onRefresh={handleRefresh}
          onSelectFile={handleSelectWorkingFile}
          onStageFiles={(paths, repoRoot) => void store.stage(sessionId, paths, repoRoot)}
          onUnstageFiles={(paths, repoRoot) => void store.unstage(sessionId, paths, repoRoot)}
          onDiscardFiles={handleDiscard}
          onStashFiles={handleStashFiles}
          onRefreshStashes={() => void store.loadStashes(sessionId)}
          onToggleStash={(sha) => void store.toggleStash(sessionId, sha)}
          onSelectStashFile={handleSelectStashFile}
          onCreateStash={handleCreateStash}
          onApplyStash={handleApplyStash}
          onPopStash={handlePopStash}
          onDropStash={handleDropStash}
          onCommit={handleCommit}
          onRequestLatestCommit={handleRequestLatestCommit}
          onDraftCommitMessageWithAi={handleDraftCommitMessageWithAi}
          onCopyNotice={handleCopyNotice}
          onRetry={() => void store.refreshStatus(sessionId)}
        />
      ) : (
        <div className={css.commitsPane}>
          {isMultiRepo && (
            <div className={css.commitsRepoBar}>
              <SelectField
                value={state.activeRepoRoot ?? state.repos[0]?.repoRoot ?? ""}
                options={commitRepoOptions}
                onChange={(nextRepoRoot) => store.setActiveRepo(sessionId, nextRepoRoot)}
                placeholder={t("repos.selectPlaceholder")}
                ariaLabel={t("repos.selectPlaceholder")}
                leadingIcon={<RepoIcon size={13} />}
                size="sm"
                portal={false}
                className={css.commitsRepoSelect}
                menuClassName={css.commitsRepoMenu}
              />
            </div>
          )}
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
        </div>
      )}
    </div>
  );

  const renderOpenTabsStrip = (): ReactNode => (
    <div className={css.openTabsBar} role="tablist" aria-label={t("tabs.changes")}>
      {openTabs.map((item) => {
        const active = item.key === activeTargetKey;
        const baseName = splitBaseName(item.target.path);
        const needsDisambiguation = (duplicateNames.get(baseName) ?? 0) > 1;
        const repoName =
          isMultiRepo && item.target.repoRoot
            ? repoByRoot.get(item.target.repoRoot)?.name
            : undefined;

        const scopeHint =
          item.target.scope === "commit"
            ? item.target.stashRef
              ? item.target.stashRef
              : repoName
                ? `${repoName} · ${item.target.sha.slice(0, 7)}`
                : item.target.sha.slice(0, 7)
            : item.target.scope === "head"
              ? repoName
                ? `${repoName} · ${t("diff.headBadge")}`
                : `(${t("diff.headBadge")})`
              : repoName
                ? needsDisambiguation
                  ? `${repoName} · ${
                      item.target.scope === "staged"
                        ? t("diff.stagedBadge")
                        : t("diff.unstagedBadge")
                    }`
                  : repoName
                : needsDisambiguation
                  ? item.target.scope === "staged"
                    ? t("diff.stagedBadge")
                    : t("diff.unstagedBadge")
                  : undefined;

        const onAuxClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
          if (event.button === 1) {
            event.preventDefault();
            handleCloseOpenTab(item.key);
          }
        };

        const fullTitle = repoName ? `${repoName} — ${item.target.path}` : item.target.path;

        return (
          <div
            key={item.key}
            role="tab"
            tabIndex={active ? 0 : -1}
            aria-selected={active}
            title={fullTitle}
            className={active ? `${css.openTab} ${css.openTabActive}` : css.openTab}
            onClick={() => handleActivateOpenTab(item.target)}
            onAuxClick={onAuxClick}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                handleActivateOpenTab(item.target);
              }
            }}
          >
            <FileTypeIcon path={item.target.path} size={14} className={css.openTabIcon} />
            <span className={css.openTabName}>{baseName}</span>
            {scopeHint && <span className={css.openTabScope}>{scopeHint}</span>}
            {item.status && (
              <span className={css.openTabDot} data-status={item.status} aria-hidden="true" />
            )}
            <button
              type="button"
              className={css.openTabClose}
              aria-label={t("diff.closeTab")}
              onClick={(event) => {
                event.stopPropagation();
                handleCloseOpenTab(item.key);
              }}
            >
              <CloseIcon size={11} />
            </button>
          </div>
        );
      })}
    </div>
  );

  const renderDiffViewSlot = (options: {
    readonly allowSplit: boolean;
    readonly showMobileBack: boolean;
    readonly compactHeader: boolean;
  }): ReactNode => (
    <GitDiffViewSlot
      diff={state.diff}
      loading={state.diffLoading}
      error={state.diffError}
      mode={options.allowSplit ? prefs.diffMode : "unified"}
      onModeChange={(mode) => store.setDiffMode(mode)}
      onForceLoad={() => void store.forceLoadCurrentDiff(sessionId)}
      onSendCommentToChat={handleSendCommentToChat}
      onFeedbackReceipt={({ status, owner, path, rangeLabel }) => {
        store.showNotice(
          sessionId,
          status === "sent" ? "success" : "error",
          t(status === "sent" ? "notice.feedbackSent" : "notice.feedbackUnknown", {
            owner,
            path,
            range: rangeLabel,
          }),
        );
      }}
      onBack={options.showMobileBack ? () => setMobileShowingDiff(false) : undefined}
      compactHeader={options.compactHeader}
      headSha={currentDiffHeadSha}
      repoRoot={
        selectedTargetStatusObj?.repoRoot ??
        state.selectedTarget?.repoRoot ??
        state.activeRepoRoot
      }
      branch={selectedTargetStatusObj?.branch}
      detached={selectedTargetStatusObj?.detached === true}
      canWrite={currentDiffCanWrite}
      busy={state.busyAction !== undefined}
      fileStagedState={currentFileStagedState}
      fileIndex={currentFileIndex >= 0 ? currentFileIndex : undefined}
      fileCount={navigableTargets.length > 0 ? navigableTargets.length : undefined}
      onPrevFile={currentFileIndex > 0 ? handlePrevFile : undefined}
      onNextFile={
        currentFileIndex >= 0 && currentFileIndex < navigableTargets.length - 1
          ? handleNextFile
          : undefined
      }
      onToggleFileStage={currentDiffCanWrite ? handleToggleCurrentFileStage : undefined}
      onApplyPatch={currentDiffCanWrite ? handleApplyPatch : undefined}
      onRefresh={handleRefresh}
      labels={diffLabels}
    />
  );

  const diffPane = (
    <div className={css.diffPane}>
      {isWide && openTabs.length > 0 && renderOpenTabsStrip()}
      {renderDiffViewSlot({
        allowSplit: isWide,
        showMobileBack: !isWide,
        compactHeader: isWide && openTabs.length > 0,
      })}
    </div>
  );

  const centerOverlay =
    showingCenterOverlay && centerColEl
      ? createPortal(
          <div
            className={css.centerOverlay}
            data-git-center-overlay
            role="region"
            aria-label={t("tabs.changes")}
          >
            <div className={css.centerOverlayHeader}>
              <div className={css.centerOverlayTabs}>{renderOpenTabsStrip()}</div>
              <button
                type="button"
                className={css.backToChatBtn}
                onClick={() => setCenterOverlayOpen(false)}
              >
                <ArrowLeftIcon size={13} />
                <span>{t("diff.backToChat")}</span>
                <kbd className={css.escKeycap}>Esc</kbd>
              </button>
            </div>
            <div className={css.diffPane}>
              {renderDiffViewSlot({
                allowSplit: true,
                showMobileBack: false,
                compactHeader: true,
              })}
            </div>
          </div>,
          centerColEl,
        )
      : null;

  return (
    <div
      ref={rootRef}
      className={resizing ? `${css.root} ${css.resizing}` : css.root}
      data-git-layout={isWide ? "wide" : "narrow"}
    >
      {isWide ? (
        hasAnyRepo ? (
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
      ) : presentation === "mobile-swap" && mobileShowingDiff && state.selectedTarget ? (
        <div className={css.singleLayout}>
          {renderNoticeBar()}
          {diffPane}
        </div>
      ) : (
        <div className={css.singleLayout}>{listPane}</div>
      )}

      {centerOverlay}

      <GitAddRepoModal
        open={addRepoOpen}
        workspaceRoot={state.workspaceRoot}
        canBrowse={canBrowseDirectories?.() ?? false}
        canPickNative={canPickNativeDirectory?.() ?? false}
        listDirectory={listDirectory}
        pickDirectory={pickDirectory}
        t={t}
        onAdd={handleAddRepo}
        onClose={() => setAddRepoOpen(false)}
      />
    </div>
  );
}
