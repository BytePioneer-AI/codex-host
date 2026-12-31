import { describe, expect, it } from "vitest";
import type { WorkspaceId, WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { resolveGroupWorkspaceLabel } from "../src/client/groups/derive.ts";

function makeWorkspace(overrides: Partial<WorkspaceView> & { workspaceId: string }): WorkspaceView {
  return {
    title: "workspace",
    path: "/work/app",
    sessionIds: [],
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
    ...overrides,
    workspaceId: overrides.workspaceId as WorkspaceId,
  };
}

describe("resolveGroupWorkspaceLabel", () => {
  it("uses custom workspace display alias matching defaultCwd on the same host", () => {
    const snapshot = {
      items: [
        makeWorkspace({
          workspaceId: "ws-local",
          path: "F:\\projects\\team-a\\app",
          title: "Storefront Web",
        }),
        makeWorkspace({
          workspaceId: "ws-remote",
          path: "/srv/app",
          title: "VPS Backend",
          remote: { hostId: "remote-peer:vps", displayName: "VPS", state: "connected" },
        }),
        makeWorkspace({
          workspaceId: "ws-root",
          path: "/",
          title: "RootFS",
        }),
      ],
    };

    expect(resolveGroupWorkspaceLabel("f:/projects/team-a/app/", snapshot)).toBe("Storefront Web");
    expect(resolveGroupWorkspaceLabel("/srv/app", snapshot, "remote-peer:vps")).toBe("VPS Backend");
    expect(resolveGroupWorkspaceLabel("/", snapshot)).toBe("RootFS");
    // Does not leak remote alias onto a local room with the same POSIX path.
    expect(resolveGroupWorkspaceLabel("/srv/app", snapshot)).toBe("app");
  });

  it("falls back to directory basename when no registered workspace matches", () => {
    expect(resolveGroupWorkspaceLabel("/Users/dev/unregistered/service", { items: [] })).toBe(
      "service",
    );
    expect(resolveGroupWorkspaceLabel("C:\\work\\repo\\", undefined)).toBe("repo");
  });
});
