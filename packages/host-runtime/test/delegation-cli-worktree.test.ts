import { execFile } from "node:child_process";
import {
  chmod,
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fsMockState = vi.hoisted(() => ({
  denyMkdirUnder: undefined as string | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const nodePath = await import("node:path");
  return {
    ...actual,
    mkdir: (async (...args: Parameters<typeof actual.mkdir>) => {
      const denyRoot = fsMockState.denyMkdirUnder;
      if (denyRoot) {
        const target = nodePath.resolve(String(args[0]));
        if (target === denyRoot || target.startsWith(`${denyRoot}${nodePath.sep}`)) {
          throw Object.assign(new Error(`EACCES: permission denied, mkdir '${target}'`), {
            code: "EACCES",
          });
        }
      }
      return actual.mkdir(...args);
    }) as typeof actual.mkdir,
  };
});

import { runDelegationCli } from "../src/delegation-cli.js";
import {
  DELEGATION_RUNTIME_ENDPOINT_ENV,
  DELEGATION_RUNTIME_TOKEN_ENV,
} from "../src/delegation-types.js";
import {
  CODEXHOST_WORKTREES_DIR_ENV,
  delegationWorktreeTarget,
  isProtectedAutoInitDirectory,
  isWorktreeContainerDirectory,
  managedWorktreesRoot,
  startWithDelegationWorktree,
  type VolumeStatInfo,
} from "../src/delegation-worktree.js";
import {
  defaultManagedWorktreesRoot,
  legacyManagedWorktreesRoot,
  worktreeStorageSettingsPath,
} from "../src/delegation-worktree-paths.js";

const execFileAsync = promisify(execFile);
let temporary: string;
let repository: string;
let worktreeEnv: NodeJS.ProcessEnv;

async function git(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", repository, ...args]);
  return stdout.trim();
}

async function invoke(options: string[], responseStatus = 200, extraEnv: NodeJS.ProcessEnv = {}) {
  const output = new PassThrough();
  const diagnosticOutput = new PassThrough();
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    if (responseStatus === 0) throw new Error("Connection closed before the response");
    const body = JSON.parse(String(init?.body));
    return new Response(
      JSON.stringify(
        responseStatus === 200
          ? {
              threadId: "child",
              deepLink: "codex://threads/child",
              harnessId: "pi",
              status: "running",
              cwd: body.cwd,
            }
          : { error: { code: "DELEGATION_FAILED", message: "Harness failed to start" } },
      ),
      { status: responseStatus },
    );
  });
  const code = await runDelegationCli({
    arguments: ["delegate", "start", "--harness", "pi", "--task", "test", ...options],
    environment: {
      ...worktreeEnv,
      ...extraEnv,
      [DELEGATION_RUNTIME_ENDPOINT_ENV]: "http://127.0.0.1:4321",
      [DELEGATION_RUNTIME_TOKEN_ENV]: "token",
    },
    output,
    diagnosticOutput,
    fetchImpl,
  });
  const result = output.read()?.toString();
  const error = diagnosticOutput.read()?.toString();
  return {
    code,
    result: result ? JSON.parse(result) : undefined,
    error: error ? JSON.parse(error).error : undefined,
    fetchImpl,
  };
}

async function worktreePath(branch: string, repo = repository): Promise<string> {
  return (await delegationWorktreeTarget(repo, branch, worktreeEnv)).path;
}

beforeEach(async () => {
  temporary = await realpath(await mkdtemp(path.join(os.tmpdir(), "delegation-worktree-")));
  worktreeEnv = { CODEXHOST_DATA_DIR: path.join(temporary, "codexhost-data") };
  repository = path.join(temporary, "repository");
  await mkdir(repository);
  await git("init", "-b", "main");
  await git("config", "user.name", "Worktree Test");
  await git("config", "user.email", "worktree@example.invalid");
  await git("config", "commit.gpgsign", "false");
  await git("config", "core.hooksPath", path.join(temporary, "no-hooks"));
  await writeFile(path.join(repository, "tracked.txt"), "baseline\n");
  await git("add", ".");
  await git("commit", "-m", "baseline");
});

afterEach(async () => {
  fsMockState.denyMkdirUnder = undefined;
  vi.restoreAllMocks();
  await rm(temporary, { recursive: true, force: true });
});

describe("delegate start --worktree", () => {
  it.each(["json", "compact"])(
    "creates an isolated cwd and adds metadata in %s",
    async (format) => {
      const base = await git("rev-parse", "HEAD");
      await writeFile(path.join(repository, "tracked.txt"), "uncommitted\n");
      const { code, result, error, fetchImpl } = await invoke([
        "--cwd",
        repository,
        "--worktree",
        "feature/review",
        "--format",
        format,
      ]);
      const expected = await worktreePath("feature-review");
      expect({ code, error }).toEqual({ code: 0, error: undefined });
      expect(result.worktree).toEqual({ path: expected, branch: "feature/review", base });
      expect(result.cwd).toBe(expected);
      expect(expected.startsWith(`${managedWorktreesRoot(worktreeEnv)}${path.sep}`)).toBe(true);
      await expect(lstat(path.join(temporary, "repository.worktrees"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({
        harnessId: "pi",
        task: "test",
        cwd: expected,
      });
      expect(result.thread ?? result.deepLink).toBe("codex://threads/child");
      expect(await git("-C", expected, "branch", "--show-current")).toBe("feature/review");
      expect(await git("branch", "--show-current")).toBe("main");
    },
  );

  it("resolves an explicit base to a commit", async () => {
    const base = await git("rev-parse", "HEAD");
    await writeFile(path.join(repository, "tracked.txt"), "second\n");
    await git("commit", "-am", "second");
    const { code, result } = await invoke([
      "--cwd",
      repository,
      "--worktree",
      "older",
      "--base",
      "HEAD~1",
    ]);
    expect(code).toBe(0);
    expect(result.worktree.base).toBe(base);
    expect(await git("rev-parse", "older")).toBe(base);
  });

  it("uses caller cwd and detached HEAD when cwd and base are omitted", async () => {
    const base = await git("rev-parse", "HEAD");
    await git("checkout", "--detach", base);
    vi.spyOn(process, "cwd").mockReturnValue(repository);
    const { code, result } = await invoke(["--worktree", "detached-child"]);
    expect(code).toBe(0);
    expect(result.worktree.base).toBe(base);
    expect(result.cwd).toBe(await worktreePath("detached-child"));
  });

  it("uses the main repository location and linked source checkout's HEAD", async () => {
    const source = await worktreePath("source");
    await mkdir(path.dirname(source), { recursive: true });
    await git("worktree", "add", "-b", "source", source);
    await writeFile(path.join(source, "tracked.txt"), "linked commit\n");
    await git("-C", source, "commit", "-am", "linked");
    const base = await git("-C", source, "rev-parse", "HEAD");
    await mkdir(path.join(source, "nested"));
    const { code, result } = await invoke([
      "--cwd",
      path.join(source, "nested"),
      "--worktree",
      "linked-child",
    ]);
    expect(code).toBe(0);
    expect(result.worktree).toEqual({
      path: await worktreePath("linked-child"),
      branch: "linked-child",
      base,
    });
  });

  it("isolates distinct repositories sharing the same basename under separate managed buckets", async () => {
    const repoA = path.join(temporary, "team-a", "app");
    const repoB = path.join(temporary, "team-b", "app");
    for (const dir of [repoA, repoB]) {
      await mkdir(dir, { recursive: true });
      await execFileAsync("git", ["-C", dir, "init", "-b", "main"]);
      await execFileAsync("git", ["-C", dir, "config", "user.name", "Worktree Test"]);
      await execFileAsync("git", ["-C", dir, "config", "user.email", "worktree@example.invalid"]);
      await execFileAsync("git", ["-C", dir, "config", "commit.gpgsign", "false"]);
      await writeFile(path.join(dir, "tracked.txt"), `${dir}\n`);
      await execFileAsync("git", ["-C", dir, "add", "."]);
      await execFileAsync("git", ["-C", dir, "commit", "-m", "init"]);
    }
    const resA = await invoke(["--cwd", repoA, "--worktree", "shared-branch"]);
    const resB = await invoke(["--cwd", repoB, "--worktree", "shared-branch"]);
    expect(resA.code).toBe(0);
    expect(resB.code).toBe(0);
    expect(resA.result.worktree.path).toBe(await worktreePath("shared-branch", repoA));
    expect(resB.result.worktree.path).toBe(await worktreePath("shared-branch", repoB));
    expect(resA.result.worktree.path).not.toBe(resB.result.worktree.path);
  });

  it("honors CODEXHOST_WORKTREES_DIR as an explicit unified override and guards its root/buckets", async () => {
    const customRoot = path.join(temporary, "custom-worktrees-root");
    const overrideEnv: NodeJS.ProcessEnv = {
      ...worktreeEnv,
      [CODEXHOST_WORKTREES_DIR_ENV]: customRoot,
    };
    expect(managedWorktreesRoot(overrideEnv)).toBe(customRoot);

    const first = await invoke(
      ["--cwd", repository, "--worktree", "override-branch"],
      200,
      overrideEnv,
    );
    expect(first.code).toBe(0);
    const target = await delegationWorktreeTarget(repository, "override-branch", overrideEnv);
    expect(target.root).toBe(customRoot);
    expect(target.hiddenRoot).toBeUndefined();
    expect(first.result.worktree.path).toBe(target.path);

    // Override root (depth 0) and repo bucket (depth 1) are guarded as containers,
    // while depth-2 linked checkout remains valid for creating sibling worktrees.
    expect(await isWorktreeContainerDirectory(customRoot, overrideEnv)).toBe(true);
    expect(await isWorktreeContainerDirectory(target.parent, overrideEnv)).toBe(true);
    expect(await isProtectedAutoInitDirectory(customRoot, overrideEnv)).toBe(true);
    expect(await isProtectedAutoInitDirectory(target.parent, overrideEnv)).toBe(true);
    expect(await isWorktreeContainerDirectory(target.path, overrideEnv)).toBe(false);

    const sibling = await invoke(
      ["--cwd", target.path, "--worktree", "override-sibling"],
      200,
      overrideEnv,
    );
    expect(sibling.code).toBe(0);
    expect(path.dirname(sibling.result.worktree.path as string)).toBe(target.parent);

    // Unwritable explicit override fails preflight BEFORE writing an initial commit into an unborn repo and never falls back.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const roExplicitRoot = path.join(temporary, "ro-explicit-worktrees");
      const unbornRepo = path.join(temporary, "unborn-explicit");
      await mkdir(roExplicitRoot, { recursive: true });
      await mkdir(unbornRepo, { recursive: true });
      await execFileAsync("git", ["-C", unbornRepo, "init", "-q"]);
      await chmod(roExplicitRoot, 0o555);
      try {
        await expect(
          startWithDelegationWorktree(
            {
              cwd: unbornRepo,
              branch: "should-not-commit",
              autoInitGit: true,
              environment: {
                ...worktreeEnv,
                [CODEXHOST_WORKTREES_DIR_ENV]: roExplicitRoot,
              },
            },
            async (wtCwd) => ({ cwd: wtCwd }),
          ),
        ).rejects.toThrow(/not writable/i);
        const commits = (
          await execFileAsync("git", ["-C", unbornRepo, "rev-list", "--all", "--max-count=1"])
        ).stdout.trim();
        expect(commits).toBe("");
        await expect(lstat(managedWorktreesRoot(worktreeEnv))).rejects.toMatchObject({
          code: "ENOENT",
        });
      } finally {
        await chmod(roExplicitRoot, 0o755);
      }
    }

    // Even when `access(W_OK | X_OK)` succeeds (e.g. Windows ACL denial), preflight's directory write probe
    // must reject BEFORE creating an initial commit in an unborn repo and must never fall back.
    const aclExplicitRoot = path.join(temporary, "acl-explicit-worktrees");
    const aclUnbornRepo = path.join(temporary, "unborn-acl-explicit");
    await mkdir(aclExplicitRoot, { recursive: true });
    await mkdir(aclUnbornRepo, { recursive: true });
    await execFileAsync("git", ["-C", aclUnbornRepo, "init", "-q"]);
    fsMockState.denyMkdirUnder = path.resolve(aclExplicitRoot);
    try {
      await expect(
        startWithDelegationWorktree(
          {
            cwd: aclUnbornRepo,
            branch: "should-not-commit-acl",
            autoInitGit: true,
            environment: {
              ...worktreeEnv,
              [CODEXHOST_WORKTREES_DIR_ENV]: aclExplicitRoot,
            },
          },
          async (wtCwd) => ({ cwd: wtCwd }),
        ),
      ).rejects.toThrow(/not writable/i);
      const commits = (
        await execFileAsync("git", ["-C", aclUnbornRepo, "rev-list", "--all", "--max-count=1"])
      ).stdout.trim();
      expect(commits).toBe("");
      await expect(lstat(managedWorktreesRoot(worktreeEnv))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      fsMockState.denyMkdirUnder = undefined;
    }
  });

  it("routes cross-volume repos to a per-volume hidden pool with parent and data-dir fallbacks, reusing container guards", async () => {
    const extVol = path.join(temporary, "ext-vol");
    const extProjects = path.join(extVol, "projects");
    const extRepo = path.join(extProjects, "app");
    await mkdir(extRepo, { recursive: true });
    await execFileAsync("git", ["-C", extRepo, "init", "-b", "main"]);
    await execFileAsync("git", ["-C", extRepo, "config", "user.name", "Worktree Test"]);
    await execFileAsync("git", ["-C", extRepo, "config", "user.email", "worktree@example.invalid"]);
    await execFileAsync("git", ["-C", extRepo, "config", "commit.gpgsign", "false"]);
    await writeFile(path.join(extRepo, "tracked.txt"), "ext\n");
    await execFileAsync("git", ["-C", extRepo, "add", "."]);
    await execFileAsync("git", ["-C", extRepo, "commit", "-m", "init"]);

    const isOnExtVol = (dir: string): boolean =>
      dir === extVol || dir.startsWith(`${extVol}${path.sep}`);
    const crossVolStat = async (dir: string): Promise<VolumeStatInfo | undefined> => {
      const info = await lstat(dir).catch(() => undefined);
      if (!info) return undefined;
      return { dev: isOnExtVol(dir) ? 202n : 101n, mode: 0o040755 };
    };

    // 1. Cross-volume with writable volume root -> <extVol>/.codexhost-worktrees/<bucket>/<branch>.
    const volTarget = await delegationWorktreeTarget(extRepo, "feat-vol", worktreeEnv, {
      statDir: crossVolStat,
      isWritable: async () => true,
    });
    expect(volTarget.root).toBe(path.join(extVol, ".codexhost-worktrees"));
    expect(volTarget.hiddenRoot).toBe(path.join(extVol, ".codexhost-worktrees"));

    // 2. Explicit CODEXHOST_WORKTREES_DIR overrides cross-volume routing without fallback.
    const explicitRoot = path.join(temporary, "explicit-wt");
    const explicitTarget = await delegationWorktreeTarget(
      extRepo,
      "feat-vol",
      { ...worktreeEnv, [CODEXHOST_WORKTREES_DIR_ENV]: explicitRoot },
      { statDir: crossVolStat, isWritable: async () => true },
    );
    expect(explicitTarget.root).toBe(explicitRoot);
    expect(explicitTarget.hiddenRoot).toBeUndefined();

    // 3. Volume root unwritable, project parent writable -> <extProjects>/.codexhost-worktrees/<bucket>/<branch>.
    const parentFallback = await delegationWorktreeTarget(extRepo, "feat-parent", worktreeEnv, {
      statDir: crossVolStat,
      isWritable: async (candidate) =>
        !candidate.startsWith(path.join(extVol, ".codexhost-worktrees")),
    });
    expect(parentFallback.root).toBe(path.join(extProjects, ".codexhost-worktrees"));
    expect(parentFallback.hiddenRoot).toBe(path.join(extProjects, ".codexhost-worktrees"));

    // 4. Both volume root and project parent unwritable -> final fallback to <codexhost-data-dir>/worktrees.
    const dataFallback = await delegationWorktreeTarget(extRepo, "feat-data", worktreeEnv, {
      statDir: crossVolStat,
      isWritable: async () => false,
    });
    expect(dataFallback.root).toBe(managedWorktreesRoot(worktreeEnv));
    expect(dataFallback.hiddenRoot).toBeUndefined();

    // 5. Source repo located directly at volume mount root -> never place worktree inside the repo itself.
    const atMountTarget = await delegationWorktreeTarget(extVol, "feat-mount", worktreeEnv, {
      statDir: crossVolStat,
      isWritable: async () => true,
    });
    expect(atMountTarget.root).toBe(managedWorktreesRoot(worktreeEnv));

    // 6. Sticky shared temp mount (e.g. Linux /tmp tmpfs) -> skips volume-root pool.
    if (process.platform !== "win32") {
      const stickyStat = async (dir: string): Promise<VolumeStatInfo | undefined> => {
        const info = await lstat(dir).catch(() => undefined);
        if (!info) return undefined;
        return {
          dev: isOnExtVol(dir) ? 202n : 101n,
          mode: dir === extVol ? 0o041777 : 0o040755,
        };
      };
      const stickyTarget = await delegationWorktreeTarget(extRepo, "feat-sticky", worktreeEnv, {
        statDir: stickyStat,
        isWritable: async () => true,
      });
      expect(stickyTarget.root).toBe(path.join(extProjects, ".codexhost-worktrees"));
    }

    // 6b. Real OS permission fallback without mocking isWritable (POSIX non-root).
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      await chmod(extVol, 0o555);
      try {
        const roVolTarget = await delegationWorktreeTarget(extRepo, "feat-ro-vol", worktreeEnv, {
          statDir: crossVolStat,
        });
        expect(roVolTarget.root).toBe(path.join(extProjects, ".codexhost-worktrees"));

        await chmod(extProjects, 0o555);
        try {
          const roBothTarget = await delegationWorktreeTarget(
            extRepo,
            "feat-ro-both",
            worktreeEnv,
            { statDir: crossVolStat },
          );
          expect(roBothTarget.root).toBe(managedWorktreesRoot(worktreeEnv));
        } finally {
          await chmod(extProjects, 0o755);
        }
      } finally {
        await chmod(extVol, 0o755);
      }
    }

    // 7. Container and auto-init guards cover both cross-volume pool layouts while allowing depth-2 linked checkouts.
    for (const poolTarget of [volTarget, parentFallback]) {
      await mkdir(poolTarget.parent, { recursive: true });
      await execFileAsync("git", [
        "-C",
        extRepo,
        "worktree",
        "add",
        "-q",
        "-b",
        path.basename(poolTarget.path),
        poolTarget.path,
      ]);
      const stray = path.join(poolTarget.parent, "stray-empty");
      await mkdir(stray, { recursive: true });

      expect(await isWorktreeContainerDirectory(poolTarget.root, worktreeEnv)).toBe(true);
      expect(await isWorktreeContainerDirectory(poolTarget.parent, worktreeEnv)).toBe(true);
      expect(await isProtectedAutoInitDirectory(poolTarget.root, worktreeEnv)).toBe(true);
      expect(await isProtectedAutoInitDirectory(poolTarget.parent, worktreeEnv)).toBe(true);
      expect(await isProtectedAutoInitDirectory(stray, worktreeEnv)).toBe(true);
      expect(await isWorktreeContainerDirectory(poolTarget.path, worktreeEnv)).toBe(false);
    }

    // 8. Symlinked candidates pointing inside the source repo are skipped; symlinked volume pools protect their realpath roots/buckets.
    if (process.platform !== "win32") {
      // 8a. Symlinked `<extVol>/.codexhost/worktrees -> <extVol>/pool` must protect `<extVol>/pool` and its bucket while allowing depth-2 linked checkouts.
      const symVol = path.join(temporary, "sym-ext-vol");
      const symPoolReal = path.join(symVol, "pool");
      await mkdir(path.join(symVol, ".codexhost"), { recursive: true });
      await mkdir(symPoolReal, { recursive: true });
      await symlink(symPoolReal, path.join(symVol, ".codexhost", "worktrees"));
      const symVolStat = async (dir: string): Promise<VolumeStatInfo | undefined> => {
        const info = await lstat(dir).catch(() => undefined);
        if (!info) return undefined;
        const onSymVol = dir === symVol || dir.startsWith(`${symVol}${path.sep}`);
        return { dev: onSymVol ? 303n : 101n, mode: 0o040755 };
      };
      const symBucket = path.join(symPoolReal, "app-bucket");
      const symCheckout = path.join(symBucket, "linked-leaf");
      const symStray = path.join(symBucket, "stray-dir");
      await mkdir(symBucket, { recursive: true });
      await execFileAsync("git", [
        "-C",
        extRepo,
        "worktree",
        "add",
        "-q",
        "-b",
        "sym-leaf",
        symCheckout,
      ]);
      await mkdir(symStray, { recursive: true });

      expect(
        await isWorktreeContainerDirectory(symPoolReal, worktreeEnv, { statDir: symVolStat }),
      ).toBe(true);
      expect(
        await isWorktreeContainerDirectory(symBucket, worktreeEnv, { statDir: symVolStat }),
      ).toBe(true);
      expect(
        await isProtectedAutoInitDirectory(symPoolReal, worktreeEnv, { statDir: symVolStat }),
      ).toBe(true);
      expect(
        await isProtectedAutoInitDirectory(symStray, worktreeEnv, { statDir: symVolStat }),
      ).toBe(true);
      expect(
        await isWorktreeContainerDirectory(symCheckout, worktreeEnv, { statDir: symVolStat }),
      ).toBe(false);

      // 8b. Symlinked volume/parent candidates pointing inside the source repo must be skipped.
      const escapeVol = path.join(temporary, "escape-vol");
      const escapeProjects = path.join(escapeVol, "projects");
      const escapeRepo = path.join(escapeProjects, "app");
      const insideRepoTarget = path.join(escapeRepo, "trapped");
      await mkdir(insideRepoTarget, { recursive: true });
      await symlink(insideRepoTarget, path.join(escapeVol, ".codexhost-worktrees"));
      const escapeStat = async (dir: string): Promise<VolumeStatInfo | undefined> => {
        const info = await lstat(dir).catch(() => undefined);
        if (!info) return undefined;
        const onEscapeVol = dir === escapeVol || dir.startsWith(`${escapeVol}${path.sep}`);
        return { dev: onEscapeVol ? 404n : 101n, mode: 0o040755 };
      };
      const skippedVol = await delegationWorktreeTarget(escapeRepo, "feat-escape", worktreeEnv, {
        statDir: escapeStat,
        isWritable: async () => true,
      });
      expect(skippedVol.root).toBe(path.join(escapeProjects, ".codexhost-worktrees"));

      // If parent bucket is also symlinked inside the repo, skip it and fall back to default data dir.
      await mkdir(skippedVol.root, { recursive: true });
      await symlink(insideRepoTarget, skippedVol.parent);
      const skippedBoth = await delegationWorktreeTarget(escapeRepo, "feat-escape", worktreeEnv, {
        statDir: escapeStat,
        isWritable: async () => true,
      });
      expect(skippedBoth.root).toBe(managedWorktreesRoot(worktreeEnv));

      // 8c. POSIX directories with backslashes in their names must not be split as Windows separators.
      const backslashRepo = path.join(temporary, "team\\.codexhost\\worktrees");
      await mkdir(backslashRepo, { recursive: true });
      expect(await isWorktreeContainerDirectory(backslashRepo, worktreeEnv)).toBe(false);
      expect(await isProtectedAutoInitDirectory(backslashRepo, worktreeEnv)).toBe(false);
    }
  });

  it("allows creating a sibling worktree from a valid linked checkout whose branch ends with .worktrees", async () => {
    const first = await invoke(["--cwd", repository, "--worktree", "review.worktrees"]);
    expect(first.code).toBe(0);
    const linkedCheckout = first.result.worktree.path as string;
    expect(path.basename(linkedCheckout)).toBe("review.worktrees");

    const sibling = await invoke(["--cwd", linkedCheckout, "--worktree", "next"]);
    expect(sibling.code).toBe(0);
    expect(sibling.result.worktree.path).toBe(await worktreePath("next"));
    expect(path.dirname(sibling.result.worktree.path as string)).toBe(path.dirname(linkedCheckout));
  });

  it("allows a --separate-git-dir repo with its own nested worktree while rejecting foreign nested worktrees", async () => {
    const sepRepo = path.join(temporary, "separate-git-repo");
    const sepGitDir = path.join(temporary, "separate-git-meta");
    await mkdir(sepRepo, { recursive: true });
    await execFileAsync("git", ["init", "-b", "main", "--separate-git-dir", sepGitDir, sepRepo]);
    await execFileAsync("git", ["-C", sepRepo, "config", "user.name", "Worktree Test"]);
    await execFileAsync("git", ["-C", sepRepo, "config", "user.email", "worktree@example.invalid"]);
    await execFileAsync("git", ["-C", sepRepo, "config", "commit.gpgsign", "false"]);
    await writeFile(path.join(sepRepo, "README.md"), "separate\n");
    await execFileAsync("git", ["-C", sepRepo, "add", "."]);
    await execFileAsync("git", ["-C", sepRepo, "commit", "-m", "init"]);

    const ownNested = path.join(sepRepo, "own-linked");
    await execFileAsync("git", ["-C", sepRepo, "worktree", "add", "-b", "own-linked", ownNested]);
    const allowed = await invoke(["--cwd", sepRepo, "--worktree", "sep-child"]);
    expect(allowed.code).toBe(0);
    expect(allowed.result.worktree.path).toBe(await worktreePath("sep-child", sepGitDir));

    const foreignNested = path.join(sepRepo, "foreign-linked");
    await git("worktree", "add", "-b", "foreign-linked", foreignNested);
    const rejected = await invoke(["--cwd", sepRepo, "--worktree", "sep-blocked"]);
    expect(rejected.code).toBe(1);
    expect(rejected.error.message).toContain("worktree container directory");
  });

  it("rejects creating a nested worktree from a polluted *.worktrees container", async () => {
    const container = path.join(temporary, "repository.worktrees");
    await mkdir(container, { recursive: true });
    await execFileAsync("git", ["-C", container, "init", "-b", "main"]);
    await execFileAsync("git", ["-C", container, "config", "user.name", "Worktree Test"]);
    await execFileAsync("git", [
      "-C",
      container,
      "config",
      "user.email",
      "worktree@example.invalid",
    ]);
    await execFileAsync("git", ["-C", container, "config", "commit.gpgsign", "false"]);
    await execFileAsync("git", ["-C", container, "commit", "--allow-empty", "-m", "polluted"]);
    const { code, error, fetchImpl } = await invoke(["--cwd", container, "--worktree", "nested"]);
    expect(code).toBe(1);
    expect(error.message).toContain("worktree container directory");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects an existing branch without overwriting it", async () => {
    const base = await git("rev-parse", "HEAD");
    await git("branch", "existing");
    const { code, error, fetchImpl } = await invoke([
      "--cwd",
      repository,
      "--worktree",
      "existing",
    ]);
    expect(code).toBe(1);
    expect(error.message).toContain("branch already exists");
    expect(await git("rev-parse", "existing")).toBe(base);
    await expect(readFile(path.join(await worktreePath("existing"), ".git"))).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects an existing sanitized directory without touching its contents", async () => {
    const existingTarget = await worktreePath("feature-review");
    await mkdir(existingTarget, { recursive: true });
    const marker = path.join(existingTarget, "keep.txt");
    await writeFile(marker, "keep");
    const { code, error, fetchImpl } = await invoke([
      "--cwd",
      repository,
      "--worktree",
      "feature/review",
    ]);
    expect(code).toBe(1);
    expect(error.message).toContain("directory already exists");
    expect(await readFile(marker, "utf8")).toBe("keep");
    expect(await git("branch", "--list", "feature/review")).toBe("");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "rejects a merge/unmerged index (remove MERGE_HEAD=%s)",
    async (indexOnly) => {
      await git("checkout", "-b", "other");
      await writeFile(path.join(repository, "tracked.txt"), "other\n");
      await git("commit", "-am", "other");
      await git("checkout", "main");
      await writeFile(path.join(repository, "tracked.txt"), "main\n");
      await git("commit", "-am", "main");
      await expect(git("merge", "other")).rejects.toThrow();
      if (indexOnly)
        await rm(
          await git("rev-parse", "--git-path", "MERGE_HEAD").then((p) =>
            path.resolve(repository, p),
          ),
        );
      const { code, error, fetchImpl } = await invoke(["--cwd", repository, "--worktree", "child"]);
      expect(code).toBe(1);
      expect(error.message).toContain(indexOnly ? "unmerged index" : "in-progress merge");
      expect(await git("branch", "--list", "child")).toBe("");
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it.each(["rebase-merge", "rebase-apply"])("rejects %s in a linked checkout", async (state) => {
    const source = await worktreePath("source");
    await mkdir(path.dirname(source), { recursive: true });
    await git("worktree", "add", "-b", "source", source);
    const statePath = await git(
      "-C",
      source,
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      state,
    );
    await mkdir(statePath);
    const { code, error, fetchImpl } = await invoke(["--cwd", source, "--worktree", "child"]);
    expect(code).toBe(1);
    expect(error.message).toContain(state);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a non-Git cwd", async () => {
    const { code, error, fetchImpl } = await invoke(["--cwd", temporary, "--worktree", "child"]);
    expect(code).toBe(1);
    expect(error.message).toContain("not a Git working tree");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["no-such-ref", "--all"])(
    "rejects unresolved base %s before creating artifacts",
    async (base) => {
      const { code, error, fetchImpl } = await invoke([
        "--cwd",
        repository,
        "--worktree",
        "child",
        `--base=${base}`,
      ]);
      expect(code).toBe(1);
      expect(error.message).toContain("Cannot resolve worktree base");
      expect(await git("branch", "--list", "child")).toBe("");
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it.each(["../escape", "-branch", "HEAD"])("rejects invalid branch %s", async (branch) => {
    const { code, error, fetchImpl } = await invoke(["--cwd", repository, `--worktree=${branch}`]);
    expect(code).toBe(1);
    expect(error.message).toContain("Invalid worktree branch");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects --base without --worktree", async () => {
    const { code, error, fetchImpl } = await invoke(["--base", "HEAD"]);
    expect(code).toBe(1);
    expect(error.message).toBe("--base requires --worktree");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("validates local options before creating a branch", async () => {
    const { code, error, fetchImpl } = await invoke([
      "--cwd",
      repository,
      "--worktree",
      "child",
      "--watch",
      "true",
      "--watch-timeout-ms",
      "invalid",
    ]);
    expect(code).toBe(1);
    expect(error.message).toContain("--watch-timeout-ms");
    expect(await git("branch", "--list", "child")).toBe("");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    { responseStatus: 500, errorCode: "DELEGATION_FAILED" },
    { responseStatus: 0, errorCode: "RUNTIME_UNREACHABLE" },
  ])(
    "reports retained worktree/branch on Runtime failure ($errorCode)",
    async ({ responseStatus, errorCode }) => {
      const { code, result, error } = await invoke(
        ["--cwd", repository, "--worktree", "child"],
        responseStatus,
      );
      const expectedChild = await worktreePath("child");
      expect(code).toBe(1);
      expect(result).toBeUndefined();
      expect(error.code).toBe(errorCode);
      expect(error.details.worktreeRetained).toBe(true);
      expect(error.details.worktree).toEqual({
        path: expectedChild,
        branch: "child",
        base: await git("rev-parse", "HEAD"),
      });
      expect(error.message).toContain(expectedChild);
    },
  );

  it("rolls back its reserved empty directory if branch creation fails", async () => {
    await git("branch", "topic/nested");
    const { code, error, fetchImpl } = await invoke(["--cwd", repository, "--worktree", "topic"]);
    expect(code).toBe(1);
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toContain("Cannot create worktree branch 'topic'");
    expect(error.details?.worktreeRetained).not.toBe(true);
    await expect(mkdir(await worktreePath("topic"))).resolves.toBeUndefined();
    expect(await git("branch", "--list", "topic")).toBe("");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports a branch left behind when checkout fails", async () => {
    await writeFile(path.join(repository, ".gitattributes"), "tracked.txt filter=broken\n");
    await git("add", ".gitattributes");
    await git("commit", "-m", "filter attribute");
    await git("config", "filter.broken.smudge", "git --invalid-delegation-test-filter");
    await git("config", "filter.broken.required", "true");
    const base = await git("rev-parse", "HEAD");
    const { code, error, fetchImpl } = await invoke([
      "--cwd",
      repository,
      "--worktree",
      "checkout-fails",
    ]);
    expect(code).toBe(1);
    expect(error.details.worktreeRetained).toBe(true);
    expect(error.details.worktree).toEqual({
      path: await worktreePath("checkout-fails"),
      branch: "checkout-fails",
      base,
    });
    expect(await git("rev-parse", "checkout-fails")).toBe(base);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not execute checkout hooks", async () => {
    const hooks = path.join(temporary, "hooks");
    await mkdir(hooks);
    await writeFile(
      path.join(hooks, "post-checkout"),
      '#!/bin/sh\nprintf hook > "$PWD/post-checkout-ran"\n',
      { mode: 0o755 },
    );
    await git("config", "core.hooksPath", hooks);
    const { code } = await invoke(["--cwd", repository, "--worktree", "no-hooks"]);
    expect(code).toBe(0);
    await expect(
      readFile(path.join(await worktreePath("no-hooks"), "post-checkout-ran")),
    ).rejects.toThrow();
  });

  it("leaves ordinary non-Git delegation unchanged without --worktree", async () => {
    const { code, result } = await invoke(["--cwd", temporary]);
    expect(code).toBe(0);
    expect(result.cwd).toBe(temporary);
    expect(result).not.toHaveProperty("worktree");
  });

  it("defaults to ${dataDir}-worktrees, honors persisted worktree-storage-v1.json priority, and still protects legacy pools", async () => {
    expect(defaultManagedWorktreesRoot(worktreeEnv)).toBe(
      `${worktreeEnv.CODEXHOST_DATA_DIR}-worktrees`,
    );
    expect(managedWorktreesRoot(worktreeEnv)).toBe(`${worktreeEnv.CODEXHOST_DATA_DIR}-worktrees`);
    expect(defaultManagedWorktreesRoot({})).toBe(path.join(os.homedir(), ".codexhost-worktrees"));

    const customPersisted = path.join(temporary, "persisted-wt-root");
    await mkdir(worktreeEnv.CODEXHOST_DATA_DIR!, { recursive: true });
    await writeFile(
      worktreeStorageSettingsPath(worktreeEnv),
      JSON.stringify({ version: 1, worktreesDir: customPersisted }),
    );
    expect(managedWorktreesRoot(worktreeEnv)).toBe(customPersisted);

    const extVol = path.join(temporary, "persisted-ext-vol");
    const extRepo = path.join(extVol, "projects", "repo");
    await mkdir(extRepo, { recursive: true });
    const crossVolStat = async (dir: string): Promise<VolumeStatInfo | undefined> => {
      const info = await lstat(dir).catch(() => undefined);
      if (!info) return undefined;
      return { dev: dir === extVol || dir.startsWith(`${extVol}${path.sep}`) ? 505n : 101n };
    };

    // Persisted custom dir unifies cross-volume targets.
    const persistedTarget = await delegationWorktreeTarget(extRepo, "feat-persisted", worktreeEnv, {
      statDir: crossVolStat,
      isWritable: async () => true,
    });
    expect(persistedTarget.root).toBe(customPersisted);

    // Explicit CODEXHOST_WORKTREES_DIR still beats persisted setting.
    const envOverride = path.join(temporary, "env-wins-root");
    const envTarget = await delegationWorktreeTarget(
      extRepo,
      "feat-env",
      { ...worktreeEnv, [CODEXHOST_WORKTREES_DIR_ENV]: envOverride },
      { statDir: crossVolStat, isWritable: async () => true },
    );
    expect(envTarget.root).toBe(envOverride);

    // Legacy <dataDir>/worktrees and <volumeRoot>/.codexhost/worktrees remain protected against nesting/auto-init.
    const legacySameVol = legacyManagedWorktreesRoot(worktreeEnv);
    const legacySameVolBucket = path.join(legacySameVol, "app-deadbeef1234");
    const legacyCrossVol = path.join(extVol, ".codexhost", "worktrees");
    const legacyCrossVolBucket = path.join(legacyCrossVol, "app-deadbeef1234");
    await mkdir(legacySameVolBucket, { recursive: true });
    await mkdir(legacyCrossVolBucket, { recursive: true });

    expect(await isWorktreeContainerDirectory(legacySameVol, worktreeEnv)).toBe(true);
    expect(await isWorktreeContainerDirectory(legacySameVolBucket, worktreeEnv)).toBe(true);
    expect(await isProtectedAutoInitDirectory(legacySameVol, worktreeEnv)).toBe(true);
    expect(await isProtectedAutoInitDirectory(legacySameVolBucket, worktreeEnv)).toBe(true);
    expect(await isWorktreeContainerDirectory(legacyCrossVol, worktreeEnv)).toBe(true);
    expect(await isWorktreeContainerDirectory(legacyCrossVolBucket, worktreeEnv)).toBe(true);
    expect(await isProtectedAutoInitDirectory(legacyCrossVol, worktreeEnv)).toBe(true);
    expect(await isProtectedAutoInitDirectory(legacyCrossVolBucket, worktreeEnv)).toBe(true);
    expect(await isWorktreeContainerDirectory(customPersisted, worktreeEnv)).toBe(true);
    expect(await isProtectedAutoInitDirectory(customPersisted, worktreeEnv)).toBe(true);
  });
});
