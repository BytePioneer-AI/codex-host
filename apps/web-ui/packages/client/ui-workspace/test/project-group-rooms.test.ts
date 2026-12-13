import { normalizeWorkspacePathKey } from "@deepseek-ai/dsh-util-workspace-path";
import { describe, expect, it } from "vitest";
import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SidebarGroupRoomItem } from "../src/client/contract/slots.ts";
import { partitionProjectGroupRooms } from "../src/client/rows/project-group-rooms.ts";
import type { GroupNode } from "../src/client/tree.ts";

function makeGroup(overrides: Partial<GroupNode> = {}): GroupNode {
  return {
    key: "ws-1",
    workspaceId: "ws-1" as WorkspaceId,
    cwd: "/Users/alice/repo",
    createdAt: 1,
    label: "repo",
    sessionCount: 0,
    expanded: true,
    containsCurrent: false,
    activity: { running: 0, pendingInteraction: 0, completed: 0 },
    sessions: [],
    ...overrides,
  };
}

function makeRoom(overrides: Partial<SidebarGroupRoomItem> = {}): SidebarGroupRoomItem {
  return {
    roomId: "room-1",
    title: "Team Room",
    pinned: false,
    updatedAt: 100,
    defaultCwd: "/Users/alice/repo",
    ...overrides,
  };
}

describe("project-group-rooms", () => {
  it("normalizes POSIX and Windows paths consistently", () => {
    expect(normalizeWorkspacePathKey("/Users/alice/repo/")).toBe("/Users/alice/repo");
    expect(normalizeWorkspacePathKey("/")).toBe("/");
    expect(normalizeWorkspacePathKey("/Users/alice/ repo ")).toBe("/Users/alice/ repo ");
    expect(normalizeWorkspacePathKey("/Users/alice/ repo /")).toBe("/Users/alice/ repo ");
    expect(normalizeWorkspacePathKey("C:/Work/Repo\\")).toBe("c:\\work\\repo");
    expect(normalizeWorkspacePathKey("C:\\")).toBe("c:\\");
    expect(normalizeWorkspacePathKey("\\\\Server\\Share\\Repo\\")).toBe("\\\\server\\share\\repo");
    expect(normalizeWorkspacePathKey("\\\\Server\\Share/Repo/")).toBe("\\\\server\\share\\repo");
    expect(normalizeWorkspacePathKey("\\\\Server\\Share\\")).toBe("\\\\server\\share");
    expect(normalizeWorkspacePathKey("//Users/alice/repo/")).toBe("/Users/alice/repo");
    expect(normalizeWorkspacePathKey("   ")).toBeNull();
  });

  it("assigns rooms to matching host + cwd projects and keeps unmatched or projectless rooms unassigned", () => {
    const localRepo = makeGroup({
      workspaceId: "ws-local" as WorkspaceId,
      key: "ws-local",
      cwd: "/Users/alice/repo/",
    });
    const remoteRepo = makeGroup({
      workspaceId: "ws-remote" as WorkspaceId,
      key: "ws-remote",
      cwd: "/Users/alice/repo",
      remote: { hostId: "remote-peer:linux-1", displayName: "Linux", state: "connected" },
    });
    const recentBucket = makeGroup({ workspaceId: undefined, key: "", cwd: undefined, label: "" });

    const matchedLocal = makeRoom({ roomId: "r-local", defaultCwd: "/Users/alice/repo" });
    const matchedRemote = makeRoom({
      roomId: "r-remote",
      defaultCwd: "/Users/alice/repo",
      remote: { hostId: "remote-peer:linux-1", displayName: "Linux" },
    });
    const projectless = makeRoom({ roomId: "r-projectless", defaultCwd: undefined });
    const otherCwd = makeRoom({ roomId: "r-other", defaultCwd: "/Users/alice/other" });

    const result = partitionProjectGroupRooms(
      [localRepo, remoteRepo, recentBucket],
      [matchedLocal, matchedRemote, projectless, otherCwd],
    );

    expect(result.byWorkspaceId.get("ws-local" as WorkspaceId)?.map((r) => r.roomId)).toEqual([
      "r-local",
    ]);
    expect(result.byWorkspaceId.get("ws-remote" as WorkspaceId)?.map((r) => r.roomId)).toEqual([
      "r-remote",
    ]);
    expect(result.unassigned.map((r) => r.roomId)).toEqual(["r-projectless", "r-other"]);
  });
});
