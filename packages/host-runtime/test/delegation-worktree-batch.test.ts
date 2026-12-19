import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  WORKTREE_LAUNCH_METHOD,
  WORKTREE_PREVIEW_METHOD,
  worktreeLaunchResultSchema,
  worktreePreviewResultSchema,
  type WorktreeLaunchParams,
  type WorktreePreviewParams,
} from "@codexhost/shared-contracts";

import { ClientChannelEvents } from "../src/client-channel-events.js";
import {
  ClientChannelHost,
  type ClientChannelHostDependencies,
} from "../src/client-channel-host.js";
import {
  WorktreeBatch,
  type RecordedWorktreeChild,
  type WorktreeBatchDependencies,
} from "../src/delegation-worktree-batch.js";
import { taskDigest } from "../src/harness-delegation-coordinator.js";
import {
  delegationWorktreeTarget,
  startWithDelegationWorktree,
} from "../src/delegation-worktree.js";
import { DelegationControlError, type DelegationStartInput } from "../src/delegation-types.js";

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function commit(repo: string, message: string): void {
  git(
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@local",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "-q",
    "-m",
    message,
  );
}

function fixture(overrides: Partial<WorktreeBatchDependencies> = {}) {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "codexhost-wt-batch-")));
  cleanups.push(base);
  const repo = path.join(base, "repo");
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(path.join(repo, "a.txt"), "a");
  git(repo, "add", "a.txt");
  commit(repo, "init");
  const environment = { ...process.env, CODEXHOST_DATA_DIR: path.join(base, "data") };
  const starts: DelegationStartInput[] = [];
  const recorded = new Map<string, RecordedWorktreeChild>();
  let failTask: string | undefined;
  // Allocation may see a different environment than preview (e.g. a changed worktrees root).
  let allocationEnvironment: NodeJS.ProcessEnv = environment;
  const deps: WorktreeBatchDependencies = {
    environment: () => environment,
    parentCwd: async (id) => (id === "parent" ? repo : undefined),
    executionHostId: () => undefined,
    // Same worktree preparation and failure semantics as the Host's normal delegation start.
    start: async (input) => {
      starts.push(input);
      return startWithDelegationWorktree(
        {
          cwd: input.cwd,
          branch: input.worktree,
          base: input.base,
          environment: allocationEnvironment,
          expected: input.expectedWorktree,
        },
        async (cwd) => {
          if (input.task === failTask) throw new DelegationControlError("INTERNAL_ERROR", "boom");
          const result = { threadId: `child-${starts.length}`, cwd: cwd! };
          // Recorded as the Host's delegation store does, keyed by request ID with its digest.
          recorded.set(input.requestId!, {
            status: "running",
            threadId: result.threadId,
            parentThreadId: input.parentThreadId!,
            harnessId: input.harnessId!,
            taskDigest: taskDigest(
              { task: input.task, cwd: cwd!, model: undefined },
              input.harnessId === "codex" ? "native" : "external",
            ),
          });
          return {
            delegationId: "d",
            turnId: "t",
            harnessId: input.harnessId!,
            deepLink: "",
            status: "running" as const,
            next: { read: "", wait: "" },
            ...result,
          };
        },
      );
    },
    findRequest: async (requestId) => recorded.get(requestId) ?? null,
    ...overrides,
  };
  const draft = (targets: Partial<WorktreePreviewParams["targets"][number]>[]) =>
    ({
      parentThreadId: "parent",
      targets: targets.map((target, index) => ({
        id: `t${index}`,
        harnessId: "pi",
        branch: `feature-${index}`,
        task: `task ${index}`,
        files: [],
        ...target,
      })),
    }) as WorktreePreviewParams;
  return {
    base,
    repo,
    environment,
    starts,
    recorded,
    deps,
    draft,
    allocateWith: (env: NodeJS.ProcessEnv) => {
      allocationEnvironment = env;
    },
    fail: (task: string) => {
      failTask = task;
    },
  };
}

it("previews owners, base, paths and conflicts without writing to the repository or disk", async () => {
  const f = fixture();
  git(f.repo, "branch", "taken");
  writeFileSync(path.join(f.repo, "dirty.txt"), "local change");
  const indexBefore = statSync(path.join(f.repo, ".git", "index")).mtimeMs;
  const batch = new WorktreeBatch(f.deps);
  const preview = worktreePreviewResultSchema.parse(
    await batch.preview(
      f.draft([
        { files: ["src/app"] },
        { branch: "taken", files: ["src/app/main.ts"] },
        { branch: "feature-0" },
        { branch: "-bad" },
      ]),
    ),
  );
  expect(preview.base).toBe(git(f.repo, "rev-parse", "HEAD"));
  expect(preview.cwd).toBe(f.repo);
  expect(preview.dirty).toBe(true);
  expect(preview.targets.map((t) => [t.id, [...t.issues].sort()])).toEqual([
    ["t0", ["branch", "overlap", "path"]],
    ["t1", ["branch", "overlap"]],
    ["t2", ["branch", "path"]],
    ["t3", ["branch"]],
  ]);
  for (const target of preview.targets) expect(path.isAbsolute(target.path)).toBe(true);
  // Read-only: no folders, branches, worktrees, index writes or initialization.
  expect(existsSync(path.join(f.base, "data"))).toBe(false);
  expect(git(f.repo, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(1);
  expect(git(f.repo, "branch", "--list", "feature-*")).toBe("");
  expect(statSync(path.join(f.repo, ".git", "index")).mtimeMs).toBe(indexBefore);
  // The same inputs give the same revision; a new commit changes it.
  const again = await batch.preview(
    f.draft([
      { files: ["src/app"] },
      { branch: "taken", files: ["src/app/main.ts"] },
      { branch: "feature-0" },
      { branch: "-bad" },
    ]),
  );
  expect(again.revision).toBe(preview.revision);
}, 60_000);

it("rejects contexts it cannot resolve to a local Git workspace", async () => {
  const f = fixture();
  const preview = (deps: Partial<WorktreeBatchDependencies>, parentThreadId = "parent") =>
    new WorktreeBatch({ ...f.deps, ...deps }).preview({
      ...f.draft([{}]),
      parentThreadId: parentThreadId as never,
    });
  await expect(preview({}, "client:web")).rejects.toThrow(/local parent Thread/);
  await expect(preview({}, "peer:remote")).rejects.toThrow(/local parent Thread/);
  await expect(preview({ executionHostId: () => "remote-ssh:box" })).rejects.toThrow(/SSH/);
  await expect(preview({}, "unknown")).rejects.toThrow(/no local workspace/);
  const plain = path.join(f.base, "plain");
  execFileSync("git", ["init", "-q", plain]);
  await expect(preview({ parentCwd: async () => plain })).rejects.toThrow(/Git repository/);
  // Preview never creates the missing first commit.
  expect(git(plain, "rev-list", "--all")).toBe("");
}, 60_000);

it("launches only a fresh, conflict-free revision and reports stale previews", async () => {
  const f = fixture();
  const batch = new WorktreeBatch(f.deps);
  const draft = f.draft([{}]);
  const { revision } = await batch.preview(draft);
  commit(f.repo, "moved");
  const launch = (params: Partial<WorktreeLaunchParams> = {}) =>
    batch.launch({ ...draft, revision, requestId: crypto.randomUUID(), ...params });
  expect(await launch()).toEqual({ status: "stale" });
  expect(f.starts).toEqual([]);

  const conflicted = f.draft([{ files: ["x"] }, { files: ["x/y"] }]);
  const fresh = await batch.preview(conflicted);
  await expect(
    batch.launch({ ...conflicted, revision: fresh.revision, requestId: crypto.randomUUID() }),
  ).rejects.toThrow(/conflicts/);
  expect(f.starts).toEqual([]);
}, 60_000);

it("starts each child through normal delegation, keeps independent outcomes and never replays", async () => {
  const f = fixture();
  f.fail("task 1");
  const batch = new WorktreeBatch(f.deps);
  const draft = f.draft([{ harnessId: "codex" as never }, {}]);
  const preview = await batch.preview(draft);
  const params = { ...draft, revision: preview.revision, requestId: crypto.randomUUID() };
  const [first, second] = await Promise.all([batch.launch(params), batch.launch(params)]);
  expect(second).toBe(first);
  const result = worktreeLaunchResultSchema.parse(first);
  expect(result).toEqual({
    status: "result",
    targets: [
      {
        id: "t0",
        branch: "feature-0",
        path: preview.targets[0]!.path,
        status: "started",
        threadId: "child-1",
      },
      {
        id: "t1",
        branch: "feature-1",
        path: preview.targets[1]!.path,
        status: "unknown",
        retained: true,
        message: expect.stringContaining("boom"),
      },
    ],
  });
  expect(f.starts.map((s) => [s.parentThreadId, s.cwd, s.worktree, s.base, s.requestId])).toEqual(
    [0, 1].map((i) => [
      "parent",
      f.repo,
      `feature-${i}`,
      preview.base,
      `${params.requestId}:t${i}`,
    ]),
  );
  // The uncertain checkout is retained, never cleaned up.
  expect(existsSync(preview.targets[1]!.path)).toBe(true);

  // A lost response replayed after restart reports the durable start and dispatches nothing.
  const restarted = new WorktreeBatch(f.deps);
  const replay = worktreeLaunchResultSchema.parse(await restarted.launch(params));
  expect(replay).toMatchObject({
    status: "result",
    targets: [
      { id: "t0", status: "started", threadId: "child-1", path: preview.targets[0]!.path },
      { id: "t1", status: "unknown", retained: true, path: preview.targets[1]!.path },
    ],
  });
  const stored = [...f.recorded.values()][0]!;
  for (const status of ["creating", "failed", "interrupted"] as const) {
    stored.status = status;
    const recovered = await new WorktreeBatch(f.deps).launch(params);
    expect(recovered).toMatchObject({
      status: "result",
      targets: [
        { status: "unknown", retained: true },
        { status: "unknown", retained: true },
      ],
    });
    if (recovered.status === "result") expect(recovered.targets[0]).not.toHaveProperty("threadId");
  }
  expect(f.starts).toHaveLength(2);
}, 60_000);

it("fails a child without starting it when its planned target changed after preview", async () => {
  const f = fixture();
  const batch = new WorktreeBatch(f.deps);
  const draft = f.draft([{}, {}]);
  const preview = await batch.preview(draft);
  const start = f.deps.start;
  // Another actor takes the second branch's folder between the first and second start.
  f.deps.start = async (input) => {
    const result = await start(input);
    if (input.worktree === "feature-0")
      execFileSync("git", ["init", "-q", preview.targets[1]!.path]);
    return result;
  };
  const result = worktreeLaunchResultSchema.parse(
    await new WorktreeBatch(f.deps).launch({
      ...draft,
      revision: preview.revision,
      requestId: crypto.randomUUID(),
    }),
  );
  expect(result).toMatchObject({
    status: "result",
    targets: [
      { id: "t0", status: "started" },
      { id: "t1", status: "failed", retained: true, message: expect.stringMatching(/changed/) },
    ],
  });
  expect(f.starts.map((s) => s.worktree)).toEqual(["feature-0"]);
}, 60_000);

it("routes worktree client calls through schema validation to the Host batch", async () => {
  const preview = vi.fn(async () => {
    throw new DelegationControlError("INVALID_ARGUMENT", "no local workspace");
  });
  const launch = vi.fn(async () => ({ status: "stale" as const }));
  const host = (worktrees?: unknown) =>
    new ClientChannelHost({
      environment: () => process.env,
      events: new ClientChannelEvents(),
      submit: vi.fn(),
      waitForPlugins: vi.fn(),
      ...(worktrees ? { worktrees } : {}),
    } as unknown as ClientChannelHostDependencies);
  const draft = {
    parentThreadId: "parent",
    targets: [{ id: "a", harnessId: "pi", branch: "b", task: "t", files: [] }],
  };
  const channel = host({ preview, launch });
  expect(await channel.handleClientRequest(WORKTREE_PREVIEW_METHOD, draft)).toEqual({
    error: { code: -32602, message: "no local workspace" },
  });
  expect(
    await channel.handleClientRequest(WORKTREE_PREVIEW_METHOD, { ...draft, cwd: "C:/elsewhere" }),
  ).toEqual({ error: { code: -32602, message: "Invalid worktree draft" } });
  expect(await channel.handleClientRequest(WORKTREE_LAUNCH_METHOD, draft)).toEqual({
    error: { code: -32602, message: "Invalid worktree draft" },
  });
  const params = { ...draft, revision: "a".repeat(64), requestId: crypto.randomUUID() };
  expect(await channel.handleClientRequest(WORKTREE_LAUNCH_METHOD, params)).toEqual({
    result: { status: "stale" },
  });
  expect(preview).toHaveBeenCalledTimes(1);
  expect(launch).toHaveBeenCalledWith(params);
  expect(await host().handleClientRequest(WORKTREE_PREVIEW_METHOD, draft)).toEqual({
    error: { code: -32601, message: "Separate worktrees are unavailable" },
  });
});

it("flags Git branch namespace and case collisions with existing refs and within the draft", async () => {
  const f = fixture();
  git(f.repo, "branch", "team/api");
  git(f.repo, "branch", "Release");
  const preview = await new WorktreeBatch(f.deps).preview(
    f.draft([{ branch: "team" }, { branch: "x" }, { branch: "x/y" }, { branch: "release" }]),
  );
  const caseFolds = process.platform === "win32" || process.platform === "darwin";
  expect(preview.targets.map((t) => t.issues.includes("branch"))).toEqual([
    true,
    true,
    true,
    caseFolds,
  ]);
}, 60_000);

it("fails closed before any mutation when allocation drifts from the previewed destination", async () => {
  const f = fixture();
  const head = git(f.repo, "rev-parse", "HEAD");
  const expected = async (overrides: Record<string, string> = {}) => {
    const { path: target } = await delegationWorktreeTarget(f.repo, "drift", f.environment);
    return { path: target, root: f.repo, base: head, ...overrides };
  };
  const start = (expectedWorktree: Awaited<ReturnType<typeof expected>>, extra = {}) =>
    startWithDelegationWorktree(
      {
        cwd: f.repo,
        branch: "drift",
        base: head,
        environment: f.environment,
        expected: expectedWorktree,
        ...extra,
      },
      async () => ({ ok: true }),
    );
  await expect(start(await expected({ path: path.join(f.base, "elsewhere") }))).rejects.toThrow(
    /destination changed/,
  );
  await expect(start(await expected({ root: path.join(f.base, "other") }))).rejects.toThrow(
    /source repository changed/,
  );
  await expect(start(await expected({ base: "f".repeat(40) }))).rejects.toThrow(/base changed/);
  await expect(start(await expected(), { autoInitGit: true })).rejects.toThrow(
    /never initializes Git/,
  );
  expect(git(f.repo, "branch", "--list", "drift")).toBe("");
  expect(existsSync((await expected()).path)).toBe(false);

  // Through the batch: allocation resolves a different root than preview did.
  const batch = new WorktreeBatch(f.deps);
  const draft = f.draft([{}]);
  const preview = await batch.preview(draft);
  const moved = path.join(f.base, "moved-root");
  f.allocateWith({ ...f.environment, CODEXHOST_WORKTREES_DIR: moved });
  const result = await batch.launch({
    ...draft,
    revision: preview.revision,
    requestId: crypto.randomUUID(),
  });
  expect(result).toMatchObject({
    status: "result",
    targets: [{ id: "t0", status: "failed", retained: false }],
  });
  expect(JSON.stringify(result)).toMatch(/destination changed/);
  expect(git(f.repo, "branch", "--list", "feature-0")).toBe("");
  expect(existsSync(moved)).toBe(false);
  expect(existsSync(preview.targets[0]!.path)).toBe(false);
}, 60_000);

it("rejects a request ID reused for a different payload without revealing its results", async () => {
  const f = fixture();
  const batch = new WorktreeBatch(f.deps);
  const draft = f.draft([{}]);
  const preview = await batch.preview(draft);
  const params = { ...draft, revision: preview.revision, requestId: crypto.randomUUID() };
  const first = worktreeLaunchResultSchema.parse(await batch.launch(params));
  expect(first).toMatchObject({ status: "result", targets: [{ status: "started" }] });
  const changed = {
    ...params,
    targets: [{ ...params.targets[0]!, task: "unrelated task" }],
  };
  // In-process reuse and reuse after restart both refuse, and nothing new is started.
  await expect(batch.launch(changed)).rejects.toThrow(/different launch/);
  await expect(new WorktreeBatch(f.deps).launch(changed)).rejects.toThrow(/different launch/);
  await expect(
    new WorktreeBatch(f.deps).launch({ ...params, parentThreadId: "other" as never }),
  ).rejects.toThrow();
  expect(f.starts).toHaveLength(1);
  // The identical payload still replays its recorded outcome.
  expect(await new WorktreeBatch(f.deps).launch(params)).toMatchObject({
    status: "result",
    targets: [{ status: "started", threadId: "child-1" }],
  });
}, 60_000);
