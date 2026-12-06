import { execFile } from "node:child_process";
import { lstat, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runDelegationCli } from "../src/delegation-cli.js";
import {
  DELEGATION_RUNTIME_ENDPOINT_ENV,
  DELEGATION_RUNTIME_TOKEN_ENV,
} from "../src/delegation-types.js";
import { delegationWorktreeTarget, managedWorktreesRoot } from "../src/delegation-worktree.js";

const execFileAsync = promisify(execFile);
let temporary: string;
let repository: string;
let worktreeEnv: NodeJS.ProcessEnv;

async function git(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", repository, ...args]);
  return stdout.trim();
}

async function invoke(options: string[], responseStatus = 200) {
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
});
