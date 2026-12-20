import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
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
  assertWorktreeHead,
  delegationWorktreeTarget,
  startWithDelegationWorktree,
} from "../src/delegation-worktree.js";
import { DelegationControlError, type DelegationStartInput } from "../src/delegation-types.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

const cleanups: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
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
  // Never inherit a worktrees root from the machine running the tests, whatever its casing.
  const inherited = Object.entries(process.env).filter(
    ([key]) => key.toUpperCase() !== "CODEXHOST_WORKTREES_DIR",
  );
  const environment: NodeJS.ProcessEnv = {
    ...Object.fromEntries(inherited),
    CODEXHOST_DATA_DIR: path.join(base, "data"),
  };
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
  // Children do not inherit the parent's sandbox or approval limits; preview says so.
  expect(preview.execution).toBe("unattended-full-access");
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

it("reports recorded children while a later start is pending without dispatching twice", async () => {
  const f = fixture();
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const batch = new WorktreeBatch({
    ...f.deps,
    start: async (input) => {
      if (input.task === "task 1") {
        waiting.resolve();
        await release.promise;
      }
      return f.deps.start(input);
    },
  });
  const draft = f.draft([{}, {}]);
  const { revision } = await batch.preview(draft);
  const params = {
    ...draft,
    revision,
    requestId: crypto.randomUUID(),
    acknowledgedExecution: "unattended-full-access" as const,
  };
  const launch = batch.launch(params);
  try {
    await waiting.promise;
    expect(batch.launch(params)).toBe(launch);
    const lookup = batch.launch({ ...params, lookupOnly: true });
    expect(lookup).not.toBe(launch);
    await expect(lookup).resolves.toMatchObject({
      status: "result",
      targets: [{ status: "started", threadId: "child-1" }, { status: "unknown" }],
    });
    expect(f.starts).toHaveLength(1);
    await expect(batch.launch({ ...params, retireIfMissing: true })).resolves.toMatchObject({
      status: "result",
      targets: [{ status: "started" }, { status: "unknown" }],
    });
    await expect(
      batch.launch({ ...params, lookupOnly: true, revision: "0".repeat(64) }),
    ).rejects.toThrow(/different launch/);
  } finally {
    release.resolve();
    await launch;
  }
  expect(f.starts).toHaveLength(2);
}, 60_000);

it("retires an absent request before a delayed launch can start, even after restart", async () => {
  const f = fixture();
  const batch = new WorktreeBatch(f.deps);
  const draft = f.draft([{}]);
  const { revision } = await batch.preview(draft);
  const params = { ...draft, revision, requestId: crypto.randomUUID() };
  const planning = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const original = new WorktreeBatch({
    ...f.deps,
    parentCwd: async (id) => {
      planning.resolve();
      await resume.promise;
      return f.deps.parentCwd(id);
    },
  });
  const delayed = original.launch(params);
  await planning.promise;
  try {
    await expect(batch.launch({ ...params, lookupOnly: true })).resolves.toEqual({
      status: "stale",
    });
    await expect(batch.launch({ ...params, retireIfMissing: true })).resolves.toEqual({
      status: "retired",
    });
  } finally {
    resume.resolve();
    await expect(delayed).rejects.toThrow(/Cannot record this launch/);
  }
  const restarted = new WorktreeBatch(f.deps);
  await expect(restarted.launch(params)).resolves.toEqual({ status: "retired" });
  await expect(restarted.launch({ ...params, lookupOnly: true })).resolves.toEqual({
    status: "retired",
  });
  await expect(restarted.launch({ ...params, revision: "0".repeat(64) })).rejects.toThrow(
    /different launch/,
  );
  expect(f.starts).toEqual([]);
  await expect(
    restarted.launch({ ...params, requestId: crypto.randomUUID() }),
  ).resolves.toMatchObject({
    status: "result",
    targets: [{ status: "started" }],
  });
  expect(f.starts).toHaveLength(1);
}, 60_000);

it("starts each child through normal delegation, keeps independent outcomes and never replays", async () => {
  const f = fixture();
  f.fail("task 1");
  const batch = new WorktreeBatch(f.deps);
  const draft = f.draft([{ harnessId: "codex" as never }, {}]);
  const preview = await batch.preview(draft);
  const params = { ...draft, revision: preview.revision, requestId: crypto.randomUUID() };
  await expect(batch.launch({ ...params, lookupOnly: true })).resolves.toEqual({ status: "stale" });
  expect(f.recorded.size).toBe(0);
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
  const replay = worktreeLaunchResultSchema.parse(
    await restarted.launch({ ...params, lookupOnly: true }),
  );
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
  const unacknowledged = { ...draft, revision: "a".repeat(64), requestId: crypto.randomUUID() };
  // A client that never showed the children's execution policy cannot launch.
  expect(await channel.handleClientRequest(WORKTREE_LAUNCH_METHOD, unacknowledged)).toEqual({
    error: { code: -32602, message: "Invalid worktree draft" },
  });
  const params = { ...unacknowledged, acknowledgedExecution: "unattended-full-access" };
  expect(await channel.handleClientRequest(WORKTREE_LAUNCH_METHOD, params)).toEqual({
    result: { status: "stale" },
  });
  expect(preview).toHaveBeenCalledTimes(1);
  expect(launch).toHaveBeenCalledWith(params);
  const lookup = { ...params, lookupOnly: true };
  await channel.handleClientRequest(WORKTREE_LAUNCH_METHOD, lookup);
  expect(launch).toHaveBeenLastCalledWith(lookup);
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

function manifestFiles(f: ReturnType<typeof fixture>): string[] {
  const dir = path.join(f.base, "data", "worktree-batches");
  return existsSync(dir) ? readdirSync(dir).map((name) => path.join(dir, name)) : [];
}

it("keeps fixture worktrees inside the temporary folder despite an inherited worktrees root", async () => {
  const outside = path.join(tmpdir(), "codexhost-wt-batch-inherited-root");
  vi.stubEnv("CODEXHOST_WORKTREES_DIR", outside);
  const f = fixture();
  expect(
    Object.keys(f.environment).filter((key) => key.toUpperCase() === "CODEXHOST_WORKTREES_DIR"),
  ).toEqual([]);
  const preview = await new WorktreeBatch(f.deps).preview(f.draft([{}]));
  expect(preview.targets[0]!.path.startsWith(path.join(f.base, "data") + path.sep)).toBe(true);
  expect(existsSync(outside)).toBe(false);
}, 60_000);

it("records a launch before starting and rejects any changed identity after restart", async () => {
  const f = fixture();
  const draft = f.draft([{ branch: "feature/api", files: ["src/api"] }, { files: ["src/ui"] }]);
  const preview = await new WorktreeBatch(f.deps).preview(draft);
  const params = { ...draft, revision: preview.revision, requestId: crypto.randomUUID() };
  // The record exists before the first child is dispatched.
  const start = f.deps.start;
  const recordedAtStart: number[] = [];
  f.deps.start = async (input) => {
    recordedAtStart.push(manifestFiles(f).length);
    return start(input);
  };
  const first = await new WorktreeBatch(f.deps).launch(params);
  expect(first).toMatchObject({ status: "result", targets: [{ status: "started" }, {}] });
  expect(recordedAtStart).toEqual([1, 1]);
  const [a, b] = params.targets as [
    (typeof params.targets)[number],
    (typeof params.targets)[number],
  ];
  const changed: WorktreeLaunchParams[] = [
    // Same checkout folder name, different Git branch.
    { ...params, targets: [{ ...a, branch: "feature-api" }, b] },
    { ...params, targets: [{ ...a, files: ["src/other"] }, b] },
    { ...params, targets: [{ ...a, files: [] }, b] },
    { ...params, targets: [a] },
    { ...params, targets: [a, b, { ...b, id: "t2", branch: "feature-2" }] },
    { ...params, targets: [b, a] },
    { ...params, targets: [{ ...a, harnessId: "codex" as never }, b] },
    { ...params, revision: "0".repeat(64) },
  ];
  for (const reused of changed) {
    await expect(new WorktreeBatch(f.deps).launch(reused)).rejects.toThrow(/different launch/);
  }
  expect(f.starts).toHaveLength(2);
  expect(manifestFiles(f)).toHaveLength(1);
  // The unchanged request still replays.
  expect(await new WorktreeBatch(f.deps).launch(params)).toMatchObject({
    status: "result",
    targets: [{ id: "t0", branch: "feature/api", status: "started", threadId: "child-1" }, {}],
  });
}, 60_000);

it("replays recorded paths and outcomes after the worktrees root setting changed", async () => {
  const f = fixture();
  const draft = f.draft([{}, {}]);
  const preview = await new WorktreeBatch(f.deps).preview(draft);
  const params = { ...draft, revision: preview.revision, requestId: crypto.randomUUID() };
  const start = f.deps.start;
  // The second destination is taken before its start, so it fails without dispatching.
  f.deps.start = async (input) => {
    const result = await start(input);
    execFileSync("git", ["init", "-q", preview.targets[1]!.path]);
    return result;
  };
  const first = worktreeLaunchResultSchema.parse(await new WorktreeBatch(f.deps).launch(params));
  expect(first).toMatchObject({
    status: "result",
    targets: [{ status: "started" }, { status: "failed", retained: true }],
  });
  const moved = path.join(f.base, "moved-root");
  f.environment.CODEXHOST_WORKTREES_DIR = moved;
  commit(f.repo, "moved on after launch");
  const replay = worktreeLaunchResultSchema.parse(await new WorktreeBatch(f.deps).launch(params));
  expect(replay).toEqual(first);
  expect(replay).toMatchObject({
    targets: [{ path: preview.targets[0]!.path, threadId: "child-1" }, {}],
  });
  expect(existsSync(moved)).toBe(false);
  expect(f.starts).toHaveLength(1);
  // A recorded "started" without its durable child record never names a Thread.
  f.recorded.clear();
  const orphaned = await new WorktreeBatch(f.deps).launch(params);
  expect(orphaned).toMatchObject({
    status: "result",
    targets: [{ status: "unknown", retained: true }, { status: "failed" }],
  });
  if (orphaned.status === "result") expect(orphaned.targets[0]).not.toHaveProperty("threadId");
  expect(f.starts).toHaveLength(1);
}, 60_000);

it("keeps an interrupted record invisible and lets the owner close the request", async () => {
  const f = fixture();
  const batch = new WorktreeBatch(f.deps);
  const draft = f.draft([{}]);
  const { revision } = await batch.preview(draft);
  const params = { ...draft, revision, requestId: crypto.randomUUID() };
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  // Stop after file creation, before any bytes are written or the writer can clean up.
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const handle = await fs.open(...args);
    await handle.close();
    throw new Error("writer interrupted");
  });
  await expect(batch.launch(params)).rejects.toThrow(/writer interrupted/);
  const restarted = new WorktreeBatch(f.deps);
  await expect(restarted.launch({ ...params, lookupOnly: true })).resolves.toEqual({
    status: "stale",
  });
  await expect(restarted.launch({ ...params, retireIfMissing: true })).resolves.toEqual({
    status: "retired",
  });
  expect(f.starts).toEqual([]);
}, 60_000);

it("fails closed on a damaged, missing or unwritable launch record", async () => {
  const f = fixture();
  const draft = f.draft([{}]);
  const preview = await new WorktreeBatch(f.deps).preview(draft);
  const params = { ...draft, revision: preview.revision, requestId: crypto.randomUUID() };
  await new WorktreeBatch(f.deps).launch(params);
  const [file] = manifestFiles(f);
  const intact = JSON.parse(readFileSync(file!, "utf8")) as Record<string, unknown>;
  for (const damaged of [
    "{",
    "null",
    JSON.stringify({ ...intact, formatVersion: 2 }),
    JSON.stringify({ ...intact, requestId: crypto.randomUUID() }),
    JSON.stringify({ ...intact, targets: [{ id: "t0", branch: "feature-0", path: "relative" }] }),
  ]) {
    writeFileSync(file!, damaged);
    await expect(new WorktreeBatch(f.deps).launch(params)).rejects.toThrow(/unreadable/);
  }
  // A record whose plan no longer lines up with the request is refused, not reinterpreted.
  writeFileSync(
    file!,
    JSON.stringify({
      ...intact,
      targets: [{ id: "t0", branch: "feature/0", path: preview.targets[0]!.path }],
    }),
  );
  await expect(new WorktreeBatch(f.deps).launch(params)).rejects.toThrow(/different launch/);
  // Child records without their launch record cannot be attributed to this draft.
  rmSync(file!);
  await expect(new WorktreeBatch(f.deps).launch(params)).rejects.toThrow(/different launch/);
  expect(f.starts).toHaveLength(1);

  // When the record cannot be written, nothing is started.
  const g = fixture();
  mkdirSync(path.join(g.base, "data"));
  writeFileSync(path.join(g.base, "data", "worktree-batches"), "not a folder");
  const other = g.draft([{}]);
  const fresh = await new WorktreeBatch(g.deps).preview(other);
  await expect(
    new WorktreeBatch(g.deps).launch({
      ...other,
      revision: fresh.revision,
      requestId: crypto.randomUUID(),
    }),
  ).rejects.toThrow(/nothing was started/);
  expect(g.starts).toEqual([]);
  expect(git(g.repo, "branch", "--list", "feature-*")).toBe("");
}, 60_000);

it("replays a launch interrupted before its outcomes were recorded", async () => {
  const f = fixture();
  const draft = f.draft([{}, {}]);
  const preview = await new WorktreeBatch(f.deps).preview(draft);
  const params = { ...draft, revision: preview.revision, requestId: crypto.randomUUID() };
  await new WorktreeBatch(f.deps).launch(params);
  // The state a restart finds when the Host stopped mid-launch: the plan, no outcomes.
  const [file] = manifestFiles(f);
  const stored = JSON.parse(readFileSync(file!, "utf8")) as {
    targets: { id: string; branch: string; path: string; outcome?: unknown }[];
  };
  expect(stored.targets.every((target) => target.outcome !== undefined)).toBe(true);
  writeFileSync(
    file!,
    JSON.stringify({
      ...stored,
      targets: stored.targets.map(({ id, branch, path: target }) => ({ id, branch, path: target })),
    }),
  );
  f.recorded.delete(`${params.requestId}:t1`);
  const replay = worktreeLaunchResultSchema.parse(await new WorktreeBatch(f.deps).launch(params));
  expect(replay).toMatchObject({
    status: "result",
    targets: [
      { id: "t0", status: "started", threadId: "child-1", path: preview.targets[0]!.path },
      { id: "t1", status: "unknown", retained: true, path: preview.targets[1]!.path },
    ],
  });
  f.recorded.clear();
  const orphaned = await new WorktreeBatch(f.deps).launch(params);
  expect(orphaned).toMatchObject({
    status: "result",
    targets: [{ status: "unknown" }, { status: "unknown" }],
  });
  if (orphaned.status === "result")
    for (const target of orphaned.targets) expect(target).not.toHaveProperty("threadId");
  expect(f.starts).toHaveLength(2);
}, 60_000);

it("previews a destination whose parent is an ordinary file as unavailable", async () => {
  const f = fixture();
  const batch = new WorktreeBatch(f.deps);
  const draft = f.draft([{}]);
  const clean = await batch.preview(draft);
  expect(clean.targets[0]!.issues).toEqual([]);
  const bucket = path.dirname(clean.targets[0]!.path);
  mkdirSync(path.dirname(bucket), { recursive: true });
  writeFileSync(bucket, "an ordinary file where the repository folder belongs");
  const blocked = await batch.preview(draft);
  expect(blocked.targets[0]!.issues).toEqual(["unavailable"]);
  expect(blocked.revision).not.toBe(clean.revision);
  expect(
    await batch.launch({ ...draft, revision: clean.revision, requestId: crypto.randomUUID() }),
  ).toEqual({ status: "stale" });
  await expect(
    batch.launch({ ...draft, revision: blocked.revision, requestId: crypto.randomUUID() }),
  ).rejects.toThrow(/conflicts/);
  expect(f.starts).toEqual([]);
  expect(manifestFiles(f)).toEqual([]);
  expect(statSync(bucket).isFile()).toBe(true);
}, 60_000);

it("does not start a child whose checkout is not at the confirmed base", async () => {
  const f = fixture();
  const base = git(f.repo, "rev-parse", "HEAD");
  commit(f.repo, "later");
  const later = git(f.repo, "rev-parse", "HEAD");
  const checkout = path.join(f.base, "checked-out");
  git(f.repo, "worktree", "add", "-q", "-b", "at-later", checkout, later);
  await expect(assertWorktreeHead(checkout, later)).resolves.toBeUndefined();
  const mismatch = await assertWorktreeHead(checkout, base).catch((error: unknown) => error);
  expect(mismatch).toBeInstanceOf(DelegationControlError);
  expect((mismatch as DelegationControlError).details).toEqual({ childNotStarted: true });
  await expect(assertWorktreeHead(path.join(f.base, "missing"), base)).rejects.toThrow(
    /could not be read/,
  );
  // A normal start still verifies and passes.
  const ok = await startWithDelegationWorktree(
    { cwd: f.repo, branch: "verified", base, environment: f.environment },
    async (cwd) => ({ head: git(cwd!, "rev-parse", "HEAD") }),
  );
  expect(ok).toMatchObject({ head: base, worktree: { base } });

  // Through the batch: the retained checkout is reported as failed, never as possibly started.
  const draft = f.draft([{}]);
  const batch = new WorktreeBatch({
    ...f.deps,
    start: async (input) => {
      f.starts.push(input);
      throw new DelegationControlError("INVALID_ARGUMENT", "Worktree HEAD does not match", {
        childNotStarted: true,
        worktreeRetained: true,
        worktree: { path: input.expectedWorktree!.path },
      });
    },
  });
  const preview = await batch.preview(draft);
  const result = worktreeLaunchResultSchema.parse(
    await batch.launch({ ...draft, revision: preview.revision, requestId: crypto.randomUUID() }),
  );
  expect(result).toEqual({
    status: "result",
    targets: [
      {
        id: "t0",
        branch: "feature-0",
        path: preview.targets[0]!.path,
        status: "failed",
        retained: true,
        message: "Worktree HEAD does not match",
      },
    ],
  });
}, 60_000);
