/** State and RPC orchestration for the Desktop Group Chat workspace file drawer. */
import { createSnapshotStore, type SnapshotStore } from "@deepseek-ai/dsh-client-store";
import type {
  GroupWorkspaceFileEntry,
  GroupsListWorkspaceFilesParams,
  GroupsListWorkspaceFilesResult,
  GroupsReadWorkspaceFileParams,
  GroupsReadWorkspaceFileResult,
} from "@codexhost/shared-contracts";

export interface WorkspaceDrawerRpc {
  list(params: GroupsListWorkspaceFilesParams): Promise<GroupsListWorkspaceFilesResult>;
  read(params: GroupsReadWorkspaceFileParams): Promise<GroupsReadWorkspaceFileResult>;
}

export type WorkspaceDrawerPreview =
  | { readonly path: string; readonly status: "loading" }
  | {
      readonly path: string;
      readonly status: "ready";
      readonly result: GroupsReadWorkspaceFileResult;
    }
  | { readonly path: string; readonly status: "error"; readonly message: string };

export interface WorkspaceDrawerState {
  /** Room whose workspace is shown; null while the drawer is closed. */
  readonly roomId: string | null;
  /** Workspace-relative directory listed now; "" is the workspace root. */
  readonly directory: string;
  readonly entries: readonly GroupWorkspaceFileEntry[];
  readonly listing: "loading" | "ready" | "error";
  readonly listError: string | null;
  readonly preview: WorkspaceDrawerPreview | null;
}

export interface WorkspaceDrawerController {
  readonly store: SnapshotStore<WorkspaceDrawerState>;
  /** Feeds `GroupChatPage.workspaceSidebarExpanded`. */
  readonly expanded: SnapshotStore<boolean>;
  /** Switching rooms closes the drawer and drops anything still in flight. */
  setRoom(roomId: string | null): void;
  toggle(roomId: string): Promise<void>;
  openFiles(roomId: string): Promise<void>;
  /**
   * Show a file or directory. A workspace-relative target lists its folder first; an absolute
   * target (for example below a local member's own `cwd`) goes straight to preview.
   */
  openPath(roomId: string, target: string): Promise<void>;
  close(): void;
  enterDirectory(relativePath: string): Promise<void>;
  openEntry(entry: GroupWorkspaceFileEntry): Promise<void>;
  goUp(): Promise<void>;
  refresh(): Promise<void>;
  closePreview(): void;
}

const CLOSED: WorkspaceDrawerState = {
  roomId: null,
  directory: "",
  entries: [],
  listing: "ready",
  listError: null,
  preview: null,
};

/** Join a workspace-relative directory and an entry name with `/` on every platform. */
export function joinWorkspacePath(directory: string, name: string): string {
  return directory === "" ? name : `${directory}/${name}`;
}

/** Parent of a workspace-relative directory; "" for top-level entries, undefined at the root. */
export function parentWorkspacePath(relativePath: string): string | undefined {
  if (relativePath === "") return undefined;
  const index = relativePath.lastIndexOf("/");
  return index < 0 ? "" : relativePath.slice(0, index);
}

export function workspacePathSegments(relativePath: string): readonly string[] {
  return relativePath === "" ? [] : relativePath.split("/");
}

export function workspaceBaseName(targetPath: string): string {
  const trimmed = targetPath.replace(/[\\/]+$/u, "");
  return trimmed.split(/[\\/]/u).pop() || targetPath;
}

/**
 * Path of `target` below `root` using `/` separators ("" when equal), or undefined when `target`
 * is not inside `root`. Lexical only: the Host re-validates the real path before reading.
 */
export function relativeWorkspacePath(root: string, target: string): string | undefined {
  const base = root.replace(/\\/gu, "/").replace(/\/+$/u, "");
  const absolute = target.replace(/\\/gu, "/").replace(/\/+$/u, "");
  if (absolute === base) return "";
  const prefix = base === "" ? "/" : `${base}/`;
  if (!absolute.startsWith(prefix)) return undefined;
  const relative = absolute.slice(prefix.length);
  return relative.split("/").includes("..") ? undefined : relative;
}

/** The Host `read` call takes workspace-relative or absolute paths; absolute ones skip listing. */
export function isAbsolutePreviewPath(targetPath: string): boolean {
  return targetPath.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(targetPath);
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

export function createWorkspaceDrawerController(
  rpc: WorkspaceDrawerRpc,
): WorkspaceDrawerController {
  const store = createSnapshotStore<WorkspaceDrawerState>({ ...CLOSED });
  const expanded = createSnapshotStore(false);
  let listSeq = 0;
  let previewSeq = 0;

  const patch = (next: Partial<WorkspaceDrawerState>) =>
    store.set({ ...store.getSnapshot(), ...next });

  const close = (): void => {
    listSeq += 1;
    previewSeq += 1;
    store.set({ ...CLOSED });
    expanded.set(false);
  };

  const fetchList = (roomId: string, directory: string) =>
    rpc.list(directory === "" ? { roomId } : { roomId, path: directory });

  /** Apply a successful listing unless a newer list request superseded it. */
  const showListing = (request: number, result: GroupsListWorkspaceFilesResult): boolean => {
    if (request !== listSeq) return false;
    patch({
      directory: result.path,
      entries: result.entries,
      listing: "ready",
      listError: null,
    });
    return true;
  };

  const list = async (
    roomId: string,
    directory: string,
  ): Promise<readonly GroupWorkspaceFileEntry[] | undefined> => {
    const request = ++listSeq;
    patch({ roomId, directory, entries: [], listing: "loading", listError: null });
    try {
      const result = await fetchList(roomId, directory);
      return showListing(request, result) ? result.entries : undefined;
    } catch (error) {
      if (request !== listSeq) return undefined;
      patch({ listing: "error", listError: errorMessage(error) });
      return undefined;
    }
  };

  const preview = async (roomId: string, relativePath: string): Promise<void> => {
    const request = ++previewSeq;
    patch({ roomId, preview: { path: relativePath, status: "loading" } });
    try {
      const result = await rpc.read({ roomId, path: relativePath });
      if (request !== previewSeq) return;
      patch({ preview: { path: relativePath, status: "ready", result } });
    } catch (error) {
      if (request !== previewSeq) return;
      patch({ preview: { path: relativePath, status: "error", message: errorMessage(error) } });
    }
  };

  const open = (roomId: string): void => {
    if (store.getSnapshot().roomId !== roomId) {
      listSeq += 1;
      previewSeq += 1;
      store.set({ ...CLOSED, roomId });
    }
    expanded.set(true);
  };

  const currentRoomId = (): string | null => store.getSnapshot().roomId;

  const enterDirectory = async (relativePath: string): Promise<void> => {
    const roomId = currentRoomId();
    if (roomId === null) return;
    previewSeq += 1;
    patch({ preview: null });
    await list(roomId, relativePath);
  };

  return {
    store,
    expanded,
    setRoom(roomId) {
      if (roomId !== currentRoomId()) close();
    },
    close,
    async toggle(roomId) {
      if (expanded.getSnapshot() && currentRoomId() === roomId) {
        close();
        return;
      }
      open(roomId);
      await enterDirectory(store.getSnapshot().directory);
    },
    async openFiles(roomId) {
      open(roomId);
      await enterDirectory("");
    },
    async openPath(roomId, target) {
      open(roomId);
      if (target === "") {
        await enterDirectory("");
        return;
      }
      if (!isAbsolutePreviewPath(target)) {
        const name = workspaceBaseName(target);
        const request = ++listSeq;
        const ticket = previewSeq;
        // Closing, switching rooms, a newer listing or a newer preview cancels the whole open.
        const cancelled = () =>
          request !== listSeq || ticket !== previewSeq || currentRoomId() !== roomId;
        let entries: readonly GroupWorkspaceFileEntry[] | undefined;
        try {
          const result = await fetchList(roomId, parentWorkspacePath(target) ?? "");
          if (cancelled()) return;
          showListing(request, result);
          entries = result.entries;
        } catch {
          if (cancelled()) return;
          // A folder that cannot be listed must not block a file the Host allows this room to read.
        }
        if (entries?.some((entry) => entry.name === name && entry.type === "directory")) {
          await enterDirectory(target);
          return;
        }
      }
      await preview(roomId, target);
    },
    enterDirectory,
    async openEntry(entry) {
      const { roomId, directory } = store.getSnapshot();
      if (roomId === null) return;
      const target = joinWorkspacePath(directory, entry.name);
      if (entry.type === "directory") await enterDirectory(target);
      else await preview(roomId, target);
    },
    async goUp() {
      const parent = parentWorkspacePath(store.getSnapshot().directory);
      if (parent !== undefined) await enterDirectory(parent);
    },
    async refresh() {
      const { roomId, directory, preview: current } = store.getSnapshot();
      if (roomId === null) return;
      if (current !== null) await preview(roomId, current.path);
      else await list(roomId, directory);
    },
    closePreview() {
      previewSeq += 1;
      patch({ preview: null });
    },
  };
}
