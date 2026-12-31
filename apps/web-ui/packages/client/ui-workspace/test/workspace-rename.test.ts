import { describe, expect, it } from "vitest";
import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";
import {
  defaultWorkspaceStoredTitle,
  hasCustomWorkspaceTitle,
  hasWorkspaceRenameConflict,
  resolveWorkspaceRenameTitle,
} from "../src/client/rows/workspace-rename.ts";

describe("workspace-rename helpers", () => {
  it("derives default folder titles for POSIX, Windows, trailing slashes, and roots", () => {
    expect(defaultWorkspaceStoredTitle("/Users/dev/project-a/app")).toBe("app");
    expect(defaultWorkspaceStoredTitle("/Users/dev/project-a/app/")).toBe("app");
    expect(defaultWorkspaceStoredTitle("F:\\work\\project-b\\web\\")).toBe("web");
    expect(defaultWorkspaceStoredTitle("C:\\")).toBe("C:\\");
    expect(defaultWorkspaceStoredTitle("/")).toBe("/");
    expect(defaultWorkspaceStoredTitle("")).toBe("");
    expect(defaultWorkspaceStoredTitle(undefined)).toBe("");
  });

  it("detects whether a workspace carries a custom display alias", () => {
    expect(hasCustomWorkspaceTitle("app", "F:\\proj-a\\app")).toBe(false);
    expect(hasCustomWorkspaceTitle("Storefront", "F:\\proj-a\\app")).toBe(true);
    expect(hasCustomWorkspaceTitle("default-workspace", "/home/u/default-workspace")).toBe(false);
    expect(hasCustomWorkspaceTitle("Daily", "/home/u/default-workspace")).toBe(true);
    expect(hasCustomWorkspaceTitle("Anything", "")).toBe(false);
  });

  it("maps localized default workspace label back to its language-neutral stored title", () => {
    expect(
      resolveWorkspaceRenameTitle("  Default workspace  ", {
        defaultStoredTitle: "default-workspace",
        defaultDisplayTitle: "Default workspace",
      }),
    ).toBe("default-workspace");
    expect(
      resolveWorkspaceRenameTitle("  Frontend API  ", {
        defaultStoredTitle: "app",
        defaultDisplayTitle: "app",
      }),
    ).toBe("Frontend API");
    expect(
      resolveWorkspaceRenameTitle("   ", {
        defaultStoredTitle: "app",
        defaultDisplayTitle: "app",
      }),
    ).toBe("");
  });

  it("scopes duplicate title checks to the same host and allows restoring duplicate default folder names", () => {
    const workspaces = [
      { workspaceId: "ws-a" as WorkspaceId, title: "Storefront", remote: undefined },
      { workspaceId: "ws-b" as WorkspaceId, title: "app", remote: undefined },
      { workspaceId: "ws-c" as WorkspaceId, title: "Admin", remote: undefined },
      {
        workspaceId: "ws-remote" as WorkspaceId,
        title: "RemoteName",
        remote: { hostId: "remote-peer:vps", displayName: "VPS", state: "connected" },
      },
    ];
    const target = {
      workspaceId: "ws-a" as WorkspaceId,
      remoteHostId: undefined,
      defaultStoredTitle: "app",
    };

    // Blocks duplicate custom aliases on the same host.
    expect(hasWorkspaceRenameConflict(workspaces, target, "Admin", "Admin")).toBe(true);

    // Does NOT collide with workspaces on a different remote host.
    expect(hasWorkspaceRenameConflict(workspaces, target, "RemoteName", "RemoteName")).toBe(false);

    // Allows restoring ws-a back to its own default folder name "app" even though ws-b is also "app".
    expect(hasWorkspaceRenameConflict(workspaces, target, "app", "app")).toBe(false);

    // Never conflicts with itself.
    expect(hasWorkspaceRenameConflict(workspaces, target, "Storefront", "Storefront")).toBe(false);
  });
});
