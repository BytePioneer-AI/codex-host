import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ClientWorkspaceSnapshot } from "@codexhost/shared-contracts";
import { resolveDelegatedProjectId } from "../src/delegation-project.js";

const CODEX_HOME = path.resolve("/tmp/codexhost-delegation-project-test/.codex");

const NATIVE_PROJECTS: ClientWorkspaceSnapshot["projects"] = [
  {
    id: "native-project-a",
    name: "Project A",
    rootPaths: [path.resolve("/projects/a"), path.resolve("/projects/shared")],
  },
  {
    id: "native-project-b",
    name: "Project B (native-only)",
    rootPaths: [path.resolve("/projects/b")],
  },
  {
    id: "native-project-shared",
    name: "Project Shared",
    rootPaths: [path.resolve("/projects/shared")],
  },
];

function workspaceSnapshot(
  projects: ClientWorkspaceSnapshot["projects"],
  overrides: Partial<ClientWorkspaceSnapshot> = {},
): ClientWorkspaceSnapshot {
  return {
    projects,
    nativeProjects: true,
    assignments: {},
    projectless: [],
    pinned: [],
    ...overrides,
  };
}

describe("resolveDelegatedProjectId", () => {
  it("inherits parent project across unregistered directories, respects native-only projects, and ignores deleted legacy roots", async () => {
    const readWorkspaceSnapshot = async (
      _env: NodeJS.ProcessEnv,
      nativeProjects?: ClientWorkspaceSnapshot["projects"],
    ) => workspaceSnapshot(nativeProjects ?? []);
    const listNativeProjects = async () => NATIVE_PROJECTS;

    // Same directory and trailing slash inherit parent's project.
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "parent-1",
        parent: { cwd: path.resolve("/projects/a"), projectId: "native-project-a" },
        selectedCwd: `${path.resolve("/projects/a")}${path.sep}`,
        listNativeProjects,
        readWorkspaceSnapshot,
      }),
    ).resolves.toBe("native-project-a");

    // Unregistered worktree / external checkout inherits parent's project.
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "parent-1",
        parent: { cwd: path.resolve("/projects/a"), projectId: "native-project-a" },
        selectedCwd: path.resolve("/scratch/worktree-branch"),
        listNativeProjects,
        readWorkspaceSnapshot,
      }),
    ).resolves.toBe("native-project-a");

    // Native-only project B (absent from legacy local-projects) claims its own root directory.
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "parent-1",
        parent: { cwd: path.resolve("/projects/a"), projectId: "native-project-a" },
        selectedCwd: path.resolve("/projects/b"),
        listNativeProjects,
        readWorkspaceSnapshot,
      }),
    ).resolves.toBeUndefined();

    // Shared root belonging to both parent's project and another project keeps parent's project.
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "parent-1",
        parent: { cwd: path.resolve("/projects/a"), projectId: "native-project-a" },
        selectedCwd: path.resolve("/projects/shared"),
        listNativeProjects,
        readWorkspaceSnapshot,
      }),
    ).resolves.toBe("native-project-a");

    // Deleted legacy project (not in nativeProjects) does not veto inheritance even if Desktop state is unreadable.
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "parent-1",
        parent: { cwd: path.resolve("/projects/a"), projectId: "native-project-a" },
        selectedCwd: path.resolve("/projects/deleted-legacy"),
        listNativeProjects,
        readWorkspaceSnapshot: async () => {
          throw new Error("corrupt desktop state");
        },
      }),
    ).resolves.toBe("native-project-a");
  });

  it("drops stale persisted parent project IDs confirmed absent from the native catalog", async () => {
    const listNativeProjects = async () => NATIVE_PROJECTS;
    const readWorkspaceSnapshot = async (
      _env: NodeJS.ProcessEnv,
      nativeProjects?: ClientWorkspaceSnapshot["projects"],
    ) => workspaceSnapshot(nativeProjects ?? []);

    // Even on same-directory delegation, a deleted project ID must not be propagated.
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "stale-parent",
        parent: { cwd: path.resolve("/projects/deleted"), projectId: "deleted-project" },
        selectedCwd: path.resolve("/projects/deleted"),
        listNativeProjects,
        readWorkspaceSnapshot,
      }),
    ).resolves.toBeUndefined();
  });

  it("resolves migrated native assignments or unique root matches and respects projectless and synthetic parents", async () => {
    const listNativeProjects = async () => NATIVE_PROJECTS;
    const readWorkspaceSnapshot = async (
      _env: NodeJS.ProcessEnv,
      nativeProjects?: ClientWorkspaceSnapshot["projects"],
    ) =>
      workspaceSnapshot(nativeProjects ?? [], {
        assignments: {
          "assigned-parent": "native-project-a",
          "assigned-over-projectless": "native-project-b",
        },
        projectless: ["projectless-parent", "assigned-over-projectless"],
      });

    // Assignment (from native ID or migrated legacy alias) wins even across unregistered dirs.
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "assigned-parent",
        parent: { cwd: path.resolve("/scratch/anywhere") },
        selectedCwd: path.resolve("/scratch/review-repo"),
        listNativeProjects,
        readWorkspaceSnapshot,
      }),
    ).resolves.toBe("native-project-a");

    // Assignment takes precedence over projectless-thread-ids, matching Desktop semantics.
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "assigned-over-projectless",
        parent: { cwd: path.resolve("/projects/b") },
        selectedCwd: path.resolve("/scratch/review-repo"),
        listNativeProjects,
        readWorkspaceSnapshot,
      }),
    ).resolves.toBe("native-project-b");

    // Unique root match works for legacy/CLI parents with projectId: null.
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "root-matched-parent",
        parent: { cwd: path.resolve("/projects/a") },
        selectedCwd: path.resolve("/scratch/review-repo"),
        listNativeProjects,
        readWorkspaceSnapshot,
      }),
    ).resolves.toBe("native-project-a");

    // Ambiguous shared root, projectless parents, and synthetic origins do not infer a project.
    for (const [parentThreadId, parent] of [
      ["ambiguous-parent", { cwd: path.resolve("/projects/shared") }],
      ["projectless-parent", { cwd: path.resolve("/projects/a") }],
      ["explicit-projectless", { cwd: path.resolve("/projects/a"), projectless: true }],
      ["peer:peer-1", { cwd: path.resolve("/projects/a") }],
      ["client:external-app", { cwd: path.resolve("/projects/a") }],
    ] as const) {
      await expect(
        resolveDelegatedProjectId({
          environment: { CODEX_HOME },
          parentThreadId,
          parent,
          selectedCwd: path.resolve("/scratch/review-repo"),
          listNativeProjects,
          readWorkspaceSnapshot,
        }),
      ).resolves.toBeUndefined();
    }
  });

  it("distinguishes case-sensitive host paths and matches Windows drive and UNC roots", async () => {
    // On POSIX, /projects/Tools and /projects/tools are distinct roots: neither the
    // same-directory shortcut nor root-matching may collapse them into one project.
    const caseProjects: ClientWorkspaceSnapshot["projects"] = [
      { id: "native-project-a", name: "Project A", rootPaths: [path.resolve("/projects/Tools")] },
      { id: "native-project-b", name: "Project B", rootPaths: [path.resolve("/projects/tools")] },
    ];
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "parent-case",
        parent: { cwd: path.resolve("/projects/Tools"), projectId: "native-project-a" },
        selectedCwd: path.resolve("/projects/tools"),
        listNativeProjects: async () => caseProjects,
        readWorkspaceSnapshot: async () => workspaceSnapshot(caseProjects),
      }),
    ).resolves.toBe(process.platform === "win32" ? "native-project-a" : undefined);

    // Root inference on POSIX must also distinguish /projects/Tools from /projects/tools.
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "parent-case-root-infer",
        parent: { cwd: path.resolve("/projects/Tools") },
        selectedCwd: path.resolve("/scratch/worktree"),
        listNativeProjects: async () => caseProjects,
        readWorkspaceSnapshot: async () => workspaceSnapshot(caseProjects),
      }),
    ).resolves.toBe(process.platform === "win32" ? undefined : "native-project-a");

    // Windows drive-letter, WSL /mnt/<drive>, and UNC root spellings normalize via desktopProjectPathKey.
    const winProjects: ClientWorkspaceSnapshot["projects"] = [
      { id: "native-a", name: "A", rootPaths: ["C:\\Work\\Alpha"] },
      { id: "native-b", name: "B", rootPaths: ["\\\\?\\UNC\\server\\share\\beta"] },
    ];
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "parent-win",
        parent: { cwd: "/mnt/c/Work/Alpha" },
        selectedCwd: path.resolve("/scratch/worktree"),
        listNativeProjects: async () => winProjects,
        readWorkspaceSnapshot: async () => workspaceSnapshot(winProjects),
      }),
    ).resolves.toBe("native-a");
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "parent-win",
        parent: { cwd: "/mnt/c/work/alpha", projectId: "native-a" },
        selectedCwd: "//server/share/beta",
        listNativeProjects: async () => winProjects,
        readWorkspaceSnapshot: async () => workspaceSnapshot(winProjects),
      }),
    ).resolves.toBeUndefined();
  });

  it("fails closed when reading the native project catalog throws", async () => {
    const failingCatalog = async () => {
      throw new Error("project/list timed out");
    };
    const readableLegacySnapshot = async () =>
      workspaceSnapshot(NATIVE_PROJECTS, {
        nativeProjects: false,
        assignments: { "parent-1": "native-project-a" },
      });

    // Cross-directory delegation must omit projectId instead of falling back to stale local state.
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "parent-1",
        parent: { cwd: path.resolve("/projects/a"), projectId: "native-project-a" },
        selectedCwd: path.resolve("/projects/native-only-b"),
        listNativeProjects: failingCatalog,
        readWorkspaceSnapshot: readableLegacySnapshot,
      }),
    ).resolves.toBeUndefined();

    // Same-directory delegation must also fail closed when catalog validation cannot run.
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "parent-1",
        parent: { cwd: path.resolve("/projects/a"), projectId: "native-project-a" },
        selectedCwd: path.resolve("/projects/a"),
        listNativeProjects: failingCatalog,
        readWorkspaceSnapshot: readableLegacySnapshot,
      }),
    ).resolves.toBeUndefined();
  });

  it("handles unavailable native project catalog safely without inferring legacy IDs or hijacking unknown targets", async () => {
    const unavailable = async () => undefined;

    // Without native projects, never infer from legacy assignments.
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "legacy-parent",
        parent: { cwd: path.resolve("/projects/a") },
        selectedCwd: path.resolve("/scratch/review-repo"),
        listNativeProjects: unavailable,
        readWorkspaceSnapshot: async () =>
          workspaceSnapshot(NATIVE_PROJECTS, {
            nativeProjects: false,
            assignments: { "legacy-parent": "legacy-a" },
          }),
      }),
    ).resolves.toBeUndefined();

    // Explicit parent projectId on same directory still passes through.
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "parent-1",
        parent: { cwd: path.resolve("/projects/a"), projectId: "native-project-a" },
        selectedCwd: path.resolve("/projects/a"),
        listNativeProjects: unavailable,
        readWorkspaceSnapshot: async () => {
          throw new Error("corrupt desktop state");
        },
      }),
    ).resolves.toBe("native-project-a");

    // When both native catalog and Desktop global state are unreadable, cross-directory fails safe.
    await expect(
      resolveDelegatedProjectId({
        environment: { CODEX_HOME },
        parentThreadId: "parent-1",
        parent: { cwd: path.resolve("/projects/a"), projectId: "native-project-a" },
        selectedCwd: path.resolve("/projects/b"),
        listNativeProjects: unavailable,
        readWorkspaceSnapshot: async () => {
          throw new Error("corrupt desktop state");
        },
      }),
    ).resolves.toBeUndefined();
  });
});
