import { describe, expect, it } from "vitest";
import {
  overlappingWorktreeOwners,
  WORKTREE_CHILD_EXECUTION,
  worktreeLaunchParamsSchema,
  worktreeLaunchResultSchema,
  worktreePreviewParamsSchema,
  worktreePreviewResultSchema,
} from "../src/delegation-worktrees.js";

const first = {
  id: "a",
  harnessId: "codex",
  task: "Add keyboard navigation",
  branch: "work/ui",
  files: ["apps/interface"],
};
const second = {
  ...first,
  id: "b",
  harnessId: "cursor-cli",
  branch: "work/tests",
  files: ["tests"],
};
const draft = { parentThreadId: "parent", targets: [first, second] };
const revision = "a".repeat(64);
const requestId = "f809c67c-d84f-4920-b72a-3122047e3eff";

describe("local delegation worktrees", () => {
  it("accepts multiple owners and rejects duplicate row IDs or client-supplied execution context", () => {
    expect(worktreePreviewParamsSchema.parse(draft)).toEqual(draft);
    for (const override of [
      { targets: [first, first] },
      { targets: [] },
      { cwd: "/tmp" },
      { base: "main" },
      { hostId: "remote-peer:other" },
      { targets: [{ ...first, permissionMode: "always" }] },
    ]) {
      expect(worktreePreviewParamsSchema.safeParse({ ...draft, ...override }).success).toBe(false);
    }
    expect(worktreeLaunchParamsSchema.safeParse(draft).success).toBe(false);
    const launch = { ...draft, revision, requestId };
    const retirement = {
      ...launch,
      acknowledgedExecution: WORKTREE_CHILD_EXECUTION,
      retireIfMissing: true,
    };
    expect(worktreeLaunchParamsSchema.safeParse(retirement).success).toBe(true);
    expect(worktreeLaunchParamsSchema.safeParse({ ...retirement, lookupOnly: true }).success).toBe(
      false,
    );
    // Launch must acknowledge exactly the disclosed execution policy.
    for (const acknowledgedExecution of [undefined, "sandboxed", "full-access"]) {
      expect(
        worktreeLaunchParamsSchema.safeParse({ ...launch, acknowledgedExecution }).success,
      ).toBe(false);
    }
    expect(
      worktreeLaunchParamsSchema.safeParse({
        ...launch,
        acknowledgedExecution: WORKTREE_CHILD_EXECUTION,
      }).success,
    ).toBe(true);
  });

  it("compares literal claims across Windows and POSIX paths on complete path segments", () => {
    expect(overlappingWorktreeOwners([first, second])).toEqual([]);
    expect(overlappingWorktreeOwners([first, { ...second, files: ["apps/interface-v2"] }])).toEqual(
      [],
    );
    for (const path of ["apps", "Apps/Interface/", "apps\\interface\\editor.ts"]) {
      expect(overlappingWorktreeOwners([first, { ...second, files: [path] }])).toEqual(["a", "b"]);
    }
    for (const path of ["../private", ".git/../config", "C:\\folder", "/abs", "a//b", "*.js"]) {
      const targets = [{ ...first, files: [path] }];
      expect(worktreePreviewParamsSchema.safeParse({ ...draft, targets }).success).toBe(false);
    }
  });

  it("keeps partial results and rejects invented success without a child identity", () => {
    const targets = draft.targets.map(({ id, branch }) => ({
      id,
      branch,
      path: "/work/" + id,
    }));
    expect(
      worktreePreviewResultSchema.safeParse({
        cwd: "/repo",
        base: "a".repeat(40),
        revision,
        dirty: true,
        execution: WORKTREE_CHILD_EXECUTION,
        targets: targets.map((target) => ({ ...target, issues: [] })),
      }).success,
    ).toBe(true);
    const result = {
      status: "result",
      targets: [
        { ...targets[0], status: "started", threadId: "child" },
        {
          ...targets[1],
          status: "unknown",
          retained: true,
          message: "Check the child before retrying",
        },
      ],
    };
    expect(worktreeLaunchResultSchema.parse(result)).toEqual(result);
    expect(
      worktreeLaunchResultSchema.safeParse({
        ...result,
        targets: [{ ...targets[1], status: "started" }],
      }).success,
    ).toBe(false);
    expect(worktreeLaunchResultSchema.parse({ status: "stale" })).toEqual({
      status: "stale",
    });
  });
});
