import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DirectoryListing } from "@deepseek-ai/dsh-api-remotes/client";
import type { WorkspaceId, WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { RemotePeerListDirsResult } from "@codexhost/shared-contracts";
import type { RemotePeerSummaryWithSsh } from "../src/client/ssh-peer-contracts.ts";
import {
  createLocalWorkspaceWithTitle,
  extractErrorMessage,
  folderBasename,
  hasLocalWorkspaceNameConflict,
  LOCAL_HOST_TARGET,
  normalizeLocalDirectoryListing,
  normalizeRemoteDirectoryListing,
  resolveInitialHostTarget,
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
    assert.equal(resolveInitialHostTarget({}, peers), LOCAL_HOST_TARGET);
    assert.equal(resolveInitialHostTarget({ hostId: "local" }, peers), LOCAL_HOST_TARGET);
  });

  it("preserves an explicit connected or offline remote peer so offline hosts show status instead of a false empty error", () => {
    assert.equal(
      resolveInitialHostTarget({ hostId: "remote-peer:us-vps" }, peers),
      "remote-peer:us-vps",
    );
    assert.equal(
      resolveInitialHostTarget({ hostId: "remote-peer:home" }, peers),
      "remote-peer:home",
    );
    assert.equal(
      resolveInitialHostTarget({ hostId: "remote-peer:disabled-box" }, peers),
      "remote-peer:disabled-box",
    );
  });

  it("falls back to local for unknown peers and non-peer remote hosts (e.g. remote-control / SSH-managed)", () => {
    assert.equal(
      resolveInitialHostTarget({ hostId: "remote-peer:missing" }, peers),
      LOCAL_HOST_TARGET,
    );
    assert.equal(
      resolveInitialHostTarget({ hostId: "remote-control:lab-1" }, peers),
      LOCAL_HOST_TARGET,
    );
  });

  it("picks the first connected enabled peer when preferRemote is set without an explicit host", () => {
    assert.equal(resolveInitialHostTarget({ preferRemote: true }, peers), "remote-peer:us-vps");
    assert.equal(
      resolveInitialHostTarget({ preferRemote: true }, [offlineHome]),
      "remote-peer:home",
    );
    assert.equal(
      resolveInitialHostTarget({ preferRemote: true }, [disabledPeer]),
      LOCAL_HOST_TARGET,
    );
    assert.equal(resolveInitialHostTarget({ preferRemote: true }, []), LOCAL_HOST_TARGET);
  });
});

describe("folderBasename", () => {
  it("extracts folder names across POSIX, Windows, trailing slashes, and roots", () => {
    assert.equal(folderBasename("/Users/alice/work/codexhost"), "codexhost");
    assert.equal(folderBasename("/Users/alice/work/codexhost///"), "codexhost");
    assert.equal(folderBasename("/"), "/");
    assert.equal(folderBasename("C:\\Users\\alice\\demo\\"), "demo");
    assert.equal(folderBasename("C:\\"), "C:\\");
    assert.equal(folderBasename("   "), "");
  });
});

describe("splitDirectoryPathSegments", () => {
  it("splits POSIX root and nested paths without collapsing home directories", () => {
    assert.deepEqual(splitDirectoryPathSegments("/"), {
      separator: "/",
      segments: [{ name: "/", path: "/" }],
    });
    assert.deepEqual(splitDirectoryPathSegments("/root/srv/"), {
      separator: "/",
      segments: [
        { name: "/", path: "/" },
        { name: "root", path: "/root" },
        { name: "srv", path: "/root/srv" },
      ],
    });
    assert.deepEqual(splitDirectoryPathSegments("/Users/demo/projects/app"), {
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
    assert.deepEqual(splitDirectoryPathSegments("C:\\"), {
      separator: "\\",
      segments: [{ name: "C:", path: "C:\\" }],
    });
    assert.deepEqual(splitDirectoryPathSegments("C:\\Users\\demo\\projects\\"), {
      separator: "\\",
      segments: [
        { name: "C:", path: "C:\\" },
        { name: "Users", path: "C:\\Users" },
        { name: "demo", path: "C:\\Users\\demo" },
        { name: "projects", path: "C:\\Users\\demo\\projects" },
      ],
    });
    assert.deepEqual(splitDirectoryPathSegments("\\\\fileserver\\share\\team\\repo"), {
      separator: "\\",
      segments: [
        { name: "\\\\fileserver\\share", path: "\\\\fileserver\\share" },
        { name: "team", path: "\\\\fileserver\\share\\team" },
        { name: "repo", path: "\\\\fileserver\\share\\team\\repo" },
      ],
    });
  });

  it("handles blank paths safely", () => {
    assert.deepEqual(splitDirectoryPathSegments("   "), {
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

    assert.deepEqual(normalizeLocalDirectoryListing(local), {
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

    assert.deepEqual(normalizeRemoteDirectoryListing(remote), {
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

    assert.equal(hasLocalWorkspaceNameConflict(workspaces, "Core", "/work/other"), true);
    assert.equal(hasLocalWorkspaceNameConflict(workspaces, "Core", "/work/core"), false);
    assert.equal(hasLocalWorkspaceNameConflict(workspaces, "RemoteApp", "/work/other"), false);
    assert.equal(hasLocalWorkspaceNameConflict(workspaces, "   ", "/work/other"), false);
  });

  it("calls workspace/create with only { path } and skips rename when custom title is blank or unchanged", async () => {
    const calls: string[] = [];
    const created = makeWorkspace({ id: "ws-new", title: "demo", path: "/work/demo" });
    const outcome = await createLocalWorkspaceWithTitle(
      {
        create: async (input) => {
          assert.deepEqual(Object.keys(input), ["path"]);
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

    assert.deepEqual(calls, ["create:/work/demo"]);
    assert.equal(outcome.workspace.title, "demo");
    assert.equal(outcome.renameError, undefined);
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

    assert.deepEqual(calls, ["create:/work/demo", "rename:ws-new:My Demo"]);
    assert.equal(outcome.workspace.title, "My Demo");
    assert.equal(outcome.renameError, undefined);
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

    assert.equal(outcome.workspace.workspaceId, "ws-new");
    assert.equal(outcome.renameError, "Name already exists");
    assert.equal(extractErrorMessage({ rpcError: { message: "Oops" } }), "Oops");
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

    assert.deepEqual(calls, [
      "create:/work/demo",
      "rename:ws-sec:Custom Demo",
      "move:ws-sec:sec-research",
    ]);
    assert.equal(outcome.workspace.title, "Custom Demo");
    assert.equal(outcome.renameError, undefined);
    assert.equal(outcome.sectionMoveError, undefined);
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

    assert.equal(outcome.workspace.workspaceId, "ws-sec");
    assert.equal(outcome.renameError, undefined);
    assert.equal(outcome.sectionMoveError, "Section removed");
  });
});
