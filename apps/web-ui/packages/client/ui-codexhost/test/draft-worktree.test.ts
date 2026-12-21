import { describe, expect, it } from "vitest";
import { resolveWorktreeAvailability } from "../src/client/git/draft-worktree-api.ts";
import { formatWorktreeBranchLabel } from "../src/client/git/SessionWorktreeBadge.tsx";
import { en, zh } from "../src/client/git/git-locales.ts";

describe("single-chat worktree client helpers", () => {
  it("classifies worktree availability from directory inspection", () => {
    expect(resolveWorktreeAvailability(undefined)).toEqual({ kind: "git-with-commits" });
    expect(
      resolveWorktreeAvailability({
        isGitRepo: true,
        hasCommits: true,
        hasHeadCommit: true,
        autoInitGitSupported: true,
        isLinkedWorktree: false,
        isManagedWorktree: false,
        branch: "main",
      }),
    ).toEqual({ kind: "git-with-commits" });

    expect(
      resolveWorktreeAvailability({
        isGitRepo: true,
        hasCommits: false,
        hasHeadCommit: false,
        autoInitGitSupported: true,
        isLinkedWorktree: false,
        isManagedWorktree: false,
      }),
    ).toEqual({ kind: "git-empty-auto-init" });

    expect(
      resolveWorktreeAvailability({
        isGitRepo: false,
        hasCommits: false,
        hasHeadCommit: false,
        autoInitGitSupported: true,
        isLinkedWorktree: false,
        isManagedWorktree: false,
      }),
    ).toEqual({ kind: "non-git-auto-init" });

    expect(
      resolveWorktreeAvailability({
        isGitRepo: false,
        hasCommits: false,
        hasHeadCommit: false,
        autoInitGitSupported: false,
        isLinkedWorktree: false,
        isManagedWorktree: false,
      }),
    ).toEqual({ kind: "unavailable-protected" });
  });

  it("formats worktree badge labels for named branches, detached HEAD, and fallback", () => {
    expect(
      formatWorktreeBranchLabel(
        { path: "/tmp/wt", branch: "feat/login", detached: false, managed: true },
        (sha) => `Detached (${sha})`,
      ),
    ).toBe("feat/login");

    expect(
      formatWorktreeBranchLabel(
        { path: "/tmp/wt", detached: true, headSha: "a1b2c3d", managed: false },
        (sha) => `Detached (${sha})`,
      ),
    ).toBe("Detached (a1b2c3d)");

    expect(
      formatWorktreeBranchLabel({ path: "/tmp/wt", managed: true }, (sha) => `Detached (${sha})`),
    ).toBe("HEAD");
  });

  it("keeps zh and en worktree locale keys in sync", () => {
    const zhWorktreeKeys = Object.keys(zh)
      .filter((k) => k.startsWith("worktree."))
      .sort();
    const enWorktreeKeys = Object.keys(en)
      .filter((k) => k.startsWith("worktree."))
      .sort();
    expect(zhWorktreeKeys.length).toBeGreaterThan(10);
    expect(enWorktreeKeys).toEqual(zhWorktreeKeys);
  });
});
