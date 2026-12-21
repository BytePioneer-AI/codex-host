// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GROUPS_LIST_WORKSPACE_FILES_METHOD,
  GROUPS_OPEN_LOCAL_FILE_METHOD,
  GROUPS_READ_WORKSPACE_FILE_METHOD,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { createDesktopStores } from "../src/client/desktop-surfaces/stores.ts";
import type {
  DesktopHarnessCatalogListener,
  DesktopSurfacesAdapter,
} from "../src/client/desktop-surfaces/types.ts";
import {
  createWorkspaceDrawerController,
  joinWorkspacePath,
  parentWorkspacePath,
  relativeWorkspacePath,
  workspaceBaseName,
} from "../src/client/desktop-surfaces/workspace-drawer.ts";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";

const room: GroupRoom = {
  roomId: ROOM_ID,
  title: "Desktop Room",
  defaultCwd: "/workspace/default",
  unmentionedPolicy: "none",
  allowAgentMentions: true,
  maxAgentHops: 5,
  rosterVersion: 1,
  memoryVersion: 0,
  humanEpoch: 0,
  relayPaused: false,
  pinned: false,
  createdAt: "2026-06-01T10:00:00.000Z",
  updatedAt: "2026-06-01T10:00:00.000Z",
  lastSeq: 1,
  members: [],
};

const ROOT_ENTRIES = [
  { name: "docs", type: "directory" } as const,
  { name: "notes.md", type: "file", size: 6 } as const,
];
const DOCS_ENTRIES = [{ name: "plan.md", type: "file", size: 10 } as const];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function createAdapter() {
  const rpc = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === "codexhost/roles/list") return { roles: [] };
    if (method === GROUPS_LIST_WORKSPACE_FILES_METHOD) {
      return {
        roomId: params.roomId,
        path: params.path ?? "",
        entries: params.path === "docs" ? DOCS_ENTRIES : ROOT_ENTRIES,
      };
    }
    if (method === GROUPS_READ_WORKSPACE_FILE_METHOD) {
      return {
        roomId: params.roomId,
        absolutePath: String(params.path).startsWith("/")
          ? String(params.path)
          : `/workspace/default/${String(params.path)}`,
        kind: "text",
        size: 10,
        mimeType: "text/markdown",
        text: "# Plan",
      };
    }
    return { opened: true };
  }) as DesktopSurfacesAdapter["rpc"];
  const adapter: DesktopSurfacesAdapter = {
    locale: "en-US",
    colorScheme: "light",
    subscribeLocale: () => () => {},
    subscribeColorScheme: () => () => {},
    rpc,
    subscribeGroupsChanged: () => () => {},
    listThreads: vi.fn(async () => [
      {
        id: "thread-member-1",
        title: "Member",
        cwd: "/workspace/member-wt",
        updatedAt: 1,
        running: false,
      },
    ]),
    subscribeHarnessCatalog: (_listener: DesktopHarnessCatalogListener) => () => {},
    getWorkspaceRoots: () => [],
    openNativeThread: vi.fn(async () => {}),
    openRoleDraft: vi.fn(async () => {}),
  };
  return { adapter, rpc };
}

describe("workspace drawer path helpers", () => {
  it("joins, splits and names workspace-relative paths", () => {
    expect(joinWorkspacePath("", "docs")).toBe("docs");
    expect(joinWorkspacePath("docs", "plan.md")).toBe("docs/plan.md");
    expect(parentWorkspacePath("")).toBeUndefined();
    expect(parentWorkspacePath("docs")).toBe("");
    expect(parentWorkspacePath("docs/guides")).toBe("docs");
    expect(workspaceBaseName("/workspace/default/")).toBe("default");
    expect(workspaceBaseName("docs/plan.md")).toBe("plan.md");
  });

  it("maps a path below the workspace root to a relative path and rejects the rest", () => {
    expect(relativeWorkspacePath("/workspace/default", "/workspace/default")).toBe("");
    expect(relativeWorkspacePath("/workspace/default/", "/workspace/default/docs/plan.md")).toBe(
      "docs/plan.md",
    );
    expect(relativeWorkspacePath("C:\\work\\app", "C:\\work\\app\\src\\a.ts")).toBe("src/a.ts");
    expect(
      relativeWorkspacePath("/workspace/default", "/workspace/default-other/a.ts"),
    ).toBeUndefined();
    expect(relativeWorkspacePath("/workspace/default", "/workspace/other/a.ts")).toBeUndefined();
    expect(
      relativeWorkspacePath("/workspace/default", "/workspace/default/../other"),
    ).toBeUndefined();
  });
});

describe("workspace drawer controller", () => {
  it("previews a file from a message link after listing its folder", async () => {
    const list = vi.fn(async (params: { roomId: string }) => ({
      roomId: params.roomId,
      path: "",
      entries: ROOT_ENTRIES,
    }));
    const read = vi.fn(async (params: { roomId: string; path: string }) => ({
      roomId: params.roomId,
      absolutePath: `/workspace/default/${params.path}`,
      kind: "text" as const,
      text: "# Plan",
    }));
    const drawer = createWorkspaceDrawerController({ list, read });
    expect(drawer.expanded.getSnapshot()).toBe(false);

    await drawer.openPath(ROOM_ID, "notes.md");
    expect(drawer.expanded.getSnapshot()).toBe(true);
    expect(list).toHaveBeenCalledWith({ roomId: ROOM_ID });
    expect(read).toHaveBeenCalledWith({ roomId: ROOM_ID, path: "notes.md" });
    expect(drawer.store.getSnapshot()).toMatchObject({
      roomId: ROOM_ID,
      directory: "",
      listing: "ready",
      preview: { path: "notes.md", status: "ready" },
    });
  });

  it("navigates into directories instead of previewing them", async () => {
    const list = vi.fn(async (params: { roomId: string; path?: string }) => ({
      roomId: params.roomId,
      path: params.path ?? "",
      entries: params.path === "docs" ? DOCS_ENTRIES : ROOT_ENTRIES,
    }));
    const read = vi.fn();
    const drawer = createWorkspaceDrawerController({ list, read: read as never });

    await drawer.openPath(ROOM_ID, "docs");
    expect(drawer.store.getSnapshot()).toMatchObject({
      directory: "docs",
      listing: "ready",
      preview: null,
    });
    expect(read).not.toHaveBeenCalled();

    await drawer.openEntry(DOCS_ENTRIES[0]!);
    expect(read).toHaveBeenCalledWith({ roomId: ROOM_ID, path: "docs/plan.md" });
    await drawer.closePreview();
    expect(drawer.store.getSnapshot()).toMatchObject({ preview: null, directory: "docs" });

    await drawer.goUp();
    expect(drawer.store.getSnapshot().directory).toBe("");
  });

  it("leaves the preview for the file list or a directory link and drops the stale read", async () => {
    const list = vi.fn(async (params: { roomId: string; path?: string }) => ({
      roomId: params.roomId,
      path: params.path ?? "",
      entries: params.path === "docs" ? DOCS_ENTRIES : ROOT_ENTRIES,
    }));
    const pendingRead = deferred<{
      roomId: string;
      absolutePath: string;
      kind: "text";
      text: string;
    }>();
    const read = vi.fn(async (params: { roomId: string; path: string }) =>
      params.path === "notes.md"
        ? pendingRead.promise
        : {
            roomId: params.roomId,
            absolutePath: `/workspace/default/${params.path}`,
            kind: "text" as const,
            text: "# Plan",
          },
    );
    const drawer = createWorkspaceDrawerController({ list, read });

    const opening = drawer.openPath(ROOM_ID, "notes.md");
    // The folder lookup settles first; the file read then stays pending.
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    expect(drawer.store.getSnapshot().preview).toMatchObject({
      path: "notes.md",
      status: "loading",
    });

    // Opening the file list while that read is pending must not be undone by its late reply.
    await drawer.openFiles(ROOM_ID);
    pendingRead.resolve({
      roomId: ROOM_ID,
      absolutePath: "/workspace/default/notes.md",
      kind: "text",
      text: "late",
    });
    await opening;
    expect(drawer.store.getSnapshot()).toMatchObject({
      preview: null,
      directory: "",
      listing: "ready",
    });

    await drawer.openPath(ROOM_ID, "docs/plan.md");
    expect(drawer.store.getSnapshot().preview).toMatchObject({
      path: "docs/plan.md",
      status: "ready",
    });
    await drawer.openPath(ROOM_ID, "docs");
    expect(drawer.store.getSnapshot()).toMatchObject({
      preview: null,
      directory: "docs",
      listing: "ready",
    });
  });

  it("cancels an open whose folder lookup is still pending once the file list opens", async () => {
    const pendingList = deferred<{
      roomId: string;
      path: string;
      entries: typeof ROOT_ENTRIES;
    }>();
    let firstLookup = true;
    const list = vi.fn((params: { roomId: string; path?: string }) => {
      if (firstLookup) {
        firstLookup = false;
        return pendingList.promise;
      }
      return Promise.resolve({
        roomId: params.roomId,
        path: params.path ?? "",
        entries: ROOT_ENTRIES,
      });
    });
    const read = vi.fn(async (params: { roomId: string; path: string }) => ({
      roomId: params.roomId,
      absolutePath: `/workspace/default/${params.path}`,
      kind: "text" as const,
      text: "# Plan",
    }));
    const drawer = createWorkspaceDrawerController({ list, read });

    const opening = drawer.openPath(ROOM_ID, "notes.md");
    expect(list).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();

    await drawer.openFiles(ROOM_ID);
    pendingList.resolve({ roomId: ROOM_ID, path: "", entries: ROOT_ENTRIES });
    await opening;

    expect(read).not.toHaveBeenCalled();
    expect(drawer.store.getSnapshot()).toMatchObject({
      roomId: ROOM_ID,
      directory: "",
      listing: "ready",
      preview: null,
    });
    expect(drawer.store.getSnapshot().entries).toEqual(ROOT_ENTRIES);
  });

  it("cancels an open superseded by a newer target, including a late failed folder lookup", async () => {
    const pendingList = deferred<{
      roomId: string;
      path: string;
      entries: typeof ROOT_ENTRIES;
    }>();
    const list = vi.fn(() => pendingList.promise);
    const read = vi.fn(async (params: { roomId: string; path: string }) => ({
      roomId: params.roomId,
      absolutePath: params.path,
      kind: "text" as const,
      text: "export {};",
    }));
    const drawer = createWorkspaceDrawerController({ list, read });

    const opening = drawer.openPath(ROOM_ID, "notes.md");
    // An absolute target skips the folder lookup and must still retire the pending one.
    await drawer.openPath(ROOM_ID, "/workspace/member-wt/src/app.ts");
    expect(read).toHaveBeenCalledTimes(1);

    pendingList.reject(new Error("Path is outside the Group Chat workspace."));
    await opening;

    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenLastCalledWith({
      roomId: ROOM_ID,
      path: "/workspace/member-wt/src/app.ts",
    });
    expect(drawer.store.getSnapshot().preview).toMatchObject({
      path: "/workspace/member-wt/src/app.ts",
      status: "ready",
    });
  });

  it("cancels an open whose folder lookup is still pending once the active room changes", async () => {
    const pendingList = deferred<{
      roomId: string;
      path: string;
      entries: typeof ROOT_ENTRIES;
    }>();
    const list = vi.fn(() => pendingList.promise);
    const read = vi.fn();
    const drawer = createWorkspaceDrawerController({ list, read: read as never });

    const opening = drawer.openPath(ROOM_ID, "notes.md");
    drawer.setRoom("22222222-2222-4222-8222-222222222222");
    pendingList.resolve({ roomId: ROOM_ID, path: "", entries: ROOT_ENTRIES });
    await opening;

    expect(read).not.toHaveBeenCalled();
    expect(drawer.expanded.getSnapshot()).toBe(false);
    expect(drawer.store.getSnapshot()).toMatchObject({ roomId: null, preview: null });
  });

  it("previews a file whose folder cannot be listed and surfaces read failures", async () => {
    const list = vi.fn(async (params: { roomId: string; path?: string }) => {
      if (params.path === "link") throw new Error("Path is outside the Group Chat workspace.");
      return { roomId: params.roomId, path: params.path ?? "", entries: ROOT_ENTRIES };
    });
    const read = vi.fn(async (params: { roomId: string; path: string }) => {
      if (params.path.endsWith("missing.txt")) throw new Error("Target local file does not exist.");
      return {
        roomId: params.roomId,
        absolutePath: `/workspace/default/${params.path}`,
        kind: "text" as const,
        text: "# Plan",
      };
    });
    const drawer = createWorkspaceDrawerController({ list, read });
    await drawer.openFiles(ROOM_ID);
    expect(drawer.store.getSnapshot().listing).toBe("ready");

    await drawer.openPath(ROOM_ID, "link/notes.txt");
    expect(list).toHaveBeenLastCalledWith({ roomId: ROOM_ID, path: "link" });
    expect(read).toHaveBeenCalledWith({ roomId: ROOM_ID, path: "link/notes.txt" });
    expect(drawer.store.getSnapshot().preview).toMatchObject({
      path: "link/notes.txt",
      status: "ready",
    });
    // The last listable folder stays behind the preview so "Back to files" returns to it.
    expect(drawer.store.getSnapshot()).toMatchObject({ directory: "", listing: "ready" });

    await drawer.openPath(ROOM_ID, "link/missing.txt");
    expect(drawer.store.getSnapshot().preview).toMatchObject({
      path: "link/missing.txt",
      status: "error",
      message: "Target local file does not exist.",
    });
  });

  it("previews an absolute path outside the workspace without listing", async () => {
    const list = vi.fn(async (params: { roomId: string }) => ({
      roomId: params.roomId,
      path: "",
      entries: ROOT_ENTRIES,
    }));
    const read = vi.fn(async (params: { roomId: string; path: string }) => ({
      roomId: params.roomId,
      absolutePath: params.path,
      kind: "text" as const,
      text: "export {};",
    }));
    const drawer = createWorkspaceDrawerController({ list, read });

    await drawer.openPath(ROOM_ID, "/workspace/member-wt/src/app.ts");
    expect(list).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith({ roomId: ROOM_ID, path: "/workspace/member-wt/src/app.ts" });
    expect(drawer.store.getSnapshot()).toMatchObject({
      directory: "",
      listing: "ready",
      preview: { path: "/workspace/member-wt/src/app.ts", status: "ready" },
    });
    expect(workspaceBaseName("/workspace/member-wt/src/app.ts")).toBe("app.ts");
  });

  it("closes on toggle and resets when the active room changes", async () => {
    const list = vi.fn(async (params: { roomId: string }) => ({
      roomId: params.roomId,
      path: "",
      entries: ROOT_ENTRIES,
    }));
    const read = vi.fn();
    const drawer = createWorkspaceDrawerController({ list, read: read as never });

    await drawer.openFiles(ROOM_ID);
    expect(drawer.expanded.getSnapshot()).toBe(true);
    await drawer.toggle(ROOM_ID);
    expect(drawer.expanded.getSnapshot()).toBe(false);
    expect(drawer.store.getSnapshot().roomId).toBeNull();

    await drawer.toggle(ROOM_ID);
    expect(drawer.expanded.getSnapshot()).toBe(true);
    drawer.setRoom("22222222-2222-4222-8222-222222222222");
    expect(drawer.expanded.getSnapshot()).toBe(false);
    expect(drawer.store.getSnapshot()).toMatchObject({ roomId: null, preview: null });
  });
});

describe("Desktop openFile routing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("previews workspace files in the drawer and keeps system open for the rest", async () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});
    const { adapter, rpc } = createAdapter();
    const stores = createDesktopStores(adapter, { enablePolling: false });
    try {
      stores.groupStore.store.update((draft) => {
        draft.rooms = [room];
        draft.activeRoomId = room.roomId;
        draft.listStatus = "ready";
      });

      // A link below room.defaultCwd opens the drawer instead of the system application.
      await stores.openFile("docs/plan.md");
      expect(stores.workspaceDrawer.expanded.getSnapshot()).toBe(true);
      expect(stores.workspaceDrawer.store.getSnapshot()).toMatchObject({
        preview: { path: "docs/plan.md", status: "ready" },
      });
      expect(rpc).toHaveBeenCalledWith(GROUPS_LIST_WORKSPACE_FILES_METHOD, {
        roomId: ROOM_ID,
        path: "docs",
      });
      expect(rpc).toHaveBeenCalledWith(GROUPS_READ_WORKSPACE_FILE_METHOD, {
        roomId: ROOM_ID,
        path: "docs/plan.md",
      });
      expect(rpc).not.toHaveBeenCalledWith(GROUPS_OPEN_LOCAL_FILE_METHOD, expect.anything());

      // Reveal and explicit external open keep the system opener.
      await stores.openFile("docs/plan.md", { reveal: true });
      expect(rpc).toHaveBeenLastCalledWith(GROUPS_OPEN_LOCAL_FILE_METHOD, {
        roomId: ROOM_ID,
        path: "/workspace/default/docs/plan.md",
        mode: "reveal",
      });
      await stores.openFile("docs/plan.md", { external: true });
      expect(rpc).toHaveBeenLastCalledWith(GROUPS_OPEN_LOCAL_FILE_METHOD, {
        roomId: ROOM_ID,
        path: "/workspace/default/docs/plan.md",
        mode: "open",
      });

      // A local member's own cwd previews too: resolved from the member Thread and as a link.
      await stores.openFile("src/app.ts", { threadId: "thread-member-1", line: 42 });
      expect(rpc).toHaveBeenLastCalledWith(GROUPS_READ_WORKSPACE_FILE_METHOD, {
        roomId: ROOM_ID,
        path: "/workspace/member-wt/src/app.ts",
      });
      await stores.openFile("/workspace/member-wt/notes.md");
      expect(rpc).toHaveBeenLastCalledWith(GROUPS_READ_WORKSPACE_FILE_METHOD, {
        roomId: ROOM_ID,
        path: "/workspace/member-wt/notes.md",
      });
      expect(stores.workspaceDrawer.store.getSnapshot().preview).toMatchObject({
        path: "/workspace/member-wt/notes.md",
        status: "ready",
      });
    } finally {
      stores.dispose();
    }
  });
});
