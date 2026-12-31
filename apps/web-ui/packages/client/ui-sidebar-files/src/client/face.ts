/**
 * The tree's asynchronous half: listing directories into the store.
 *
 * The component never awaits anything. It calls `start` / `refresh` / `toggle`, and
 * this face performs the listing and writes the outcome through the store's own
 * actions — the Slot-standard `inject` shape, so the session id is resolved by
 * the framework and the write set stays the store's.
 *
 * The listing itself is bound here to the Client Remote face: the tree keys
 * every level by absolute path and hands the endpoint that same absolute path;
 * the endpoint answers with the directory's workspace-relative path as well,
 * which the tree has no use for and drops.
 *
 * One level has one listing in force: asking for a level again — the reload
 * gesture, a directory reopened after a reset — retires the listing still in
 * flight for it, whose settlement then writes nothing. Cleanup rides the owner's
 * `signal`: a request is not made for a record that already ended, and when the
 * record goes away the bucket and the tab's listing bookkeeping are forgotten,
 * so no later settlement writes to it.
 */
import type { ClientRemote, RemoteResult } from "@deepseek-ai/dsh-api-remotes/client";
import type { BoundActions } from "@deepseek-ai/dsh-client-store";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { DirLevel, createFilesStore } from "./store.ts";
import type { WorkspaceFileWatchFrame } from "@deepseek-ai/dsh-api-workspace-files/types";
import type { FileReferenceCandidate } from "@deepseek-ai/dsh-file-reference/types";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import { DirectoryNode } from "./directory-node.ts";
export { childPath } from "./root.ts";

/**
 * Observe one directory without recursively watching its descendants.
 * @param sessionId - Session owning the directory tree.
 * @param path - absolute directory path.
 * @param signal - node lifetime.
 * @returns readiness and invalidation notifications.
 */
export type WatchWorkspaceDirectory = (
  sessionId: SessionId,
  path: string,
  signal: AbortSignal,
) => AsyncIterable<"ready" | "change">;

/**
 * Bind directory observation to the Remote stream supervisor.
 * @param remote - Client Remote with workspace file streams.
 * @returns a watcher that awaits stream disposal when its node ends.
 */
export function createWatch(remote: ClientRemote): WatchWorkspaceDirectory {
  return async function* (sessionId, path, signal) {
    const aborted = (): boolean => signal.aborted;
    if (aborted()) return;
    const stream = remote.$stream<WorkspaceFileWatchFrame>({
      name: `directory ${path}`,
      open: (lifetime) => remote.workspaceFiles.changes(sessionId, path, lifetime),
      ended: () => new Error(`Directory watch ended: ${path}`),
    });
    const abort = (): void => {
      void stream.dispose();
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      for await (const item of stream) {
        if (aborted()) return;
        if (item.value.kind === "ready") item.accept();
        yield item.value.kind;
      }
    } finally {
      signal.removeEventListener("abort", abort);
      await stream.dispose();
    }
  };
}

/**
 * One directory listing, bound to a Remote face.
 *
 * The session travels with the call because the endpoint resolves the workspace
 * root from it: the same path means different directories in different sessions.
 * A Remote call does not reject — the result carries the failure.
 */
export type ListWorkspaceDirectory = (
  sessionId: SessionId,
  path: string,
  signal: AbortSignal,
) => Promise<RemoteResult<DirLevel>>;

/**
 * The slice of the Client Remote face this package calls: the `workspaceFiles`
 * namespace's `list`, exactly as the Host's generated client declares it.
 */
export type WorkspaceFilesListRemote = {
  readonly workspaceFiles: Pick<ClientRemote["workspaceFiles"], "list">;
};

/**
 * Bind the listing to one Remote face, keeping only what the tree stores.
 * @param remote - the Client Remote face carrying the `workspaceFiles` namespace.
 * @returns the listing the tree's face performs.
 */
export function createList(remote: WorkspaceFilesListRemote): ListWorkspaceDirectory {
  return async (sessionId, path, signal) => {
    const result = await remote.workspaceFiles.list(sessionId, path, signal);
    if (!result.ok) return result;
    return {
      ok: true,
      value: { entries: result.value.entries, truncated: result.value.truncated },
    };
  };
}

/** The tree's injected business face, as the body receives it. */
export interface FilesInjected {
  /** Refresh the open directory tree. @param tabId - owning tab. */
  readonly refresh: (tabId: TabId) => void;
  /** Control automatic rereads without closing watches. @param tabId - owning tab. @param enabled - automatic-refresh setting. */
  readonly setAutoRefresh: (tabId: TabId, enabled: boolean) => void;
  /**
   * Seed this tab's tree and list its root.
   * @param tabId - the tab being drawn.
   * @param root - absolute or workspace-relative path to the directory to list.
   * @param signal - the tab record's lifetime.
   */
  readonly start: (tabId: TabId, root: string, signal: AbortSignal) => void;
  /**
   * Synchronize secondary source folder roots for a multi-root workspace on this tab.
   */
  readonly syncExtraRoots?: (
    tabId: TabId,
    extraRoots: readonly string[],
    signal: AbortSignal,
  ) => void;
  /**
   * Subscribe to the workspace's ordered source folder paths for this session.
   */
  readonly useWorkspaceRoots?: (cwd?: string) => readonly string[];
  /**
   * List one directory into the store.
   * @param tabId - the tab being drawn.
   * @param path - absolute directory path.
   * @param signal - the tab record's lifetime.
   */
  readonly load: (tabId: TabId, path: string, signal: AbortSignal) => void;
  /**
   * Open or collapse one directory, retaining intent during ancestor restoration.
   * @param tabId - the tab being drawn.
   * @param parentPath - the listed parent directory's exact tree key.
   * @param path - absolute directory path.
   * @param expanded - current expansion preferences, including descendants to restore.
   * @param signal - the tab record's lifetime.
   */
  readonly toggle: (
    tabId: TabId,
    parentPath: string,
    path: string,
    expanded: readonly string[],
    signal: AbortSignal,
  ) => void;
  /** Optional bounded fuzzy path search over the workspace root. */
  readonly searchPaths?: (
    query: string,
    signal: AbortSignal,
  ) => Promise<RemoteResult<readonly FileReferenceCandidate[]>>;
}

/** Optional workspace path search callback bound to a Client Remote. */
export type SearchWorkspacePaths = (
  sessionId: SessionId,
  query: string,
  signal: AbortSignal,
) => Promise<RemoteResult<readonly FileReferenceCandidate[]>>;

/**
 * Bind the tree's face to one directory listing.
 * @param list - the bound `workspaceFiles.list` call.
 * @param watch - target-scoped directory observation.
 * @param searchPaths - optional bounded workspace path search.
 * @returns the Slot `inject` factory: session and bound actions in, face out.
 */
export function filesFace(
  list: ListWorkspaceDirectory,
  watch: WatchWorkspaceDirectory,
  searchPaths?: SearchWorkspacePaths,
  workspaceRootsFor?: (sessionId: SessionId) => (cwd?: string) => readonly string[],
): (
  sessionId: SessionId,
  actions: BoundActions<ReturnType<typeof createFilesStore>>,
) => FilesInjected {
  return (
    sessionId: SessionId,
    actions: BoundActions<ReturnType<typeof createFilesStore>>,
  ): FilesInjected => {
    /** Per tab, per absolute path: the listing generation a settlement must match; the latest request wins. */
    const generations = new Map<TabId, Map<string, number>>();
    const primaryRoots = new Map<TabId, string>();
    const roots = new Map<TabId, Map<string, DirectoryNode>>();
    const nextGeneration = (tabId: TabId, path: string): number => {
      const byPath = generations.get(tabId) ?? new Map<string, number>();
      generations.set(tabId, byPath);
      const generation = (byPath.get(path) ?? 0) + 1;
      byPath.set(path, generation);
      return generation;
    };
    const load = async (
      tabId: TabId,
      path: string,
      signal: AbortSignal,
    ): Promise<DirLevel | undefined> => {
      if (signal.aborted) return;
      const generation = nextGeneration(tabId, path);
      actions.loading(tabId, path);
      return list(sessionId, path, signal).then((result) => {
        // A newer listing of this level was asked for since, or the record is
        // gone and its bookkeeping with it: nothing left for this one to write.
        if (signal.aborted || generations.get(tabId)?.get(path) !== generation) return;
        if (result.ok) actions.loaded(tabId, path, result.value);
        else actions.failed(tabId, path, result.error);
        return result.ok ? result.value : undefined;
      });
    };
    const createNode = (tabId: TabId, rootPath: string, signal: AbortSignal): DirectoryNode => {
      const node = new DirectoryNode(
        rootPath,
        (path, lifetime) => load(tabId, path, lifetime),
        (path, lifetime) => watch(sessionId, path, lifetime),
        (path, error) => {
          if (roots.get(tabId)?.get(rootPath) === node)
            actions.failed(
              tabId,
              path,
              new RemoteError(
                "gateway/internal",
                error instanceof Error ? error.message : String(error),
                {},
              ),
            );
        },
        signal,
      );
      return node;
    };
    const closeTabNodes = (tabId: TabId): void => {
      const tabNodes = roots.get(tabId);
      if (tabNodes) {
        for (const node of tabNodes.values()) void node.close();
      }
      roots.delete(tabId);
      primaryRoots.delete(tabId);
      generations.delete(tabId);
    };
    return {
      refresh: (tabId) => {
        const tabNodes = roots.get(tabId);
        if (!tabNodes) return;
        for (const node of tabNodes.values()) void node.refreshTree();
      },
      setAutoRefresh: (tabId, enabled) => {
        actions.autoRefresh(tabId, enabled);
        const tabNodes = roots.get(tabId);
        if (!tabNodes) return;
        for (const node of tabNodes.values()) node.setAutomatic(enabled);
      },
      start(tabId, root, signal) {
        const previousPrimary = primaryRoots.get(tabId);
        if (signal.aborted || previousPrimary === root) return;
        if (previousPrimary === undefined) {
          signal.addEventListener(
            "abort",
            () => {
              closeTabNodes(tabId);
              actions.forget(tabId);
            },
            { once: true },
          );
        } else {
          closeTabNodes(tabId);
        }
        actions.start(tabId, root);
        const node = createNode(tabId, root, signal);
        const tabNodes = new Map<string, DirectoryNode>([[root, node]]);
        roots.set(tabId, tabNodes);
        primaryRoots.set(tabId, root);
        node.open();
      },
      syncExtraRoots(tabId, extraRoots, signal) {
        if (signal.aborted) return;
        const primary = primaryRoots.get(tabId);
        const tabNodes = roots.get(tabId);
        if (primary === undefined || tabNodes === undefined) return;
        const desired = new Set(extraRoots.filter((entry) => entry !== "" && entry !== primary));
        for (const [existingPath, node] of [...tabNodes.entries()]) {
          if (existingPath === primary || desired.has(existingPath)) continue;
          void node.close();
          tabNodes.delete(existingPath);
          actions.pruneRoot(tabId, existingPath, [primary, ...desired]);
        }
        for (const extraPath of desired) {
          if (tabNodes.has(extraPath)) continue;
          actions.ensureExpanded(tabId, extraPath);
          const node = createNode(tabId, extraPath, signal);
          tabNodes.set(extraPath, node);
          node.open();
        }
      },
      load: (tabId, path, signal) => {
        void load(tabId, path, signal);
      },
      toggle(tabId, parentPath, path, expanded, signal) {
        if (signal.aborted) return;
        const tabNodes = roots.get(tabId);
        if (tabNodes === undefined) return;
        // Top-level root header toggle in multi-root mode.
        if (parentPath === "" && tabNodes.has(path)) {
          actions.toggled(tabId, path);
          return;
        }
        let ownerRoot: DirectoryNode | undefined;
        let parent: DirectoryNode | undefined;
        for (const rootNode of tabNodes.values()) {
          const found = rootNode.find(parentPath);
          if (found !== undefined) {
            ownerRoot = rootNode;
            parent = found;
            break;
          }
        }
        if (parent === undefined && !expanded.includes(parentPath)) return;
        const collapsing = expanded.includes(path);
        const next = collapsing ? expanded.filter((value) => value !== path) : [...expanded, path];
        if (ownerRoot !== undefined) {
          ownerRoot.setExpanded(next);
        } else {
          for (const rootNode of tabNodes.values()) rootNode.setExpanded(next);
        }
        if (collapsing) void parent?.collapse(path);
        else parent?.expand(path, next);
        actions.toggled(tabId, path);
      },
      ...(searchPaths === undefined
        ? {}
        : {
            searchPaths: (query, signal) => searchPaths(sessionId, query, signal),
          }),
      ...(workspaceRootsFor === undefined
        ? {}
        : {
            useWorkspaceRoots: workspaceRootsFor(sessionId),
          }),
    };
  };
}
