import { describe, expect, it } from "vitest";
import type { DirectoryListing } from "@deepseek-ai/dsh-api-remotes/client";
import type { WorkspaceId, WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { RemotePeerListDirsResult } from "@codexhost/shared-contracts";
import type { RemotePeerSummaryWithSsh } from "../src/client/ssh-peer-contracts.ts";
import {
  createLocalMultiRootWorkspace,
  createLocalWorkspaceWithTitle,
  extractErrorMessage,
  folderBasename,
  hasLocalWorkspaceNameConflict,
  LOCAL_HOST_TARGET,
  normalizeLocalDirectoryListing,
  normalizeRemoteDirectoryListing,
  resolveInitialHostTarget,
  sameRootPaths,
  splitDirectoryPathSegments,
} from "../src/client/create-workspace-model.ts";

function makePeer(
  overrides: Partial<RemotePeerSummaryWithSsh> & Pick<RemotePeerSummaryWithSsh, "peerId" | "name">,
): RemotePeerSummaryWithSsh {
  return {
    peerId: overrides.peerId,
    hostId: overrides.hostId ?? `remote-peer:${overrides.peerId}`,
    name: overrides.name,
    origin: overrides.origin ?? `https://${overrides.peerId}.example.test`,
    transportKind: overrides.transportKind ?? "relay",
    enabled: overrides.enabled ?? true,
    state: overrides.state ?? "connected",
    ...(overrides.homeDir !== undefined ? { homeDir: overrides.homeDir } : {}),
    ...(overrides.color !== undefined ? { color: overrides.color } : {}),
  } as RemotePeerSummaryWithSsh;
}

function makeWorkspace(
  overrides: Partial<WorkspaceView> & { id: string; title: string; path: string },
): WorkspaceView {
  return {
    workspaceId: overrides.id as WorkspaceId,
    title: overrides.title,
    path: overrides.path,
    sessionIds: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...(overrides.remote !== undefined ? { remote: overrides.remote } : {}),
  };
}

describe("resolveInitialHostTarget", () => {
  const usVps = makePeer({ peerId: "us-vps", name: "美 VPS", state: "connected" });
  const offlineHome = makePeer({ peerId: "home", name: "home", state: "disconnected" });
  const disabledPeer = makePeer({
    peerId: "disabled-box",
    name: "Old Box",
    enabled: false,
    state: "disconnected",
  });
  const peers = [offlineHome, usVps, disabledPeer];

  it("defaults to local when no host or preferRemote is given", () => {
    expect(resolveInitialHostTarget({}, peers)).toBe(LOCAL_HOST_TARGET);
    expect(resolveInitialHostTarget({ hostId: "local" }, peers)).toBe(LOCAL_HOST_TARGET);
  });

  it("preserves an explicit connected or offline remote peer so offline hosts show status instead of a false empty error", () => {
    expect(resolveInitialHostTarget({ hostId: "remote-peer:us-vps" }, peers)).toBe(
      "remote-peer:us-vps",
    );
    expect(resolveInitialHostTarget({ hostId: "remote-peer:home" }, peers)).toBe(
      "remote-peer:home",
    );
    expect(resolveInitialHostTarget({ hostId: "remote-peer:disabled-box" }, peers)).toBe(
      "remote-peer:disabled-box",
    );
  });

  it("falls back to local for unknown peers and non-peer remote hosts (e.g. remote-control / SSH-managed)", () => {
    expect(resolveInitialHostTarget({ hostId: "remote-peer:missing" }, peers)).toBe(
      LOCAL_HOST_TARGET,
    );
    expect(resolveInitialHostTarget({ hostId: "remote-control:lab-1" }, peers)).toBe(
      LOCAL_HOST_TARGET,
    );
  });

  it("picks the first connected enabled peer when preferRemote is set without an explicit host", () => {
    expect(resolveInitialHostTarget({ preferRemote: true }, peers)).toBe("remote-peer:us-vps");
    expect(resolveInitialHostTarget({ preferRemote: true }, [offlineHome])).toBe(
      "remote-peer:home",
    );
    expect(resolveInitialHostTarget({ preferRemote: true }, [disabledPeer])).toBe(
      LOCAL_HOST_TARGET,
    );
    expect(resolveInitialHostTarget({ preferRemote: true }, [])).toBe(LOCAL_HOST_TARGET);
  });
});

describe("folderBasename", () => {
  it("extracts folder names across POSIX, Windows, trailing slashes, and roots", () => {
    expect(folderBasename("/Users/alice/work/codexhost")).toBe("codexhost");
    expect(folderBasename("/Users/alice/work/codexhost///")).toBe("codexhost");
    expect(folderBasename("/")).toBe("/");
    expect(folderBasename("C:\\Users\\alice\\demo\\")).toBe("demo");
    expect(folderBasename("C:\\")).toBe("C:\\");
    expect(folderBasename("   ")).toBe("");
  });
});

describe("splitDirectoryPathSegments", () => {
  it("splits POSIX root and nested paths without collapsing home directories", () => {
    expect(splitDirectoryPathSegments("/")).toEqual({
      separator: "/",
      segments: [{ name: "/", path: "/" }],
    });
    expect(splitDirectoryPathSegments("/root/srv/")).toEqual({
      separator: "/",
      segments: [
        { name: "/", path: "/" },
        { name: "root", path: "/root" },
        { name: "srv", path: "/root/srv" },
      ],
    });
    expect(splitDirectoryPathSegments("/Users/demo/projects/app")).toEqual({
      separator: "/",
      segments: [
        { name: "/", path: "/" },
        { name: "Users", path: "/Users" },
        { name: "demo", path: "/Users/demo" },
        { name: "projects", path: "/Users/demo/projects" },
        { name: "app", path: "/Users/demo/projects/app" },
      ],
    });
  });

  it("splits Windows drive roots, nested drive paths, and UNC paths cleanly", () => {
    expect(splitDirectoryPathSegments("C:\\")).toEqual({
      separator: "\\",
      segments: [{ name: "C:", path: "C:\\" }],
    });
    expect(splitDirectoryPathSegments("C:\\Users\\demo\\projects\\")).toEqual({
      separator: "\\",
      segments: [
        { name: "C:", path: "C:\\" },
        { name: "Users", path: "C:\\Users" },
        { name: "demo", path: "C:\\Users\\demo" },
        { name: "projects", path: "C:\\Users\\demo\\projects" },
      ],
    });
    expect(splitDirectoryPathSegments("\\\\fileserver\\share\\team\\repo")).toEqual({
      separator: "\\",
      segments: [
        { name: "\\\\fileserver\\share", path: "\\\\fileserver\\share" },
        { name: "team", path: "\\\\fileserver\\share\\team" },
        { name: "repo", path: "\\\\fileserver\\share\\team\\repo" },
      ],
    });
  });

  it("handles blank paths safely", () => {
    expect(splitDirectoryPathSegments("   ")).toEqual({
      separator: "/",
      segments: [],
    });
  });
});

describe("directory listing normalization", () => {
  it("normalizes local DirectoryListing using crumbs for parentPath and preserves hidden flags", () => {
    const local: DirectoryListing = {
      path: "/Users/alice/work",
      home: "/Users/alice",
      crumbs: [
        { name: "/", path: "/", hidden: false },
        { name: "Users", path: "/Users", hidden: false },
        { name: "alice", path: "/Users/alice", hidden: false },
        { name: "work", path: "/Users/alice/work", hidden: false },
      ],
      entries: [
        { name: ".git", path: "/Users/alice/work/.git", hidden: true },
        { name: "app", path: "/Users/alice/work/app", hidden: false },
      ],
      truncated: false,
    };

    expect(normalizeLocalDirectoryListing(local)).toEqual({
      path: "/Users/alice/work",
      parentPath: "/Users/alice",
      homeDir: "/Users/alice",
      entries: [
        { name: ".git", path: "/Users/alice/work/.git", hidden: true },
        { name: "app", path: "/Users/alice/work/app", hidden: false },
      ],
      truncated: false,
    });
  });

  it("normalizes remote RemotePeerListDirsResult", () => {
    const remote: RemotePeerListDirsResult = {
      path: "/srv/apps",
      parentPath: "/srv",
      homeDir: "/root",
      entries: [{ name: "api", path: "/srv/apps/api" }],
    };

    expect(normalizeRemoteDirectoryListing(remote)).toEqual({
      path: "/srv/apps",
      parentPath: "/srv",
      homeDir: "/root",
      entries: [{ name: "api", path: "/srv/apps/api" }],
    });
  });
});

describe("local custom title creation and conflict detection", () => {
  it("detects duplicate local workspace titles while ignoring remote workspaces and the same path", () => {
    const workspaces = [
      makeWorkspace({ id: "ws-1", title: "Core", path: "/work/core" }),
      makeWorkspace({
        id: "ws-2",
        title: "RemoteApp",
        path: "/srv/app",
        remote: { hostId: "remote-peer:us-vps", displayName: "美 VPS", state: "connected" },
      }),
    ];

    expect(hasLocalWorkspaceNameConflict(workspaces, "Core", "/work/other")).toBe(true);
    expect(hasLocalWorkspaceNameConflict(workspaces, "Core", "/work/core")).toBe(false);
    expect(hasLocalWorkspaceNameConflict(workspaces, "RemoteApp", "/work/other")).toBe(false);
    expect(hasLocalWorkspaceNameConflict(workspaces, "   ", "/work/other")).toBe(false);
  });

  it("merges a new multi-root workspace through the same client model before navigation", async () => {
    const workspace = makeWorkspace({ id: "many", title: "Pair", path: "/work/a" });
    const outcome = await createLocalMultiRootWorkspace(
      {
        create: async (input) => {
          expect(input).toEqual({
            path: "/work/a",
            rootPaths: ["/work/a", "/work/b"],
            title: "Pair",
          });
          return workspace;
        },
        rename: async () => {
          throw Error("unexpected rename");
        },
      },
      ["/work/a", "/work/b"],
      "Pair",
    );
    expect(outcome.workspace).toBe(workspace);
  });

  it("calls workspace/create with only { path } and skips rename when custom title is blank or unchanged", async () => {
    const calls: string[] = [];
    const created = makeWorkspace({ id: "ws-new", title: "demo", path: "/work/demo" });
    const outcome = await createLocalWorkspaceWithTitle(
      {
        create: async (input) => {
          expect(Object.keys(input)).toEqual(["path"]);
          calls.push(`create:${input.path}`);
          return created;
        },
        rename: async (workspaceId, title) => {
          calls.push(`rename:${workspaceId}:${title}`);
          return { ...created, title };
        },
      },
      "/work/demo",
      "   ",
    );

    expect(calls).toEqual(["create:/work/demo"]);
    expect(outcome.workspace.title).toBe("demo");
    expect(outcome.renameError).toBeUndefined();
  });

  it("applies custom local title via workspace/rename after workspace/create succeeds", async () => {
    const calls: string[] = [];
    const created = makeWorkspace({ id: "ws-new", title: "demo", path: "/work/demo" });
    const outcome = await createLocalWorkspaceWithTitle(
      {
        create: async (input) => {
          calls.push(`create:${input.path}`);
          return created;
        },
        rename: async (workspaceId, title) => {
          calls.push(`rename:${workspaceId}:${title}`);
          return { ...created, title };
        },
      },
      "/work/demo",
      " My Demo ",
    );

    expect(calls).toEqual(["create:/work/demo", "rename:ws-new:My Demo"]);
    expect(outcome.workspace.title).toBe("My Demo");
    expect(outcome.renameError).toBeUndefined();
  });

  it("surfaces rename errors without losing the created workspace", async () => {
    const created = makeWorkspace({ id: "ws-new", title: "demo", path: "/work/demo" });
    const outcome = await createLocalWorkspaceWithTitle(
      {
        create: async () => created,
        rename: async () => {
          throw { rpcError: { message: "Name already exists" } };
        },
      },
      "/work/demo",
      "Duplicate",
    );

    expect(outcome.workspace.workspaceId).toBe("ws-new");
    expect(outcome.renameError).toBe("Name already exists");
    expect(extractErrorMessage({ rpcError: { message: "Oops" } })).toBe("Oops");
  });

  it("moves a created local workspace into the requested custom section", async () => {
    const calls: string[] = [];
    const created = makeWorkspace({ id: "ws-sec", title: "demo", path: "/work/demo" });
    const outcome = await createLocalWorkspaceWithTitle(
      {
        create: async (input) => {
          calls.push(`create:${input.path}`);
          return created;
        },
        rename: async (workspaceId, title) => {
          calls.push(`rename:${workspaceId}:${title}`);
          return { ...created, title };
        },
        moveWorkspaceToSection: async (workspaceId, sectionId) => {
          calls.push(`move:${workspaceId}:${sectionId}`);
        },
      },
      "/work/demo",
      "Custom Demo",
      "sec-research",
    );

    expect(calls).toEqual([
      "create:/work/demo",
      "rename:ws-sec:Custom Demo",
      "move:ws-sec:sec-research",
    ]);
    expect(outcome.workspace.title).toBe("Custom Demo");
    expect(outcome.renameError).toBeUndefined();
    expect(outcome.sectionMoveError).toBeUndefined();
  });

  it("surfaces section move errors without losing the created workspace", async () => {
    const created = makeWorkspace({ id: "ws-sec", title: "demo", path: "/work/demo" });
    const outcome = await createLocalWorkspaceWithTitle(
      {
        create: async () => created,
        rename: async () => created,
        moveWorkspaceToSection: async () => {
          throw new Error("Section removed");
        },
      },
      "/work/demo",
      "",
      "sec-removed",
    );

    expect(outcome.workspace.workspaceId).toBe("ws-sec");
    expect(outcome.renameError).toBeUndefined();
    expect(outcome.sectionMoveError).toBe("Section removed");
  });

  it("compares ordered roots with POSIX case-sensitivity and excludes self in edit name conflict checks", () => {
    expect(sameRootPaths(["/work/API", "/work/web"], ["/work/API", "/work/web"])).toBe(true);
    expect(sameRootPaths(["/work/API"], ["/work/api"])).toBe(false);
    expect(sameRootPaths(["C:\\Work\\API"], ["c:/work/api"])).toBe(true);

    const list = [
      makeWorkspace({ id: "ws-1", title: "Alpha", path: "/work/a" }),
      makeWorkspace({ id: "ws-2", title: "Beta", path: "/work/b" }),
    ];
    expect(hasLocalWorkspaceNameConflict(list, "Alpha", undefined, "ws-1")).toBe(false);
    expect(hasLocalWorkspaceNameConflict(list, "Beta", undefined, "ws-1")).toBe(true);
  });
});
