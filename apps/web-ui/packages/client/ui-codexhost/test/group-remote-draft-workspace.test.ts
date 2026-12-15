import { describe, expect, it } from "vitest";
import {
  applyRemoteWorkspace,
  needsRemoteWorkspaceUpdate,
  remoteDraftDirectory,
  remoteDraftTarget,
  resolveRemoteWorkspaceCwd,
} from "../src/client/groups/remote-draft-workspace.ts";

const hostA = "remote-peer:studio";
const hostB = "remote-peer:laptop";
const firstPath = "/projects/unrelated";
const chosenPath = "/projects/room";
const workspaces = [{ path: firstPath }, { path: chosenPath }];
const drafts = [
  { key: "role", kind: "role", hostId: hostA, cwd: firstPath },
  { key: "harness", kind: "harness", hostId: hostA },
  { key: "matching", kind: "role", hostId: hostA, cwd: chosenPath },
  { key: "existing", kind: "existing", hostId: hostA, cwd: firstPath },
  { key: "other-host", kind: "harness", hostId: hostB, cwd: firstPath },
  { key: "local", kind: "role" },
] as const;

describe("remote member draft workspaces", () => {
  it.each([
    [undefined, ""],
    ["", ""],
    ["/projects/removed", ""],
    [chosenPath, chosenPath],
  ])("resolves the explicit workspace %s against the host's list", (selected, expected) => {
    expect(resolveRemoteWorkspaceCwd(selected, workspaces)).toBe(expected);
  });

  it("offers updates only to new members on the selected host with a different directory", () => {
    const pending = drafts.filter((draft) => needsRemoteWorkspaceUpdate(draft, hostA, chosenPath));
    expect(pending.map(({ key }) => key)).toEqual(["role", "harness"]);
    expect(drafts[0].cwd).toBe(firstPath);
  });

  it("applies an explicit workspace only to the matching pending drafts", () => {
    const updated = applyRemoteWorkspace(drafts, hostA, chosenPath);
    expect(updated).toEqual([
      { ...drafts[0], cwd: chosenPath },
      { ...drafts[1], cwd: chosenPath },
      ...drafts.slice(2),
    ]);
    expect(drafts[0].cwd).toBe(firstPath);
  });

  it("omits cwd for automatic allocation and displays the same target used by the payload", () => {
    const autoLabel = "Automatically allocated isolated directory";
    const [role] = applyRemoteWorkspace(drafts, hostA, "");
    expect(remoteDraftTarget(role!)).toEqual({ hostId: hostA });
    expect(remoteDraftDirectory(role!, autoLabel)).toBe(autoLabel);
    expect(remoteDraftTarget(drafts[2])).toEqual({ hostId: hostA, cwd: chosenPath });
    expect(remoteDraftDirectory(drafts[2], autoLabel)).toBe(chosenPath);
    expect(remoteDraftTarget(drafts[3])).toBeUndefined();
    expect(remoteDraftDirectory(drafts[3], autoLabel)).toBeUndefined();
  });
});
