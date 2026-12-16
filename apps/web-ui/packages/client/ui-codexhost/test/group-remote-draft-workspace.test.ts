import { describe, expect, it } from "vitest";
import {
  applyRemoteWorkspace,
  draftWorktreeBlockReason,
  needsRemoteWorkspaceUpdate,
  remoteDraftDirectory,
  remoteDraftTarget,
  resolveRemoteWorkspaceCwd,
  type DraftWorktreeInspection,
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

  it("clears worktree intent when drafts switch to automatic allocation", () => {
    const worktreeDrafts = [
      { key: "explicit", kind: "role", hostId: hostA, cwd: chosenPath, worktree: true },
      { key: "auto", kind: "harness", hostId: hostA, worktree: true },
      { key: "disabled", kind: "role", hostId: hostA, cwd: firstPath, worktree: false },
      { key: "other-host", kind: "harness", hostId: hostB, cwd: firstPath, worktree: true },
      { key: "existing", kind: "existing", hostId: hostA, cwd: chosenPath, worktree: true },
    ] as const;
    const updated = applyRemoteWorkspace(worktreeDrafts, hostA, "");
    expect(updated[0]).toEqual({ ...worktreeDrafts[0], cwd: undefined, worktree: false });
    expect(updated[1]).toEqual({ ...worktreeDrafts[1], cwd: undefined, worktree: false });
    expect(updated[2]).toEqual({ ...worktreeDrafts[2], cwd: undefined, worktree: false });
    expect(updated[3]).toBe(worktreeDrafts[3]);
    expect(updated[4]).toBe(worktreeDrafts[4]);
  });

  it("preserves worktree intent when applying an explicit workspace", () => {
    const draft = { key: "role", kind: "role", hostId: hostA, cwd: firstPath, worktree: true };
    expect(applyRemoteWorkspace([draft], hostA, chosenPath)).toEqual([
      { ...draft, cwd: chosenPath },
    ]);
  });

  it.each([
    [{ status: "loading", isGitRepo: false, autoInitGitSupported: false }, chosenPath, "checking"],
    [{ status: "idle", isGitRepo: false, autoInitGitSupported: false }, chosenPath, "checking"],
    [{ status: "idle", isGitRepo: false, autoInitGitSupported: false }, "", "unsupported"],
    [{ status: "ready", isGitRepo: false, autoInitGitSupported: false }, chosenPath, "unsupported"],
    [{ status: "error", isGitRepo: false, autoInitGitSupported: false }, chosenPath, "unsupported"],
    [{ status: "ready", isGitRepo: true, autoInitGitSupported: false }, chosenPath, null],
    [{ status: "loading", isGitRepo: false, autoInitGitSupported: true }, chosenPath, null],
    [{ status: "idle", isGitRepo: false, autoInitGitSupported: true }, "", null],
  ] as const)(
    "blocks enabled worktree for %o in %s with %s",
    (inspection: DraftWorktreeInspection, cwd, expected) => {
      expect(draftWorktreeBlockReason(inspection, cwd)).toBe(expected);
    },
  );
});
