/**
 * The file workbench body: tri-state workspace filter (All / Changed / This Turn),
 * quick path & `?`-prefixed full-text search, and draggable file/directory rows.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DragEvent, ReactNode } from "react";
import clsx from "clsx";
import type { WebTurnFileSummary, WorkspaceContentSearchMatch } from "@codexhost/shared-contracts";
import type { RemoteFailure } from "@deepseek-ai/dsh-api-remotes/client";
import type { FileReferenceCandidate } from "@deepseek-ai/dsh-file-reference/types";
import { formatFileMention } from "@deepseek-ai/dsh-file-reference/grammar";
import type {
  PropsLocale,
  PropsRenderSlots,
  PropsRuntime,
  PropsStore,
  TranslateNS,
} from "@deepseek-ai/dsh-client-ui-slots";
import {
  FileTypeIcon,
  IconChevronRightOutlineRegular,
  IconCloseFillRegular,
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconPauseOutlineRegular,
  IconPlayOutlineRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  SegmentedTabs,
  Tooltip,
  classifyFileType,
  type SegmentedTab,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { fileAddressFor, isAbsoluteWorkspacePath } from "@deepseek-ai/dsh-util-workspace-path";
import type { WorkspaceDirectoryEntry } from "@deepseek-ai/dsh-api-workspace-files/types";
import { childPath } from "./face.ts";
import type { FilesInjected } from "./face.ts";
import {
  WORKSPACE_FILE_DRAG_MIME,
  compactWorkspaceLabel,
  deduplicateSessionRoots,
  displayPathAcrossRoots,
  extractLatestTurnChangedFiles,
  filterItemsByPath,
  gitStatusShortLabel,
  isPathWithinRoot,
  normalizeGitChangedFiles,
  parseFilesSearchQuery,
  relativePathFor,
  resolveGitChangedEntry,
  resolvePathUnderRoot,
  rootCompareKey,
  searchLoadedTreeEntries,
  serializeWorkspaceFileDrag,
  type FilesFilterMode,
  type GitChangedFileItem,
  type TurnChangedFileItem,
} from "./files-workbench.ts";
import type {} from "./locales.ts";
import { filesRoot } from "./root.ts";
import type { FilesTabState, createFilesStore } from "./store.ts";
import {
  WorkbenchRpcError,
  fetchGitRepos,
  fetchGitStatus,
  searchWorkspaceContentRpc,
} from "./workbench-api.ts";
import css from "./FilesBody.module.css";

/** The body's composed props: the tab it draws, its store, its face, and its copy. */
export type FilesBodyProps = PropsRuntime<"sidebar.right.pane.tab"> &
  PropsRenderSlots<"sidebar.right.tab.files.actions"> &
  PropsStore<ReturnType<typeof createFilesStore>> &
  FilesInjected &
  PropsLocale<"sidebarFiles">;

const SEARCH_DEBOUNCE_MS = 180;
const EMPTY_ROOTS: readonly string[] = [];
const useEmptyWorkspaceRoots = (_cwd?: string): readonly string[] => EMPTY_ROOTS;

/** Natural, case-insensitive name order, so `file2` precedes `file10`. */
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/**
 * Order one level's entries for display: directories first, then everything
 * else, each group by name.
 */
export function orderEntries(
  entries: readonly WorkspaceDirectoryEntry[],
): WorkspaceDirectoryEntry[] {
  return [...entries].sort((left, right) => {
    const group = Number(right.type === "directory") - Number(left.type === "directory");
    return group !== 0 ? group : byName.compare(left.name, right.name);
  });
}

/** Say why a directory could not be listed, in terms of the directory. */
export function failureLine(t: TranslateNS<"sidebarFiles">, failure: RemoteFailure): string {
  switch (failure.code) {
    case "workspace-file/not-found":
      return t("error.notFound");
    case "workspace-file/outside-workspace":
      return t("error.outsideWorkspace");
    case "workspace-file/not-directory":
      return t("error.notDirectory");
    default: {
      const code: string = failure.code;
      if (code === "remote/workspace-files-unsupported") {
        const reason = (failure.details as { readonly reason?: unknown } | undefined)?.reason;
        return t(
          reason === "upgrade-required" ? "error.remoteUpgradeRequired" : "error.remoteUnsupported",
        );
      }
      if (code === "remote/offline") return t("error.remoteOffline");
      return t("error.unavailable", { message: failure.message });
    }
  }
}

function startWorkspaceFileDrag(
  event: DragEvent<HTMLElement>,
  path: string,
  relativePath: string,
  kind: "file" | "directory",
  workspaceRoot: string | undefined,
  sessionId: string,
): void {
  const payload = {
    path,
    relativePath,
    kind,
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    sessionId,
  } as const;
  event.dataTransfer.effectAllowed = "copy";
  event.dataTransfer.setData(WORKSPACE_FILE_DRAG_MIME, serializeWorkspaceFileDrag(payload));
  const mention = formatFileMention({ path: relativePath, kind }, false);
  const closedMention =
    mention !== undefined && kind === "directory" && mention.startsWith('@"')
      ? `${mention}"`
      : mention;
  event.dataTransfer.setData("text/plain", closedMention ?? relativePath);
}

function splitDisplayPath(relPath: string): { readonly name: string; readonly dir: string } {
  const clean = relPath.replaceAll("\\", "/").replace(/\/+$/u, "");
  const slash = clean.lastIndexOf("/");
  if (slash < 0) return { name: clean, dir: "" };
  return { name: clean.slice(slash + 1), dir: clean.slice(0, slash) };
}

interface ResolvedGitChangedEntry {
  readonly item: GitChangedFileItem;
  readonly path: string;
  readonly relativePath: string;
}

type GitChangedState =
  | { readonly kind: "idle" }
  | { readonly kind: "loading" }
  | { readonly kind: "not-repo" }
  | { readonly kind: "remote-unsupported" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly entries: readonly ResolvedGitChangedEntry[];
    };

type PathSearchState =
  | { readonly kind: "idle" }
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly results: readonly FileReferenceCandidate[] }
  | { readonly kind: "unsupported" }
  | { readonly kind: "error"; readonly message: string };

type ContentSearchState =
  | { readonly kind: "idle" }
  | { readonly kind: "loading" }
  | {
      readonly kind: "ready";
      readonly matches: readonly WorkspaceContentSearchMatch[];
      readonly truncated: boolean;
      readonly timedOut: boolean;
    }
  | { readonly kind: "unsupported" }
  | { readonly kind: "error"; readonly message: string };

/** What every level shares: the tab's tree, status maps, and row gestures. */
interface TreeContext {
  readonly state: FilesTabState;
  readonly workspaceRoot: string | undefined;
  readonly dragWorkspaceRoot: string | undefined;
  readonly sessionId: string;
  readonly selectedPath: string | null;
  readonly gitStatusByRel: ReadonlyMap<string, GitChangedFileItem>;
  readonly turnPathsRel: ReadonlySet<string>;
  readonly onToggle: (parent: string, path: string) => void;
  readonly onOpen: (path: string, line?: number) => void;
  readonly t: TranslateNS<"sidebarFiles">;
}

/** One entry's row, and its children when it is an expanded directory. */
function Entry({
  parent,
  entry,
  tree,
}: {
  parent: string;
  entry: WorkspaceDirectoryEntry;
  tree: TreeContext;
}): ReactNode {
  const path = childPath(parent, entry.name);
  const rel = relativePathFor(tree.workspaceRoot, path);
  if (entry.type === "directory") {
    const expanded = tree.state.expanded.includes(path);
    return (
      <li
        className={css.item}
        data-files-entry="directory"
        data-files-path={path}
        data-files-expanded={expanded || undefined}
      >
        <button
          type="button"
          draggable
          className={clsx(css.row, css.directoryRow)}
          aria-expanded={expanded}
          onDragStart={(event) => {
            startWorkspaceFileDrag(
              event,
              path,
              rel,
              "directory",
              tree.dragWorkspaceRoot,
              tree.sessionId,
            );
          }}
          onClick={() => {
            tree.onToggle(parent, path);
          }}
        >
          <span className={clsx(css.chevron, expanded && css.chevronExpanded)} aria-hidden="true">
            <IconChevronRightOutlineRegular size={12} />
          </span>
          {expanded ? (
            <IconFolderOpenRegular className={css.icon} />
          ) : (
            <IconFolderCloseRegular className={css.icon} />
          )}
          <span className={css.name}>{entry.name}</span>
        </button>
        {expanded && (
          <ul className={css.level} data-files-nested="true">
            <Level path={path} tree={tree} />
          </ul>
        )}
      </li>
    );
  }
  if (entry.type === "file") {
    const selected = tree.selectedPath === path;
    const gitItem = tree.gitStatusByRel.get(rel);
    const inTurn = tree.turnPathsRel.has(rel);
    return (
      <li className={css.item} data-files-entry="file" data-files-path={path}>
        <button
          type="button"
          draggable
          className={clsx(css.row, selected && css.rowSelected)}
          data-files-selected={selected || undefined}
          onDragStart={(event) => {
            startWorkspaceFileDrag(
              event,
              path,
              rel,
              "file",
              tree.dragWorkspaceRoot,
              tree.sessionId,
            );
          }}
          onClick={() => {
            tree.onOpen(path);
          }}
        >
          <span className={css.chevronSpacer} aria-hidden="true" />
          <FileTypeIcon kind={classifyFileType(entry.name)} size={16} className={css.fileIcon} />
          <span className={css.name}>{entry.name}</span>
          {(gitItem !== undefined || inTurn) && (
            <span className={css.rowBadges}>
              {inTurn && <span className={css.turnDot} aria-hidden="true" />}
              {gitItem !== undefined && (
                <span className={css.statusPill} data-git-status={gitItem.status}>
                  {gitStatusShortLabel(gitItem.status)}
                </span>
              )}
            </span>
          )}
        </button>
      </li>
    );
  }
  return (
    <li className={css.item} data-files-entry="other" data-files-path={path}>
      <span className={clsx(css.row, css.other)} aria-disabled="true" title={tree.t("entry.other")}>
        <span className={css.chevronSpacer} aria-hidden="true" />
        <span className={css.name}>{entry.name}</span>
      </span>
    </li>
  );
}

/** One directory's rows: its state while listing, its entries once listed. */
function Level({ path, tree }: { path: string; tree: TreeContext }): ReactNode {
  const { state, t } = tree;
  const level = state.levels[path];
  if (level === undefined || level.kind === "loading") {
    return (
      <li className={css.note} data-files-row="loading">
        {t("loading")}
      </li>
    );
  }
  if (level.kind === "failed") {
    return (
      <li className={css.note} data-files-row="failed" data-files-code={level.failure.code}>
        {failureLine(t, level.failure)}
      </li>
    );
  }
  const entries = orderEntries(level.level.entries);
  return (
    <>
      {level.failure !== undefined && (
        <li className={css.note} data-files-row="failed">
          {failureLine(t, level.failure)}
        </li>
      )}
      {entries.length === 0 && (
        <li className={css.note} data-files-row="empty">
          {t("empty")}
        </li>
      )}
      {entries.map((entry) => (
        <Entry key={entry.name} parent={path} entry={entry} tree={tree} />
      ))}
      {level.level.truncated && (
        <li className={css.note} data-files-row="truncated">
          {t("truncated")}
        </li>
      )}
    </>
  );
}

function FlatFileList({
  items,
  selectedPath,
  dragWorkspaceRoot,
  sessionId,
  onOpen,
  emptyMessage,
}: {
  readonly items: readonly {
    readonly path: string;
    readonly relativePath: string;
    readonly referencePath?: string;
    readonly kind: "file" | "directory";
    readonly status?: GitChangedFileItem["status"];
    readonly added?: number;
    readonly removed?: number;
  }[];
  readonly selectedPath: string | null;
  readonly dragWorkspaceRoot: string | undefined;
  readonly sessionId: string;
  readonly onOpen: (path: string, kind: "file" | "directory") => void;
  readonly emptyMessage: string;
}): ReactNode {
  if (items.length === 0) {
    return (
      <div className={css.emptyState} data-files-empty="">
        <p className={css.emptyLine}>{emptyMessage}</p>
      </div>
    );
  }
  return (
    <ul className={css.flatList}>
      {items.map((item) => {
        const { name, dir } = splitDisplayPath(item.relativePath);
        const selected = selectedPath === item.path;
        return (
          <li
            key={`${item.kind}:${item.relativePath}`}
            className={css.item}
            data-files-entry={item.kind}
            data-files-path={item.path}
          >
            <button
              type="button"
              draggable
              className={clsx(css.row, css.flatRow, selected && css.rowSelected)}
              data-files-selected={selected || undefined}
              title={item.relativePath}
              onDragStart={(event) => {
                startWorkspaceFileDrag(
                  event,
                  item.path,
                  item.referencePath ?? item.relativePath,
                  item.kind,
                  dragWorkspaceRoot,
                  sessionId,
                );
              }}
              onClick={() => {
                onOpen(item.path, item.kind);
              }}
            >
              {item.kind === "directory" ? (
                <IconFolderCloseRegular className={css.icon} />
              ) : (
                <FileTypeIcon kind={classifyFileType(name)} size={16} className={css.fileIcon} />
              )}
              <span className={css.flatText}>
                <span className={css.name}>{name}</span>
                {dir !== "" && <span className={css.dirHint}>{dir}</span>}
              </span>
              <span className={css.rowBadges}>
                {(item.added !== undefined && item.added > 0) ||
                (item.removed !== undefined && item.removed > 0) ? (
                  <span className={css.diffStat}>
                    {item.added !== undefined && item.added > 0 && (
                      <span className={css.diffAdd}>+{item.added}</span>
                    )}
                    {item.removed !== undefined && item.removed > 0 && (
                      <span className={css.diffDel}>-{item.removed}</span>
                    )}
                  </span>
                ) : null}
                {item.status !== undefined && (
                  <span className={css.statusPill} data-git-status={item.status}>
                    {gitStatusShortLabel(item.status)}
                  </span>
                )}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** The file tree's body: its root, tri-state AI workbench filters, and search. */
export function FilesBody({
  useTabInfo,
  sessionId,
  useSessions,
  useProjection,
  useStore,
  actions,
  start,
  syncExtraRoots,
  useWorkspaceRoots,
  refresh,
  setAutoRefresh,
  toggle,
  searchPaths,
  t,
  renderSlot,
}: FilesBodyProps): ReactNode {
  const { tab } = useTabInfo();
  const { signal, actions: tabActions } = tab;
  const cwd = useSessions((sessions) => sessions.byId[sessionId]?.cwd || undefined);
  const resolvedUseWorkspaceRoots = useWorkspaceRoots ?? useEmptyWorkspaceRoots;
  const workspaceRootPaths = resolvedUseWorkspaceRoots(cwd);
  const remoteHost = useSessions(
    (sessions) =>
      (
        sessions.byId[sessionId]?.projectionValues as
          | {
              readonly remoteHost?: {
                readonly hostId: string;
                readonly displayName?: string;
                readonly state: string;
                readonly workspaceFiles?: boolean;
              } | null;
            }
          | undefined
      )?.remoteHost,
  );
  const turnChangesProjection = useProjection(
    "codexhostTurnChanges" as never,
    (value) => value as Readonly<Record<string, readonly WebTurnFileSummary[]>> | undefined,
  );
  const remoteFilesReady =
    remoteHost != null && remoteHost.state === "connected" && remoteHost.workspaceFiles === true;
  const workspaceRoot = cwd ?? (remoteFilesReady ? "." : undefined);
  const dragWorkspaceRoot = cwd;
  const filterTabsId = useId();
  const bodyPanelId = `${filterTabsId}-panel`;
  const params = tab.navigation.params;
  const directory = params !== undefined && "directory" in params ? params.directory : undefined;
  const root = filesRoot(cwd, directory, remoteFilesReady);
  const isOutsideWorkspace =
    root !== undefined && (workspaceRoot === undefined || !isPathWithinRoot(workspaceRoot, root));
  const sessionRoots = useMemo<readonly string[]>(
    () =>
      remoteHost != null || directory !== undefined
        ? EMPTY_ROOTS
        : deduplicateSessionRoots(cwd, workspaceRootPaths),
    [remoteHost, directory, cwd, workspaceRootPaths],
  );
  const isMultiRoot = sessionRoots.length >= 2;
  const sessionRootsKey = JSON.stringify(sessionRoots);
  const extraRootsKey = sessionRoots.slice(1).join("\0");
  const stored = useStore((store) => store.byTab[tab.id]);
  const state = stored?.root === root ? stored : undefined;
  const stateLevelsRef = useRef(state?.levels);
  stateLevelsRef.current = state?.levels;
  const remoteSearchSupportRef = useRef<Map<string, boolean>>(new Map());
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollTopRef = useRef(0);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [filterMode, setFilterMode] = useState<FilesFilterMode>("all");
  const [searchInput, setSearchInput] = useState("");
  const [committedQuery, setCommittedQuery] = useState("");
  const composingRef = useRef(false);
  const [gitRefreshSeq, setGitRefreshSeq] = useState(0);
  const [gitState, setGitState] = useState<GitChangedState>({ kind: "idle" });
  const [pathSearchState, setPathSearchState] = useState<PathSearchState>({ kind: "idle" });
  const [contentSearchState, setContentSearchState] = useState<ContentSearchState>({
    kind: "idle",
  });
  const reloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (reloadTimerRef.current !== null) clearTimeout(reloadTimerRef.current);
    },
    [],
  );

  const parsedSearch = useMemo(() => parseFilesSearchQuery(committedQuery), [committedQuery]);
  const isContentSearchPrefix = searchInput.trimStart().startsWith("?");

  const turnFiles = useMemo<readonly TurnChangedFileItem[]>(
    () => extractLatestTurnChangedFiles(turnChangesProjection, workspaceRoot),
    [turnChangesProjection, workspaceRoot],
  );
  const turnPathsRel = useMemo(
    () => new Set(turnFiles.map((item) => item.relativePath)),
    [turnFiles],
  );

  // Load Git changed files for the active session workspace (aggregating across all source folders).
  useEffect(() => {
    if (root === undefined || signal.aborted) {
      setGitState({ kind: "idle" });
      return;
    }
    if (remoteHost != null) {
      setGitState({ kind: "remote-unsupported" });
      return;
    }
    const controller = new AbortController();
    const onAbort = (): void => {
      controller.abort();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    setGitState((prev) => (prev.kind === "ready" ? prev : { kind: "loading" }));

    const loadSingleRepo = async (): Promise<void> => {
      const result = await fetchGitStatus(sessionId, controller.signal);
      if (controller.signal.aborted) return;
      if (!result.isGitRepo) {
        setGitState({ kind: "not-repo" });
        return;
      }
      const entries = normalizeGitChangedFiles(result).map((item) => ({
        item,
        ...resolveGitChangedEntry(result.repoRoot, workspaceRoot, item.path),
      }));
      setGitState({ kind: "ready", entries });
    };

    const loadMultiRepo = async (): Promise<void> => {
      const reposResult = await fetchGitRepos(sessionId, controller.signal).catch(() => undefined);
      if (controller.signal.aborted) return;
      if (reposResult === undefined || reposResult.repos.length === 0) {
        await loadSingleRepo();
        return;
      }
      const settled = await Promise.allSettled(
        reposResult.repos.map((repo) =>
          fetchGitStatus(sessionId, controller.signal, repo.repoRoot).then((status) => ({
            repoRoot: status.repoRoot ?? repo.repoRoot,
            status,
          })),
        ),
      );
      if (controller.signal.aborted) return;
      const seenPaths = new Set<string>();
      const entries: ResolvedGitChangedEntry[] = [];
      let anyRepo = false;
      let firstError: string | undefined;
      for (const outcome of settled) {
        if (outcome.status === "rejected") {
          firstError ??=
            outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
          continue;
        }
        if (!outcome.value.status.isGitRepo) continue;
        anyRepo = true;
        for (const item of normalizeGitChangedFiles(outcome.value.status)) {
          const resolved = resolveGitChangedEntry(outcome.value.repoRoot, workspaceRoot, item.path);
          const key = rootCompareKey(resolved.path);
          if (seenPaths.has(key)) continue;
          seenPaths.add(key);
          entries.push({ item, ...resolved });
        }
      }
      if (firstError !== undefined && entries.length === 0) {
        setGitState({ kind: "error", message: firstError });
        return;
      }
      if (!anyRepo) {
        setGitState({ kind: "not-repo" });
        return;
      }
      setGitState({ kind: "ready", entries });
    };

    void (isMultiRoot ? loadMultiRepo() : loadSingleRepo()).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof WorkbenchRpcError) {
        if (error.code === "git/not-repo") {
          setGitState({ kind: "not-repo" });
          return;
        }
        if (error.code === "git/remote-unsupported") {
          setGitState({ kind: "remote-unsupported" });
          return;
        }
      }
      setGitState({
        kind: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    });
    return () => {
      signal.removeEventListener("abort", onAbort);
      controller.abort();
    };
  }, [
    sessionId,
    root,
    workspaceRoot,
    remoteHost,
    gitRefreshSeq,
    isMultiRoot,
    extraRootsKey,
    signal,
  ]);

  // Refresh Git status automatically when turn changes update (agent edited files).
  const turnFingerprint = useMemo(
    () => turnFiles.map((item) => `${item.relativePath}:${item.added}:${item.removed}`).join("|"),
    [turnFiles],
  );
  useEffect(() => {
    if (turnFingerprint === "") return;
    setGitRefreshSeq((seq) => seq + 1);
  }, [turnFingerprint]);

  const resolvedGitEntries = gitState.kind === "ready" ? gitState.entries : [];
  const gitStatusByRel = useMemo(() => {
    const map = new Map<string, GitChangedFileItem>();
    for (const entry of resolvedGitEntries) map.set(entry.relativePath, entry.item);
    return map;
  }, [resolvedGitEntries]);

  // Path fuzzy search (when filter === "all" and query is non-empty without `?`).
  useEffect(() => {
    if (
      root === undefined ||
      isOutsideWorkspace ||
      parsedSearch.mode !== "path" ||
      parsedSearch.needle === "" ||
      filterMode !== "all" ||
      searchPaths === undefined
    ) {
      setPathSearchState({ kind: "idle" });
      return;
    }
    if (remoteHost != null && !remoteFilesReady) {
      setPathSearchState({ kind: "unsupported" });
      return;
    }
    const supportKey = `${sessionId}:${remoteHost?.hostId ?? ""}`;
    if (remoteHost != null && remoteSearchSupportRef.current.get(supportKey) === false) {
      setPathSearchState({ kind: "unsupported" });
      return;
    }
    const controller = new AbortController();
    const onAbort = (): void => {
      controller.abort();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    setPathSearchState({ kind: "loading" });
    const timer = setTimeout(() => {
      void searchPaths(parsedSearch.needle, controller.signal)
        .then(async (result) => {
          if (controller.signal.aborted) return;
          if (!result.ok) {
            const errorCode: string = result.error.code;
            if (errorCode === "remote/workspace-files-unsupported") {
              if (remoteHost != null) remoteSearchSupportRef.current.set(supportKey, false);
              setPathSearchState({ kind: "unsupported" });
              return;
            }
            setPathSearchState({ kind: "error", message: result.error.message });
            return;
          }
          if (result.value.length > 0) {
            if (remoteHost != null) remoteSearchSupportRef.current.set(supportKey, true);
            setPathSearchState({ kind: "ready", results: result.value });
            return;
          }
          if (remoteHost == null || remoteSearchSupportRef.current.get(supportKey) === true) {
            setPathSearchState({ kind: "ready", results: [] });
            return;
          }
          // Probe empty query once per remote connection to distinguish legacy peers
          // lacking `/search` (which return `[]` unconditionally) from genuine 0 results.
          const probe = await searchPaths("", controller.signal).catch(() => undefined);
          if (controller.signal.aborted) return;
          if (probe === undefined || !probe.ok) {
            remoteSearchSupportRef.current.set(supportKey, false);
            setPathSearchState({ kind: "unsupported" });
            return;
          }
          if (probe.value.length > 0) {
            remoteSearchSupportRef.current.set(supportKey, true);
            setPathSearchState({ kind: "ready", results: [] });
            return;
          }
          const hasLoadedEntries = Object.values(stateLevelsRef.current ?? {}).some(
            (level) => level.kind === "ready" && level.level.entries.length > 0,
          );
          if (hasLoadedEntries) {
            remoteSearchSupportRef.current.set(supportKey, false);
            setPathSearchState({ kind: "unsupported" });
            return;
          }
          setPathSearchState({ kind: "ready", results: [] });
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setPathSearchState({
            kind: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      controller.abort();
    };
  }, [
    root,
    sessionRootsKey,
    isOutsideWorkspace,
    sessionId,
    remoteHost,
    remoteFilesReady,
    parsedSearch.mode,
    parsedSearch.needle,
    filterMode,
    searchPaths,
    signal,
  ]);

  // Content search (`?` prefix).
  useEffect(() => {
    if (root === undefined || parsedSearch.mode !== "content" || parsedSearch.needle === "") {
      setContentSearchState({ kind: "idle" });
      return;
    }
    if (remoteHost != null) {
      setContentSearchState({ kind: "unsupported" });
      return;
    }
    const controller = new AbortController();
    const onAbort = (): void => {
      controller.abort();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    setContentSearchState({ kind: "loading" });
    const timer = setTimeout(() => {
      void searchWorkspaceContentRpc(sessionId, parsedSearch.needle, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return;
          setContentSearchState({
            kind: "ready",
            matches: result.matches,
            truncated: result.truncated,
            timedOut: result.timedOut === true,
          });
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          if (
            error instanceof WorkbenchRpcError &&
            error.code === "remote/workspace-files-unsupported"
          ) {
            setContentSearchState({ kind: "unsupported" });
            return;
          }
          setContentSearchState({
            kind: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      controller.abort();
    };
  }, [
    sessionId,
    root,
    sessionRootsKey,
    remoteHost,
    parsedSearch.mode,
    parsedSearch.needle,
    signal,
  ]);

  const refreshAll = useCallback(() => {
    remoteSearchSupportRef.current.clear();
    refresh(tab.id);
    setGitRefreshSeq((seq) => seq + 1);
  }, [refresh, tab.id]);

  useEffect(
    () =>
      tab.actions.bindCommands({
        refresh: refreshAll,
      }),
    [tab.actions, refreshAll],
  );

  const seeded = state !== undefined;
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (seeded && body !== null) {
      body.scrollTop = state.scrollTop;
      scrollTopRef.current = body.scrollTop;
    }
  }, [seeded]);

  useEffect(
    () => () => {
      if (seeded && !signal.aborted) actions.scrolled(tab.id, scrollTopRef.current);
    },
    [seeded, signal, tab.id, actions],
  );

  useEffect(() => {
    if (state !== undefined || root === undefined || signal.aborted) return;
    start(tab.id, root, signal);
  }, [state, root, tab.id, signal, start]);

  useEffect(() => {
    if (state === undefined || signal.aborted || syncExtraRoots === undefined) return;
    syncExtraRoots(tab.id, sessionRoots.slice(1), signal);
  }, [state?.root, tab.id, extraRootsKey, signal, syncExtraRoots]);

  if (root === undefined) {
    const emptyLine =
      remoteHost == null
        ? t("noWorkspace")
        : remoteHost.state !== "connected"
          ? t("error.remoteOffline")
          : remoteHost.workspaceFiles === false
            ? t(
                remoteHost.hostId.startsWith("remote-peer:")
                  ? "error.remoteUpgradeRequired"
                  : "error.remoteUnsupported",
              )
            : t("noWorkspace");
    return (
      <div className={css.status} data-files-state="no-workspace">
        <p className={css.statusLine}>{emptyLine}</p>
      </div>
    );
  }
  if (state === undefined) return null;

  const openFile = (path: string, line?: number): void => {
    setSelectedPath(path);
    const options =
      line === undefined
        ? undefined
        : ({ params: { line } } as Parameters<typeof tabActions.openResource>[1]);
    tabActions.openResource(fileAddressFor(sessionId, cwd, path), options);
  };

  const openEntry = (path: string, kind: "file" | "directory"): void => {
    if (kind === "directory") {
      tabActions.openTab("files", { params: { directory: path } });
      return;
    }
    openFile(path);
  };

  const headerFullPath = isMultiRoot
    ? sessionRoots.join("\n")
    : state.root === "." && remoteHost?.displayName
      ? remoteHost.displayName
      : state.root;
  const headerWorkspaceLabel = compactWorkspaceLabel(state.root, remoteHost?.displayName);

  const tree: TreeContext = {
    state,
    workspaceRoot,
    dragWorkspaceRoot,
    sessionId,
    selectedPath,
    gitStatusByRel,
    turnPathsRel,
    onToggle: (parent, path) => {
      toggle(tab.id, parent, path, state.expanded, signal);
    },
    onOpen: openFile,
    t,
  };

  const reload = (): void => {
    setReloading(true);
    if (reloadTimerRef.current !== null) clearTimeout(reloadTimerRef.current);
    reloadTimerRef.current = setTimeout(() => {
      reloadTimerRef.current = null;
      setReloading(false);
    }, 440);
    refreshAll();
  };

  const rootLevel = state.levels[state.root];
  const rootCount = isMultiRoot
    ? sessionRoots.reduce<number | undefined>((total, rootPath) => {
        const level = state.levels[rootPath];
        if (level?.kind !== "ready") return total;
        return (total ?? 0) + level.level.entries.length;
      }, undefined)
    : rootLevel?.kind === "ready"
      ? rootLevel.level.entries.length
      : undefined;
  const searchBaseRoot = workspaceRoot ?? state.root;

  const filteredGitItems = filterItemsByPath(
    resolvedGitEntries,
    (entry) => displayPathAcrossRoots(entry.path, entry.relativePath, sessionRoots),
    parsedSearch.mode === "path" ? parsedSearch.needle : "",
  ).map((entry) => ({
    path: entry.path,
    relativePath: displayPathAcrossRoots(entry.path, entry.relativePath, sessionRoots),
    referencePath: entry.relativePath,
    kind: "file" as const,
    status: entry.item.status,
    added: entry.item.additions,
    removed: entry.item.deletions,
  }));

  const filteredTurnItems = filterItemsByPath(
    turnFiles,
    (item) => item.relativePath,
    parsedSearch.mode === "path" ? parsedSearch.needle : "",
  ).map((item) => ({
    path:
      workspaceRoot !== undefined
        ? resolvePathUnderRoot(workspaceRoot, item.relativePath)
        : item.path,
    relativePath: item.relativePath,
    kind: "file" as const,
    status: gitStatusByRel.get(item.relativePath)?.status,
    added: item.added,
    removed: item.removed,
  }));

  const pathSearchItems = (() => {
    if (parsedSearch.mode !== "path" || filterMode !== "all") return [];
    if (
      !isOutsideWorkspace &&
      pathSearchState.kind === "ready" &&
      pathSearchState.results.length > 0
    ) {
      return pathSearchState.results.map((candidate) => {
        const absPath = resolvePathUnderRoot(searchBaseRoot, candidate.path);
        return {
          path: absPath,
          relativePath: displayPathAcrossRoots(absPath, candidate.path, sessionRoots),
          referencePath: candidate.path,
          kind: candidate.kind,
          status: gitStatusByRel.get(candidate.path)?.status,
        };
      });
    }
    if (
      isOutsideWorkspace ||
      searchPaths === undefined ||
      pathSearchState.kind === "error" ||
      pathSearchState.kind === "unsupported"
    ) {
      return searchLoadedTreeEntries(
        isOutsideWorkspace ? state.root : searchBaseRoot,
        workspaceRoot,
        state.levels,
        parsedSearch.needle,
      ).map((item) => ({
        ...item,
        relativePath: displayPathAcrossRoots(item.path, item.relativePath, sessionRoots),
        status: gitStatusByRel.get(item.relativePath)?.status,
      }));
    }
    return [];
  })();

  const clearSearch = (): void => {
    setSearchInput("");
    setCommittedQuery("");
  };

  const renderBodyContent = (): ReactNode => {
    // 1. Full-text content search (`?` prefix)
    if (parsedSearch.mode === "content") {
      if (parsedSearch.needle === "") {
        return (
          <div className={css.emptyState} data-files-content-search="hint">
            <p className={css.emptyLine}>{t("search.contentHint")}</p>
          </div>
        );
      }
      if (contentSearchState.kind === "loading" || contentSearchState.kind === "idle") {
        return (
          <div className={css.emptyState} data-files-content-search="loading">
            <p className={css.emptyLine}>{t("search.searching")}</p>
          </div>
        );
      }
      if (contentSearchState.kind === "unsupported") {
        return (
          <div className={css.emptyState} data-files-content-search="unsupported">
            <p className={css.emptyLine}>{t("search.contentUnsupported")}</p>
          </div>
        );
      }
      if (contentSearchState.kind === "error") {
        return (
          <div className={css.emptyState} data-files-content-search="error">
            <p className={css.emptyLine}>
              {t("search.failed", { message: contentSearchState.message })}
            </p>
          </div>
        );
      }
      const contentBanner = contentSearchState.timedOut
        ? t("search.timedOut")
        : contentSearchState.truncated
          ? t("search.truncated")
          : null;
      if (contentSearchState.matches.length === 0) {
        return (
          <div
            className={css.emptyState}
            data-files-content-search={
              contentSearchState.timedOut
                ? "timed-out"
                : contentSearchState.truncated
                  ? "truncated"
                  : "empty"
            }
          >
            {contentBanner !== null && (
              <p className={css.searchBanner} role="status" data-files-content-banner="">
                {contentBanner}
              </p>
            )}
            <p className={css.emptyLine}>{t("search.noResults")}</p>
          </div>
        );
      }
      return (
        <div className={css.searchResults} data-files-content-search="results">
          <ul className={css.flatList}>
            {contentSearchState.matches.map((match, idx) => {
              const absPath = resolvePathUnderRoot(searchBaseRoot, match.path);
              const displayPath = displayPathAcrossRoots(absPath, match.path, sessionRoots);
              const { name, dir } = splitDisplayPath(displayPath);
              return (
                <li
                  key={`${match.path}:${match.line}:${match.column}:${idx}`}
                  className={css.item}
                  data-files-content-match=""
                >
                  <button
                    type="button"
                    draggable
                    className={clsx(css.row, css.matchRow)}
                    title={`${displayPath}:${match.line}`}
                    onDragStart={(event) => {
                      startWorkspaceFileDrag(
                        event,
                        absPath,
                        match.path,
                        "file",
                        dragWorkspaceRoot,
                        sessionId,
                      );
                    }}
                    onClick={() => {
                      openFile(absPath, match.line);
                    }}
                  >
                    <span className={css.matchHeader}>
                      <FileTypeIcon
                        kind={classifyFileType(name)}
                        size={14}
                        className={css.fileIcon}
                      />
                      <span className={css.name}>{name}</span>
                      {dir !== "" && <span className={css.dirHint}>{dir}</span>}
                      <span className={css.lineBadge}>:{match.line}</span>
                    </span>
                    <code className={css.matchPreview}>{match.preview}</code>
                  </button>
                </li>
              );
            })}
          </ul>
          {contentBanner !== null && (
            <p className={css.searchBanner} role="status" data-files-content-banner="">
              {contentBanner}
            </p>
          )}
        </div>
      );
    }

    // 2. Changed (Git) tab
    if (filterMode === "changed") {
      if (gitState.kind === "loading" || gitState.kind === "idle") {
        return (
          <div className={css.emptyState} data-files-changed="loading">
            <p className={css.emptyLine}>{t("changed.loading")}</p>
          </div>
        );
      }
      if (gitState.kind === "not-repo") {
        return (
          <div className={css.emptyState} data-files-changed="not-repo">
            <p className={css.emptyLine}>{t("changed.notRepo")}</p>
          </div>
        );
      }
      if (gitState.kind === "remote-unsupported") {
        return (
          <div className={css.emptyState} data-files-changed="remote-unsupported">
            <p className={css.emptyLine}>{t("changed.remoteUnsupported")}</p>
          </div>
        );
      }
      if (gitState.kind === "error") {
        return (
          <div className={css.emptyState} data-files-changed="error">
            <p className={css.emptyLine}>{t("changed.failed", { message: gitState.message })}</p>
          </div>
        );
      }
      return (
        <FlatFileList
          items={filteredGitItems}
          selectedPath={selectedPath}
          dragWorkspaceRoot={dragWorkspaceRoot}
          sessionId={sessionId}
          onOpen={openEntry}
          emptyMessage={parsedSearch.mode === "path" ? t("search.noResults") : t("changed.empty")}
        />
      );
    }

    // 3. This Turn tab
    if (filterMode === "turn") {
      return (
        <FlatFileList
          items={filteredTurnItems}
          selectedPath={selectedPath}
          dragWorkspaceRoot={dragWorkspaceRoot}
          sessionId={sessionId}
          onOpen={openEntry}
          emptyMessage={parsedSearch.mode === "path" ? t("search.noResults") : t("turn.empty")}
        />
      );
    }

    // 4. All tab with path search active
    if (parsedSearch.mode === "path") {
      if (pathSearchState.kind === "loading") {
        return (
          <div className={css.emptyState} data-files-path-search="loading">
            <p className={css.emptyLine}>{t("search.searching")}</p>
          </div>
        );
      }
      return (
        <FlatFileList
          items={pathSearchItems}
          selectedPath={selectedPath}
          dragWorkspaceRoot={dragWorkspaceRoot}
          sessionId={sessionId}
          onOpen={openEntry}
          emptyMessage={t("search.noResults")}
        />
      );
    }

    // 5. All tab default tree
    if (isMultiRoot) {
      return (
        <div className={css.multiRootList} data-files-multi-root="true">
          {sessionRoots.map((rootPath, index) => {
            const expanded = state.expanded.includes(rootPath);
            return (
              <section
                key={rootPath}
                className={css.rootSection}
                data-files-root-section={rootPath}
              >
                <button
                  type="button"
                  className={clsx(css.row, css.directoryRow, css.rootHeader)}
                  aria-expanded={expanded}
                  title={rootPath}
                  onClick={() => {
                    tree.onToggle("", rootPath);
                  }}
                >
                  <span
                    className={clsx(css.chevron, expanded && css.chevronExpanded)}
                    aria-hidden="true"
                  >
                    <IconChevronRightOutlineRegular size={12} />
                  </span>
                  {expanded ? (
                    <IconFolderOpenRegular className={css.icon} />
                  ) : (
                    <IconFolderCloseRegular className={css.icon} />
                  )}
                  <span className={css.name}>{compactWorkspaceLabel(rootPath)}</span>
                  {index === 0 && (
                    <span className={css.rootPrimaryBadge}>{t("multiRoot.primary")}</span>
                  )}
                </button>
                {expanded && (
                  <ul className={css.level} data-files-nested="true">
                    <Level path={rootPath} tree={tree} />
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      );
    }

    return (
      <ul className={css.level}>
        <Level path={state.root} tree={tree} />
      </ul>
    );
  };

  const filterTabItems: readonly [
    SegmentedTab<FilesFilterMode>,
    ...SegmentedTab<FilesFilterMode>[],
  ] = [
    {
      value: "all",
      id: `${filterTabsId}-all`,
      panelId: bodyPanelId,
      label: (
        <span className={css.segmentContent} data-files-filter="all">
          <span className={css.segmentLabel}>{t("filter.all")}</span>
          {rootCount !== undefined && <span className={css.segmentCount}>{rootCount}</span>}
        </span>
      ),
    },
    {
      value: "changed",
      id: `${filterTabsId}-changed`,
      panelId: bodyPanelId,
      label: (
        <span className={css.segmentContent} data-files-filter="changed">
          <span className={css.segmentLabel}>{t("filter.changed")}</span>
          {gitState.kind === "ready" && (
            <span
              className={clsx(
                css.segmentCount,
                resolvedGitEntries.length > 0 && css.segmentCountAccent,
              )}
            >
              {resolvedGitEntries.length}
            </span>
          )}
        </span>
      ),
    },
    {
      value: "turn",
      id: `${filterTabsId}-turn`,
      panelId: bodyPanelId,
      label: (
        <span className={css.segmentContent} data-files-filter="turn">
          <span className={css.segmentLabel}>{t("filter.turn")}</span>
          <span className={clsx(css.segmentCount, turnFiles.length > 0 && css.segmentCountAccent)}>
            {turnFiles.length}
          </span>
        </span>
      ),
    },
  ];

  return (
    <div className={css.root} data-files-state="tree" data-files-root={state.root}>
      <div className={css.header}>
        <Tooltip label={headerFullPath} side="bottom" delayMs={250}>
          <span className={css.workspacePill} title={headerFullPath} data-files-path="">
            <IconFolderCloseRegular size={13} className={css.workspacePillIcon} />
            <span className={css.workspacePillName}>{headerWorkspaceLabel}</span>
            {isMultiRoot && (
              <span className={css.multiRootCount}>
                {t("multiRoot.folderCount", { n: sessionRoots.length })}
              </span>
            )}
          </span>
        </Tooltip>
        <div className={css.headerActions}>
          <span hidden>
            <button
              type="button"
              className={css.tool}
              aria-label={t("autoRefresh")}
              aria-pressed={state.autoRefresh}
              data-files-auto-refresh
              title={t(state.autoRefresh ? "autoRefresh.disable" : "autoRefresh.enable")}
              onClick={() => {
                setAutoRefresh(tab.id, !state.autoRefresh);
              }}
            >
              {state.autoRefresh ? <IconPauseOutlineRegular /> : <IconPlayOutlineRegular />}
            </button>
          </span>
          {remoteHost == null &&
            !sessionId.startsWith("web-remote:") &&
            !sessionId.startsWith("remote-control:") &&
            isAbsoluteWorkspacePath(state.root) &&
            renderSlot("sidebar.right.tab.files.actions", { absolutePath: state.root })}
          <Tooltip
            label={t("reload")}
            shortcutKeys={tab.refreshShortcut?.keys}
            side="bottom"
            delayMs={500}
          >
            <button
              type="button"
              className={css.tool}
              aria-label={t("reload")}
              aria-keyshortcuts={tab.refreshShortcut?.aria}
              data-files-reload
              data-reloading={reloading || undefined}
              onClick={reload}
            >
              <IconRefreshOutlineRegular />
            </button>
          </Tooltip>
        </div>
      </div>

      <div className={css.workbenchBar} data-files-workbench-bar="">
        <div className={css.filterTabsWrap} data-files-filter-tabs="">
          <SegmentedTabs<FilesFilterMode>
            className={css.filterTabs}
            label={t("filter.label")}
            items={filterTabItems}
            value={filterMode}
            onChange={setFilterMode}
          />
        </div>

        <div
          className={clsx(css.searchBox, isContentSearchPrefix && css.searchBoxContent)}
          data-files-search-mode={isContentSearchPrefix ? "content" : "path"}
        >
          <span className={css.searchIcon} aria-hidden="true">
            <IconSearchOutlineRegular size={14} />
          </span>
          {isContentSearchPrefix && (
            <span className={css.contentModeBadge}>{t("search.contentBadge")}</span>
          )}
          <input
            type="text"
            className={css.searchInput}
            aria-label={t("search.aria")}
            placeholder={t("search.placeholder")}
            value={searchInput}
            data-files-search-input=""
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(event) => {
              composingRef.current = false;
              const nextValue = event.currentTarget.value;
              setSearchInput(nextValue);
              setCommittedQuery(nextValue);
            }}
            onChange={(event) => {
              const nextValue = event.currentTarget.value;
              setSearchInput(nextValue);
              if (!composingRef.current) {
                setCommittedQuery(nextValue);
              }
            }}
            onKeyDown={(event) => {
              if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
                return;
              }
              if (event.key === "Escape" && searchInput !== "") {
                event.preventDefault();
                clearSearch();
                return;
              }
              if (event.key === "Enter") {
                if (
                  parsedSearch.mode === "content" &&
                  contentSearchState.kind === "ready" &&
                  contentSearchState.matches[0] !== undefined
                ) {
                  event.preventDefault();
                  const first = contentSearchState.matches[0];
                  openFile(resolvePathUnderRoot(searchBaseRoot, first.path), first.line);
                } else if (parsedSearch.mode === "path") {
                  const candidate =
                    filterMode === "changed"
                      ? filteredGitItems[0]
                      : filterMode === "turn"
                        ? filteredTurnItems[0]
                        : pathSearchItems[0];
                  if (candidate !== undefined) {
                    event.preventDefault();
                    openEntry(candidate.path, candidate.kind);
                  }
                }
              }
            }}
          />
          {searchInput !== "" && (
            <button
              type="button"
              className={css.searchClear}
              aria-label={t("search.clear")}
              onClick={clearSearch}
            >
              <IconCloseFillRegular size={14} />
            </button>
          )}
        </div>
      </div>

      <div
        ref={bodyRef}
        id={bodyPanelId}
        role="tabpanel"
        aria-labelledby={`${filterTabsId}-${filterMode}`}
        className={css.body}
        data-files-body
        onScroll={(event) => {
          scrollTopRef.current = event.currentTarget.scrollTop;
        }}
      >
        {renderBodyContent()}
      </div>
    </div>
  );
}
