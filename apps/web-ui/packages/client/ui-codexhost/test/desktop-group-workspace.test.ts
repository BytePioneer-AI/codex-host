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
        absolutePath: `/workspace/default/${String(params.path)}`,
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

      // Reveal, explicit external open and paths outside the workspace keep the system opener.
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
      await stores.openFile("src/app.ts", { threadId: "thread-member-1", line: 42 });
      expect(rpc).toHaveBeenLastCalledWith(GROUPS_OPEN_LOCAL_FILE_METHOD, {
        roomId: ROOM_ID,
        path: "/workspace/member-wt/src/app.ts",
        mode: "open",
        line: 42,
      });
    } finally {
      stores.dispose();
    }
  });
});
