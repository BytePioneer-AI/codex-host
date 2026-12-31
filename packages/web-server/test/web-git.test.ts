import assert from "node:assert/strict";
import childProcess, { execFile } from "node:child_process";
import fs, { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  WEB_GIT_ERROR_CODES,
  WEB_GIT_METHODS,
  webGitBranchesResultSchema,
  webGitCheckoutResultSchema,
  webGitCommitFilesResultSchema,
  webGitCommitResultSchema,
  webGitDiffResultSchema,
  webGitLogResultSchema,
  webGitOkResultSchema,
  webGitReposResultSchema,
  webGitStashListResultSchema,
  webGitStatusResultSchema,
  webGitSyncResultSchema,
} from "@codexhost/shared-contracts";
import { DataDir } from "../src/store.ts";
import { RpcRegistry } from "../src/transport.ts";
import {
  disabledReadHooksPath,
  gitCommand,
  gitHostPath,
  isGitExitCode,
} from "../src/web-git-command.ts";
import { WebGit } from "../src/web-git.ts";

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  return stdout.trim();
}

async function initTempRepo(prefix = "ch-web-git-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Test Author"]);
  await runGit(dir, ["config", "user.email", "test@example.com"]);
  await runGit(dir, ["config", "core.autocrlf", "false"]);
  return dir;
}

function createHarness(
  roots: Record<string, string>,
  options?: ConstructorParameters<typeof WebGit>[1],
) {
  const rpc = new RpcRegistry();
  const git = new WebGit(
    {
      fileWorkspaceRoot: (id) => roots[id],
      ensureLocalWorkspaceRoot: async (id) => roots[id],
    },
    options,
  );
  git.register(rpc);
  const call = async (method: string, args: Record<string, unknown>) =>
    rpc.dispatch(method, { args });
  return { rpc, git, call };
}

test("non-git directory returns isGitRepo: false without throwing, and rejects write operations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ch-web-git-nonrepo-"));
  try {
    const { call } = createHarness({ s1: dir });
    const statusRes = await call(WEB_GIT_METHODS.status, { sessionId: "s1" });
    assert.equal(statusRes.ok, true);
    const status = webGitStatusResultSchema.parse(statusRes.value);
    assert.equal(status.isGitRepo, false);
    assert.equal(status.canWrite, false);
    assert.deepEqual(status.staged, []);
    assert.deepEqual(status.unstaged, []);
    assert.deepEqual(status.conflicted, []);
    assert.deepEqual(status.stagedTotals, { additions: 0, deletions: 0 });
    assert.deepEqual(status.unstagedTotals, { additions: 0, deletions: 0 });

    const stageRes = await call(WEB_GIT_METHODS.stage, { sessionId: "s1", all: true });
    assert.equal(stageRes.ok, false);
    assert.equal(stageRes.error.code, WEB_GIT_ERROR_CODES.notRepo);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("status distinguishes staged, unstaged, untracked (with Unicode/spaces) and computes numstat totals", async () => {
  const repo = await initTempRepo();
  try {
    await writeFile(join(repo, "alpha.txt"), "line1\nline2\nline3\n", "utf8");
    await writeFile(join(repo, "beta.txt"), "one\ntwo\n", "utf8");
    await runGit(repo, ["add", "-A"]);
    await runGit(repo, ["commit", "-m", "initial commit"]);

    // Modify and stage alpha.txt (+2 -1)
    await writeFile(join(repo, "alpha.txt"), "line1\nchanged\nadded\nline3\n", "utf8");
    await runGit(repo, ["add", "alpha.txt"]);

    // Modify beta.txt unstaged (+1 -0)
    await writeFile(join(repo, "beta.txt"), "one\ntwo\nthree\n", "utf8");

    // Add untracked file with Chinese characters and spaces
    await mkdir(join(repo, "目录 空间"), { recursive: true });
    const unicodeRel = "目录 空间/中文 文件.txt";
    await writeFile(join(repo, unicodeRel), "你好世界\n第二行\n", "utf8");

    const { git, call } = createHarness({ s1: repo });
    // Also exercise in-flight status deduplication on concurrent calls.
    const [concurrentA, concurrentB] = await Promise.all([git.status("s1"), git.status("s1")]);
    assert.equal(concurrentA, concurrentB);

    // Also verify wrapped `{ request: ... }` Typert envelope compatibility.
    const res = await call(WEB_GIT_METHODS.status, { request: { sessionId: "s1" } });
    assert.equal(res.ok, true);
    const status = webGitStatusResultSchema.parse(res.value);
    assert.equal(status.isGitRepo, true);
    assert.equal(status.canWrite, true);
    assert.equal(status.branch, "main");
    assert.equal(status.detached, false);

    assert.equal(status.staged.length, 1);
    assert.equal(status.staged[0]?.path, "alpha.txt");
    assert.equal(status.staged[0]?.status, "modified");
    assert.equal(status.staged[0]?.additions, 2);
    assert.equal(status.staged[0]?.deletions, 1);
    assert.deepEqual(status.stagedTotals, { additions: 2, deletions: 1 });

    const betaEntry = status.unstaged.find((f) => f.path === "beta.txt");
    assert.ok(betaEntry);
    assert.equal(betaEntry.status, "modified");
    assert.equal(betaEntry.additions, 1);
    assert.equal(betaEntry.deletions, 0);

    const unicodeEntry = status.unstaged.find((f) => f.path === unicodeRel);
    assert.ok(unicodeEntry);
    assert.equal(unicodeEntry.status, "untracked");
    assert.deepEqual(status.unstagedTotals, { additions: 1, deletions: 0 });
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("diff supports staged, unstaged (including untracked), commit (including root), binary, and tooLarge/force", async () => {
  const repo = await initTempRepo();
  try {
    await writeFile(join(repo, "root.txt"), "hello\nworld\n", "utf8");
    await runGit(repo, ["add", "root.txt"]);
    await runGit(repo, ["commit", "-m", "root commit"]);
    const rootSha = await runGit(repo, ["rev-parse", "HEAD"]);

    // Staged change
    await writeFile(join(repo, "root.txt"), "hello\nmodified\nworld\n", "utf8");
    await runGit(repo, ["add", "root.txt"]);

    // Unstaged change on top of staged
    await writeFile(join(repo, "root.txt"), "hello\nmodified\nworld\nextra\n", "utf8");

    // Untracked text file
    await writeFile(join(repo, "new-file.txt"), "first line\nsecond line\n", "utf8");

    // Untracked binary file
    await writeFile(
      join(repo, "image.bin"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
    );

    // Large untracked file (> 2000 lines)
    const largeLines = Array.from({ length: 2205 }, (_, i) => `line-${i + 1}`).join("\n") + "\n";
    await writeFile(join(repo, "large.txt"), largeLines, "utf8");

    const { call } = createHarness({ s1: repo });

    // 1. Root commit diff
    const rootDiffRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "root.txt",
      scope: "commit",
      commitSha: rootSha,
    });
    assert.equal(rootDiffRes.ok, true);
    const rootDiff = webGitDiffResultSchema.parse(rootDiffRes.value);
    assert.equal(rootDiff.status, "added");
    assert.equal(rootDiff.binary, false);
    assert.equal(rootDiff.tooLarge, false);
    assert.equal(rootDiff.additions, 2);
    assert.equal(rootDiff.deletions, 0);
    assert.match(rootDiff.patch, /\+hello/);
    assert.equal(rootDiff.oldContent, "");
    assert.equal(rootDiff.newContent, "hello\nworld\n");

    // 2. Staged diff
    const stagedDiffRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "root.txt",
      scope: "staged",
    });
    assert.equal(stagedDiffRes.ok, true);
    const stagedDiff = webGitDiffResultSchema.parse(stagedDiffRes.value);
    assert.equal(stagedDiff.status, "modified");
    assert.equal(stagedDiff.additions, 1);
    assert.match(stagedDiff.patch, /\+modified/);
    assert.equal(stagedDiff.oldContent, "hello\nworld\n");
    assert.equal(stagedDiff.newContent, "hello\nmodified\nworld\n");

    // 3. Unstaged diff (index vs worktree)
    const unstagedDiffRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "root.txt",
      scope: "unstaged",
    });
    assert.equal(unstagedDiffRes.ok, true);
    const unstagedDiff = webGitDiffResultSchema.parse(unstagedDiffRes.value);
    assert.equal(unstagedDiff.additions, 1);
    assert.match(unstagedDiff.patch, /\+extra/);
    assert.equal(unstagedDiff.oldContent, "hello\nmodified\nworld\n");
    assert.equal(unstagedDiff.newContent, "hello\nmodified\nworld\nextra\n");

    // 4. Untracked text file diff
    const untrackedDiffRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "new-file.txt",
      scope: "unstaged",
    });
    assert.equal(untrackedDiffRes.ok, true);
    const untrackedDiff = webGitDiffResultSchema.parse(untrackedDiffRes.value);
    assert.equal(untrackedDiff.status, "untracked");
    assert.equal(untrackedDiff.additions, 2);
    assert.equal(untrackedDiff.deletions, 0);
    assert.match(untrackedDiff.patch, /^diff --git a\/new-file\.txt b\/new-file\.txt/m);
    assert.match(untrackedDiff.patch, /\+first line/);
    assert.equal(untrackedDiff.oldContent, "");
    assert.equal(untrackedDiff.newContent, "first line\nsecond line\n");

    // 5. Binary file detection (untracked and staged)
    const binUntrackedRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "image.bin",
      scope: "unstaged",
    });
    assert.equal(binUntrackedRes.ok, true);
    const binUntracked = webGitDiffResultSchema.parse(binUntrackedRes.value);
    assert.equal(binUntracked.binary, true);
    assert.equal(binUntracked.patch, "");

    await runGit(repo, ["add", "image.bin"]);
    const binStagedRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "image.bin",
      scope: "staged",
    });
    assert.equal(binStagedRes.ok, true);
    const binStaged = webGitDiffResultSchema.parse(binStagedRes.value);
    assert.equal(binStaged.binary, true);
    assert.equal(binStaged.patch, "");

    // 6. Large file guard (tooLarge: true) and bypass with force: true
    const largeBlockedRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "large.txt",
      scope: "unstaged",
    });
    assert.equal(largeBlockedRes.ok, true);
    const largeBlocked = webGitDiffResultSchema.parse(largeBlockedRes.value);
    assert.equal(largeBlocked.tooLarge, true);
    assert.equal(largeBlocked.patch, "");
    assert.ok(largeBlocked.totalLines > 2000);
    assert.ok(largeBlocked.truncatedReason);

    const largeForcedRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "large.txt",
      scope: "unstaged",
      force: true,
    });
    assert.equal(largeForcedRes.ok, true);
    const largeForced = webGitDiffResultSchema.parse(largeForcedRes.value);
    assert.equal(largeForced.tooLarge, false);
    assert.match(largeForced.patch, /\+line-2205/);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("stage, unstage, discard (tracked + untracked), commit, and amend mutate repository state cleanly", async () => {
  const repo = await initTempRepo();
  try {
    await writeFile(join(repo, "a.txt"), "base\n", "utf8");
    await runGit(repo, ["add", "a.txt"]);
    await runGit(repo, ["commit", "-m", "initial"]);

    const { call } = createHarness({ s1: repo });

    // Edit tracked a.txt and create untracked b.txt
    await writeFile(join(repo, "a.txt"), "base\nmodified\n", "utf8");
    await writeFile(join(repo, "b.txt"), "untracked\n", "utf8");

    // Stage a.txt, then unstage it
    assert.equal(
      webGitOkResultSchema.parse(
        (await call(WEB_GIT_METHODS.stage, { sessionId: "s1", paths: ["a.txt"] })).value,
      ).ok,
      true,
    );
    let status = webGitStatusResultSchema.parse(
      (await call(WEB_GIT_METHODS.status, { sessionId: "s1" })).value,
    );
    assert.equal(status.staged.length, 1);
    assert.equal(status.staged[0]?.path, "a.txt");

    assert.equal(
      webGitOkResultSchema.parse(
        (await call(WEB_GIT_METHODS.unstage, { sessionId: "s1", paths: ["a.txt"] })).value,
      ).ok,
      true,
    );
    status = webGitStatusResultSchema.parse(
      (await call(WEB_GIT_METHODS.status, { sessionId: "s1" })).value,
    );
    assert.equal(status.staged.length, 0);
    assert.equal(
      status.unstaged.some((f) => f.path === "a.txt"),
      true,
    );

    // Discard tracked a.txt and untracked b.txt
    const discardRes = await call(WEB_GIT_METHODS.discard, {
      sessionId: "s1",
      paths: ["a.txt", "b.txt"],
      includeUntracked: true,
    });
    assert.equal(discardRes.ok, true);
    assert.equal(await readFile(join(repo, "a.txt"), "utf8"), "base\n");
    status = webGitStatusResultSchema.parse(
      (await call(WEB_GIT_METHODS.status, { sessionId: "s1" })).value,
    );
    assert.equal(status.unstaged.length, 0);

    // Stage all, commit, then amend
    await writeFile(join(repo, "a.txt"), "base\ncommitted\n", "utf8");
    await call(WEB_GIT_METHODS.stage, { sessionId: "s1", all: true });
    const commitRes = await call(WEB_GIT_METHODS.commit, {
      sessionId: "s1",
      message: "feat: first change\n\nbody details",
    });
    assert.equal(commitRes.ok, true);
    const committed = webGitCommitResultSchema.parse(commitRes.value);
    assert.equal(committed.subject, "feat: first change");
    assert.ok(committed.sha.length >= 40);

    await writeFile(join(repo, "a.txt"), "base\ncommitted\namended\n", "utf8");
    await call(WEB_GIT_METHODS.stage, { sessionId: "s1", all: true });
    const amendRes = await call(WEB_GIT_METHODS.commit, {
      sessionId: "s1",
      message: "feat: amended change",
      amend: true,
    });
    assert.equal(amendRes.ok, true);
    const amended = webGitCommitResultSchema.parse(amendRes.value);
    assert.equal(amended.subject, "feat: amended change");
    assert.notEqual(amended.sha, committed.sha);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("file actions and diffs treat brackets in a path literally", async () => {
  const repo = await initTempRepo();
  try {
    const route = "app/[slug]/page.tsx";
    const sibling = "app/u/page.tsx"; // matched by the pattern app/[slug]/page.tsx
    for (const path of [route, sibling]) {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), "base\n", "utf8");
    }
    await runGit(repo, ["add", "-A"]);
    await runGit(repo, ["commit", "-m", "initial"]);
    for (const path of [route, sibling]) {
      await writeFile(join(repo, path), `edited ${path}\n`, "utf8");
    }

    const { call } = createHarness({ s1: repo });
    const changed = () => runGit(repo, ["diff", "--name-only"]);
    const staged = () => runGit(repo, ["diff", "--cached", "--name-only"]);

    const diffRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: route,
      scope: "unstaged",
    });
    assert.equal(diffRes.ok, true);
    const { patch } = webGitDiffResultSchema.parse(diffRes.value);
    assert.match(patch, /app\/\[slug\]\/page\.tsx/u);
    assert.doesNotMatch(patch, /app\/u\/page/u);

    await call(WEB_GIT_METHODS.stage, { sessionId: "s1", paths: [route] });
    assert.equal(await staged(), route);

    await runGit(repo, ["add", "-A"]);
    await call(WEB_GIT_METHODS.unstage, { sessionId: "s1", paths: [route] });
    assert.equal(await staged(), sibling);

    await runGit(repo, ["reset", "-q"]);
    await call(WEB_GIT_METHODS.discard, { sessionId: "s1", paths: [route] });
    assert.equal(await readFile(join(repo, route), "utf8"), "base\n");
    assert.equal(await readFile(join(repo, sibling), "utf8"), `edited ${sibling}\n`);

    await writeFile(join(repo, route), "edited again\n", "utf8");
    await call(WEB_GIT_METHODS.stashPush, { sessionId: "s1", paths: [route] });
    assert.equal(await changed(), sibling);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("log pagination, merge parents, ref tags, and commitFiles (root and merge)", async () => {
  const repo = await initTempRepo();
  try {
    await writeFile(join(repo, "file.txt"), "v1\n", "utf8");
    await runGit(repo, ["add", "file.txt"]);
    await runGit(repo, ["commit", "-m", "root commit"]);
    const rootSha = await runGit(repo, ["rev-parse", "HEAD"]);
    await runGit(repo, ["tag", "v0.1.0"]);

    await runGit(repo, ["checkout", "-b", "feature/side"]);
    await writeFile(join(repo, "side.txt"), "side\n", "utf8");
    await runGit(repo, ["add", "side.txt"]);
    await runGit(repo, ["commit", "-m", "side commit"]);

    await runGit(repo, ["checkout", "main"]);
    await writeFile(join(repo, "main.txt"), "main\n", "utf8");
    await runGit(repo, ["add", "main.txt"]);
    await runGit(repo, ["commit", "-m", "main commit"]);

    await runGit(repo, ["merge", "--no-ff", "feature/side", "-m", "merge side into main"]);
    const mergeSha = await runGit(repo, ["rev-parse", "HEAD"]);

    const { call } = createHarness({ s1: repo });

    // Page 1 (limit 2 -> hasMore true)
    const page1Res = await call(WEB_GIT_METHODS.log, {
      sessionId: "s1",
      limit: 2,
      skip: 0,
      all: true,
    });
    assert.equal(page1Res.ok, true);
    const page1 = webGitLogResultSchema.parse(page1Res.value);
    assert.equal(page1.commits.length, 2);
    assert.equal(page1.hasMore, true);

    const mergeNode = page1.commits[0];
    assert.ok(mergeNode);
    assert.equal(mergeNode.sha, mergeSha);
    assert.equal(mergeNode.parents.length, 2);
    assert.equal(
      mergeNode.refs.some((r) => r.kind === "head" && r.name === "HEAD"),
      true,
    );
    assert.equal(
      mergeNode.refs.some((r) => r.kind === "branch" && r.name === "main"),
      true,
    );

    // Page 2 (remaining 2 -> hasMore false)
    const page2Res = await call(WEB_GIT_METHODS.log, {
      sessionId: "s1",
      limit: 2,
      skip: 2,
      all: true,
    });
    assert.equal(page2Res.ok, true);
    const page2 = webGitLogResultSchema.parse(page2Res.value);
    assert.equal(page2.commits.length, 2);
    assert.equal(page2.hasMore, false);
    const rootNode = page2.commits.find((c) => c.sha === rootSha);
    assert.ok(rootNode);
    assert.deepEqual(rootNode.parents, []);
    assert.equal(
      rootNode.refs.some((r) => r.kind === "tag" && r.name === "v0.1.0"),
      true,
    );

    // commitFiles on root commit
    const rootFilesRes = await call(WEB_GIT_METHODS.commitFiles, {
      sessionId: "s1",
      sha: rootSha,
    });
    assert.equal(rootFilesRes.ok, true);
    const rootFiles = webGitCommitFilesResultSchema.parse(rootFilesRes.value);
    assert.equal(rootFiles.subject, "root commit");
    assert.equal(rootFiles.files.length, 1);
    assert.equal(rootFiles.files[0]?.path, "file.txt");
    assert.equal(rootFiles.files[0]?.status, "added");
    assert.equal(rootFiles.files[0]?.additions, 1);

    // commitFiles on merge commit
    const mergeFilesRes = await call(WEB_GIT_METHODS.commitFiles, {
      sessionId: "s1",
      sha: mergeSha,
    });
    assert.equal(mergeFilesRes.ok, true);
    const mergeFiles = webGitCommitFilesResultSchema.parse(mergeFilesRes.value);
    assert.equal(
      mergeFiles.files.some((f) => f.path === "side.txt"),
      true,
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("log and commitFiles ignore log.showSignature output for signed commits", async () => {
  const repo = await initTempRepo();
  try {
    await writeFile(join(repo, "file.txt"), "v1\n", "utf8");
    await runGit(repo, ["add", "file.txt"]);
    await runGit(repo, ["commit", "-m", "root commit"]);
    const rootSha = await runGit(repo, ["rev-parse", "HEAD"]);

    // Git reports on any signature, valid or not, so the test needs no key.
    const signature = "-----BEGIN SSH SIGNATURE-----\n AAAA\n -----END SSH SIGNATURE-----";
    const raw = await runGit(repo, ["cat-file", "commit", "HEAD"]);
    await writeFile(join(repo, "signed"), raw.replace("\n\n", `\ngpgsig ${signature}\n\n`), "utf8");
    const signedSha = await runGit(repo, ["hash-object", "-t", "commit", "-w", "signed"]);
    await rm(join(repo, "signed"));
    assert.notEqual(signedSha, rootSha);
    await runGit(repo, ["update-ref", "HEAD", signedSha]);
    await runGit(repo, ["config", "log.showSignature", "true"]);

    const { call } = createHarness({ s1: repo });
    const logRes = await call(WEB_GIT_METHODS.log, { sessionId: "s1" });
    assert.equal(logRes.ok, true);
    const { commits } = webGitLogResultSchema.parse(logRes.value);
    assert.deepEqual(
      commits.map(({ sha, subject }) => ({ sha, subject })),
      [{ sha: signedSha, subject: "root commit" }],
    );

    const filesRes = await call(WEB_GIT_METHODS.commitFiles, { sessionId: "s1", sha: signedSha });
    assert.equal(filesRes.ok, true);
    const files = webGitCommitFilesResultSchema.parse(filesRes.value);
    assert.equal(files.sha, signedSha);
    assert.deepEqual(
      files.files.map((f) => f.path),
      ["file.txt"],
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("branches, checkout (switch and create), push (setUpstream), and pull work with a bare remote", async () => {
  const repo = await initTempRepo();
  const bare = await mkdtemp(join(tmpdir(), "ch-web-git-bare-"));
  try {
    await runGit(bare, ["init", "--bare"]);
    await writeFile(join(repo, "readme.md"), "hello\n", "utf8");
    await runGit(repo, ["add", "readme.md"]);
    await runGit(repo, ["commit", "-m", "initial"]);
    await runGit(repo, ["remote", "add", "origin", bare]);

    const { call } = createHarness({ s1: repo });

    // Push with setUpstream
    const pushRes = await call(WEB_GIT_METHODS.push, { sessionId: "s1", setUpstream: true });
    assert.equal(pushRes.ok, true);
    webGitSyncResultSchema.parse(pushRes.value);

    // Pull on up-to-date tracking branch
    const pullRes = await call(WEB_GIT_METHODS.pull, { sessionId: "s1" });
    assert.equal(pullRes.ok, true);
    webGitSyncResultSchema.parse(pullRes.value);

    // Checkout create new branch
    const createRes = await call(WEB_GIT_METHODS.checkout, {
      sessionId: "s1",
      branch: "feat/workbench",
      create: true,
    });
    assert.equal(createRes.ok, true);
    assert.equal(webGitCheckoutResultSchema.parse(createRes.value).branch, "feat/workbench");

    const branchesRes = await call(WEB_GIT_METHODS.branches, { sessionId: "s1" });
    assert.equal(branchesRes.ok, true);
    const branches = webGitBranchesResultSchema.parse(branchesRes.value);
    assert.equal(branches.current, "feat/workbench");
    assert.equal(branches.detached, false);
    assert.equal(
      branches.local.some((b) => b.name === "feat/workbench" && b.current),
      true,
    );
    assert.equal(
      branches.local.some((b) => b.name === "main" && !b.current),
      true,
    );
    assert.equal(
      branches.remote.some((b) => b.name === "origin/main"),
      true,
    );

    // Switch back to main
    const switchRes = await call(WEB_GIT_METHODS.checkout, {
      sessionId: "s1",
      branch: "main",
    });
    assert.equal(switchRes.ok, true);
    assert.equal(webGitCheckoutResultSchema.parse(switchRes.value).branch, "main");
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(bare, { recursive: true, force: true });
  }
});

test("security boundaries reject path traversal, absolute paths, symlink escapes, branch flag injection, and remote sessions", async () => {
  const repo = await initTempRepo();
  const outside = await mkdtemp(join(tmpdir(), "ch-web-git-outside-"));
  try {
    await writeFile(join(repo, "ok.txt"), "ok\n", "utf8");
    await runGit(repo, ["add", "ok.txt"]);
    await runGit(repo, ["commit", "-m", "init"]);
    await writeFile(join(outside, "secret.txt"), "top-secret\n", "utf8");
    await symlink(outside, join(repo, "escape-link"));

    const { call } = createHarness({ s1: repo });

    // Path traversal, absolute path, empty path, NUL byte, .git internal path
    for (const badPath of [
      "../outside.txt",
      "sub/../../outside.txt",
      "/etc/passwd",
      "",
      "foo\u0000bar.txt",
      ".git/config",
    ]) {
      const diffRes = await call(WEB_GIT_METHODS.diff, {
        sessionId: "s1",
        path: badPath,
        scope: "unstaged",
      });
      assert.equal(diffRes.ok, false, `diff should reject ${JSON.stringify(badPath)}`);
      assert.equal(diffRes.error.code, WEB_GIT_ERROR_CODES.invalidPath);

      const stageRes = await call(WEB_GIT_METHODS.stage, {
        sessionId: "s1",
        paths: [badPath],
      });
      assert.equal(stageRes.ok, false, `stage should reject ${JSON.stringify(badPath)}`);
      assert.equal(stageRes.error.code, WEB_GIT_ERROR_CODES.invalidPath);

      const discardRes = await call(WEB_GIT_METHODS.discard, {
        sessionId: "s1",
        paths: [badPath],
        includeUntracked: true,
      });
      assert.equal(discardRes.ok, false, `discard should reject ${JSON.stringify(badPath)}`);
      assert.equal(discardRes.error.code, WEB_GIT_ERROR_CODES.invalidPath);
    }

    // Mutating operations must still reject symlink-escaping paths (especially destructive discard).
    for (const badWritePath of ["escape-link/secret.txt"]) {
      const stageRes = await call(WEB_GIT_METHODS.stage, {
        sessionId: "s1",
        paths: [badWritePath],
      });
      assert.equal(stageRes.ok, false, `stage should reject ${JSON.stringify(badWritePath)}`);
      assert.equal(stageRes.error.code, WEB_GIT_ERROR_CODES.invalidPath);

      const discardRes = await call(WEB_GIT_METHODS.discard, {
        sessionId: "s1",
        paths: [badWritePath],
        includeUntracked: true,
      });
      assert.equal(discardRes.ok, false, `discard should reject ${JSON.stringify(badWritePath)}`);
      assert.equal(discardRes.error.code, WEB_GIT_ERROR_CODES.invalidPath);
    }

    // Read-only diff allows inspecting untracked and tracked symlinks pointing outside the repository.
    await symlink(join(outside, "secret.txt"), join(repo, "ext-untracked.txt"));
    const untrackedSymlinkDiff = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "ext-untracked.txt",
      scope: "unstaged",
    });
    assert.equal(untrackedSymlinkDiff.ok, true);
    if (untrackedSymlinkDiff.ok) {
      const parsed = webGitDiffResultSchema.parse(untrackedSymlinkDiff.value);
      assert.equal(parsed.status, "untracked");
      assert.equal(parsed.newContent, "top-secret\n");
      assert.ok(parsed.patch.includes("+top-secret"));
    }

    // Broken untracked symlink degrades gracefully to an empty untracked diff.
    await symlink(join(outside, "missing.txt"), join(repo, "broken-untracked.txt"));
    const brokenSymlinkDiff = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "broken-untracked.txt",
      scope: "unstaged",
    });
    assert.equal(brokenSymlinkDiff.ok, true);
    if (brokenSymlinkDiff.ok) {
      const parsed = webGitDiffResultSchema.parse(brokenSymlinkDiff.value);
      assert.equal(parsed.status, "untracked");
      assert.equal(parsed.patch, "");
      assert.equal(parsed.newContent, "");
    }

    // Tracked file replaced by a symlink pointing outside the repo exposes target content in read-only diff.
    await rm(join(repo, "ok.txt"));
    await symlink(join(outside, "secret.txt"), join(repo, "ok.txt"));
    const replacedDiff = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "ok.txt",
      scope: "head",
    });
    assert.equal(replacedDiff.ok, true);
    if (replacedDiff.ok) {
      const parsed = webGitDiffResultSchema.parse(replacedDiff.value);
      assert.equal(parsed.oldContent, "ok\n");
      assert.equal(parsed.newContent, "top-secret\n");
    }

    // Verify outside secret file was never touched
    assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "top-secret\n");

    // Branch flag injection attempts
    for (const badBranch of ["--orphan", "-c", "-b", "--", "HEAD", "bad..branch", "has space"]) {
      const checkoutRes = await call(WEB_GIT_METHODS.checkout, {
        sessionId: "s1",
        branch: badBranch,
        create: true,
      });
      assert.equal(checkoutRes.ok, false, `checkout should reject ${JSON.stringify(badBranch)}`);
      assert.equal(checkoutRes.error.code, WEB_GIT_ERROR_CODES.invalidRequest);
    }

    // Invalid commit SHA injection attempt
    const badShaRes = await call(WEB_GIT_METHODS.commitFiles, {
      sessionId: "s1",
      sha: "--all",
    });
    assert.equal(badShaRes.ok, false);
    assert.equal(badShaRes.error.code, WEB_GIT_ERROR_CODES.invalidRequest);

    // Remote Peer session: status degrades cleanly, write ops return git/remote-unsupported
    const remoteStatusRes = await call(WEB_GIT_METHODS.status, {
      sessionId: "web-remote:peer-1:thread-1",
    });
    assert.equal(remoteStatusRes.ok, true);
    const remoteStatus = webGitStatusResultSchema.parse(remoteStatusRes.value);
    assert.equal(remoteStatus.isGitRepo, false);
    assert.equal(remoteStatus.canWrite, false);
    assert.equal(remoteStatus.reason, "remote-unsupported");

    const remoteCommitRes = await call(WEB_GIT_METHODS.commit, {
      sessionId: "web-remote:peer-1:thread-1",
      message: "should fail",
    });
    assert.equal(remoteCommitRes.ok, false);
    assert.equal(remoteCommitRes.error.code, WEB_GIT_ERROR_CODES.remoteUnsupported);

    const remoteStageRes = await call(WEB_GIT_METHODS.stage, {
      sessionId: "remote-control:thread-2",
      all: true,
    });
    assert.equal(remoteStageRes.ok, false);
    assert.equal(remoteStageRes.error.code, WEB_GIT_ERROR_CODES.remoteUnsupported);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("discovers main repository plus linked worktree and executes independent read/write operations", async () => {
  const repo = await initTempRepo("ch-web-git-wt-main-");
  const wtParent = await mkdtemp(join(tmpdir(), "ch-web-git-wt-linked-"));
  const linkedWt = join(wtParent, "feature-wt");
  try {
    await writeFile(join(repo, "base.txt"), "base\n", "utf8");
    await runGit(repo, ["add", "base.txt"]);
    await runGit(repo, ["commit", "-m", "init main"]);
    await runGit(repo, ["worktree", "add", "-b", "feat/linked", linkedWt]);

    await writeFile(join(repo, "main-only.txt"), "main change\n", "utf8");
    await writeFile(join(linkedWt, "wt-only.txt"), "worktree change\n", "utf8");

    const { call } = createHarness({ s1: repo });
    const reposRes = await call(WEB_GIT_METHODS.repos, { sessionId: "s1" });
    assert.equal(reposRes.ok, true);
    const discovered = webGitReposResultSchema.parse(reposRes.value);
    assert.equal(discovered.repos.length, 2);

    const canonicalMain = await realpath(repo);
    const canonicalWt = await realpath(linkedWt);
    const mainEntry = discovered.repos.find((r) => r.repoRoot === canonicalMain);
    const wtEntry = discovered.repos.find((r) => r.repoRoot === canonicalWt);
    assert.ok(mainEntry);
    assert.equal(mainEntry.kind, "current");
    assert.equal(mainEntry.branch, "main");
    assert.equal(mainEntry.isMainWorktree, true);
    assert.equal(mainEntry.removable, false);

    assert.ok(wtEntry);
    assert.equal(wtEntry.kind, "worktree");
    assert.equal(wtEntry.branch, "feat/linked");
    assert.equal(wtEntry.isMainWorktree, false);
    assert.equal(wtEntry.removable, false);

    // Concurrent status fetches for both repos in the same session must not collide.
    const [statusMainRes, statusWtRes] = await Promise.all([
      call(WEB_GIT_METHODS.status, { sessionId: "s1", repoPath: canonicalMain }),
      call(WEB_GIT_METHODS.status, { sessionId: "s1", repoPath: canonicalWt }),
    ]);
    assert.equal(statusMainRes.ok, true);
    assert.equal(statusWtRes.ok, true);
    const statusMain = webGitStatusResultSchema.parse(statusMainRes.value);
    const statusWt = webGitStatusResultSchema.parse(statusWtRes.value);
    assert.ok(statusMain.unstaged.some((f) => f.path === "main-only.txt"));
    assert.ok(!statusMain.unstaged.some((f) => f.path === "wt-only.txt"));
    assert.ok(statusWt.unstaged.some((f) => f.path === "wt-only.txt"));
    assert.ok(!statusWt.unstaged.some((f) => f.path === "main-only.txt"));

    // Stage and commit inside the linked worktree without affecting the main worktree.
    const stageWt = await call(WEB_GIT_METHODS.stage, {
      sessionId: "s1",
      repoPath: canonicalWt,
      paths: ["wt-only.txt"],
    });
    assert.equal(stageWt.ok, true);
    const commitWt = await call(WEB_GIT_METHODS.commit, {
      sessionId: "s1",
      repoPath: canonicalWt,
      message: "feat: commit inside linked worktree",
    });
    assert.equal(commitWt.ok, true);
    const committed = webGitCommitResultSchema.parse(commitWt.value);
    assert.equal(committed.subject, "feat: commit inside linked worktree");

    const statusWtAfter = webGitStatusResultSchema.parse(
      (await call(WEB_GIT_METHODS.status, { sessionId: "s1", repoPath: canonicalWt })).value,
    );
    const statusMainAfter = webGitStatusResultSchema.parse(
      (await call(WEB_GIT_METHODS.status, { sessionId: "s1", repoPath: canonicalMain })).value,
    );
    assert.equal(statusWtAfter.unstaged.length, 0);
    assert.equal(statusWtAfter.staged.length, 0);
    assert.ok(statusMainAfter.unstaged.some((f) => f.path === "main-only.txt"));
  } finally {
    await rm(wtParent, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
});

test("discovers multiple sub-repositories under a non-git parent directory and nested subrepos inside a git repo", async () => {
  const parentDir = await mkdtemp(join(tmpdir(), "ch-web-git-multirepo-"));
  const repoA = join(parentDir, "service-a");
  const repoB = join(parentDir, "packages", "service-b");
  const ignoredRepo = join(parentDir, "node_modules", "ignored-pkg");
  const nestedParent = await initTempRepo("ch-web-git-nested-parent-");
  const nestedChild = join(nestedParent, "sub-lib");

  try {
    for (const dir of [repoA, repoB, ignoredRepo, nestedChild]) {
      await mkdir(dir, { recursive: true });
      await runGit(dir, ["init", "-b", "main"]);
      await runGit(dir, ["config", "user.name", "Test Author"]);
      await runGit(dir, ["config", "user.email", "test@example.com"]);
      await writeFile(join(dir, "README.md"), `# ${dir}\n`, "utf8");
      await runGit(dir, ["add", "README.md"]);
      await runGit(dir, ["commit", "-m", "initial"]);
    }

    await writeFile(join(repoA, "a.ts"), "export const a = 1;\n", "utf8");
    await writeFile(join(repoB, "b.ts"), "export const b = 2;\n", "utf8");

    const { call } = createHarness({ s1: parentDir, s2: nestedParent });
    const res1 = await call(WEB_GIT_METHODS.repos, { sessionId: "s1" });
    assert.equal(res1.ok, true);
    const discovered1 = webGitReposResultSchema.parse(res1.value);
    assert.equal(discovered1.repos.length, 2);

    const canonicalA = await realpath(repoA);
    const canonicalB = await realpath(repoB);
    assert.ok(
      discovered1.repos.some(
        (r) => r.repoRoot === canonicalA && r.kind === "subrepo" && r.name === "service-a",
      ),
    );
    assert.ok(
      discovered1.repos.some(
        (r) => r.repoRoot === canonicalB && r.kind === "subrepo" && r.name === "packages/service-b",
      ),
    );

    // Independent stage & commit in subrepo B
    assert.equal(
      (await call(WEB_GIT_METHODS.stage, { sessionId: "s1", repoPath: canonicalB, all: true })).ok,
      true,
    );
    assert.equal(
      (
        await call(WEB_GIT_METHODS.commit, {
          sessionId: "s1",
          repoPath: canonicalB,
          message: "feat: add b.ts",
        })
      ).ok,
      true,
    );
    const statusA = webGitStatusResultSchema.parse(
      (await call(WEB_GIT_METHODS.status, { sessionId: "s1", repoPath: canonicalA })).value,
    );
    const statusB = webGitStatusResultSchema.parse(
      (await call(WEB_GIT_METHODS.status, { sessionId: "s1", repoPath: canonicalB })).value,
    );
    assert.ok(statusA.unstaged.some((f) => f.path === "a.ts"));
    assert.equal(statusB.unstaged.length, 0);

    // Nested subrepo inside a Git parent repo
    const res2 = await call(WEB_GIT_METHODS.repos, { sessionId: "s2" });
    assert.equal(res2.ok, true);
    const discovered2 = webGitReposResultSchema.parse(res2.value);
    assert.equal(discovered2.repos.length, 2);
    assert.equal(discovered2.repos[0]?.kind, "current");
    assert.equal(discovered2.repos[1]?.kind, "subrepo");
    assert.equal(discovered2.repos[1]?.name, "sub-lib");
  } finally {
    await rm(parentDir, { recursive: true, force: true });
    await rm(nestedParent, { recursive: true, force: true });
  }
});

test("supports manual addRepo/removeRepo persisted across DataDir instances and enforces allowlist security", async () => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "ch-web-git-ws-"));
  const externalRepo = await initTempRepo("ch-web-git-ext-");
  const unregisteredRepo = await initTempRepo("ch-web-git-unreg-");
  const nonGitDir = await mkdtemp(join(tmpdir(), "ch-web-git-plain-"));
  const dataRoot = await mkdtemp(join(tmpdir(), "ch-web-git-data-"));

  try {
    await writeFile(join(externalRepo, "ext.txt"), "hello external\n", "utf8");
    await runGit(externalRepo, ["add", "ext.txt"]);
    await runGit(externalRepo, ["commit", "-m", "ext init"]);
    await writeFile(join(unregisteredRepo, "secret.txt"), "secret\n", "utf8");
    await runGit(unregisteredRepo, ["add", "secret.txt"]);
    await runGit(unregisteredRepo, ["commit", "-m", "secret init"]);

    const canonicalExternal = await realpath(externalRepo);
    const canonicalUnregistered = await realpath(unregisteredRepo);

    const dataDir1 = new DataDir(dataRoot);
    const harness1 = createHarness({ s1: workspaceDir }, { dataDir: dataDir1 });

    // Unregistered external repo is rejected by allowlist before being added
    const deniedStatus = await harness1.call(WEB_GIT_METHODS.status, {
      sessionId: "s1",
      repoPath: canonicalUnregistered,
    });
    assert.equal(deniedStatus.ok, false);
    assert.equal(deniedStatus.error.code, WEB_GIT_ERROR_CODES.invalidPath);

    const deniedStage = await harness1.call(WEB_GIT_METHODS.stage, {
      sessionId: "s1",
      repoPath: canonicalUnregistered,
      all: true,
    });
    assert.equal(deniedStage.ok, false);
    assert.equal(deniedStage.error.code, WEB_GIT_ERROR_CODES.invalidPath);

    // Non-Git directory rejected by addRepo
    const badAdd = await harness1.call(WEB_GIT_METHODS.addRepo, {
      sessionId: "s1",
      path: nonGitDir,
    });
    assert.equal(badAdd.ok, false);
    assert.equal(badAdd.error.code, WEB_GIT_ERROR_CODES.notRepo);

    // Remote session rejected by repos/addRepo/removeRepo
    const remoteRepos = await harness1.call(WEB_GIT_METHODS.repos, {
      sessionId: "web-remote:peer-1:thread-1",
    });
    assert.equal(remoteRepos.ok, true);
    assert.equal(webGitReposResultSchema.parse(remoteRepos.value).reason, "remote-unsupported");

    const remoteAdd = await harness1.call(WEB_GIT_METHODS.addRepo, {
      sessionId: "web-remote:peer-1:thread-1",
      path: externalRepo,
    });
    assert.equal(remoteAdd.ok, false);
    assert.equal(remoteAdd.error.code, WEB_GIT_ERROR_CODES.remoteUnsupported);

    // Add valid external repo
    const addRes = await harness1.call(WEB_GIT_METHODS.addRepo, {
      sessionId: "s1",
      path: externalRepo,
    });
    assert.equal(addRes.ok, true);
    const afterAdd = webGitReposResultSchema.parse(addRes.value);
    assert.equal(afterAdd.repos.length, 1);
    assert.equal(afterAdd.repos[0]?.repoRoot, canonicalExternal);
    assert.equal(afterAdd.repos[0]?.kind, "manual");
    assert.equal(afterAdd.repos[0]?.removable, true);

    // Create a brand new WebGit instance pointing at the same DataDir to verify persistence
    const dataDir2 = new DataDir(dataRoot);
    const harness2 = createHarness({ s1: workspaceDir }, { dataDir: dataDir2 });
    const persisted = webGitReposResultSchema.parse(
      (await harness2.call(WEB_GIT_METHODS.repos, { sessionId: "s1" })).value,
    );
    assert.equal(persisted.repos.length, 1);
    assert.equal(persisted.repos[0]?.repoRoot, canonicalExternal);

    // Registered repo can now be queried
    const extStatus = await harness2.call(WEB_GIT_METHODS.status, {
      sessionId: "s1",
      repoPath: canonicalExternal,
    });
    assert.equal(extStatus.ok, true);
    assert.equal(webGitStatusResultSchema.parse(extStatus.value).isGitRepo, true);

    // Removing the manual repo updates persistence without deleting files on disk
    const removeRes = await harness2.call(WEB_GIT_METHODS.removeRepo, {
      sessionId: "s1",
      repoPath: canonicalExternal,
    });
    assert.equal(removeRes.ok, true);
    assert.equal(webGitReposResultSchema.parse(removeRes.value).repos.length, 0);
    assert.equal(await readFile(join(externalRepo, "ext.txt"), "utf8"), "hello external\n");

    // Once removed, querying it via repoPath is rejected again
    const deniedAfterRemove = await harness2.call(WEB_GIT_METHODS.status, {
      sessionId: "s1",
      repoPath: canonicalExternal,
    });
    assert.equal(deniedAfterRemove.ok, false);
    assert.equal(deniedAfterRemove.error.code, WEB_GIT_ERROR_CODES.invalidPath);
  } finally {
    await rm(workspaceDir, { recursive: true, force: true });
    await rm(externalRepo, { recursive: true, force: true });
    await rm(unregisteredRepo, { recursive: true, force: true });
    await rm(nonGitDir, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("diff(scope: 'head') returns HEAD vs worktree patch with indexContent across modified, untracked, deleted, renamed, and unborn repos", async () => {
  const repo = await initTempRepo("ch-web-git-head-diff-");
  const unbornRepo = await initTempRepo("ch-web-git-unborn-");
  try {
    await writeFile(join(repo, "mod.txt"), "line1\nline2\nline3\n", "utf8");
    await writeFile(join(repo, "del-unstaged.txt"), "to-delete-unstaged\n", "utf8");
    await writeFile(join(repo, "del-staged.txt"), "to-delete-staged\n", "utf8");
    await writeFile(
      join(repo, "old-name.txt"),
      "rename-body-1\nrename-body-2\nrename-body-3\n",
      "utf8",
    );
    await runGit(repo, ["add", "-A"]);
    await runGit(repo, ["commit", "-m", "base commit"]);

    // Staged + further modified in worktree
    await writeFile(join(repo, "mod.txt"), "line1\nstaged-line\nline3\n", "utf8");
    await runGit(repo, ["add", "mod.txt"]);
    await writeFile(join(repo, "mod.txt"), "line1\nstaged-line\nline3\nworktree-line\n", "utf8");

    // Untracked file
    await writeFile(join(repo, "untracked.txt"), "brand new\n", "utf8");

    // Unstaged deletion vs staged deletion
    await rm(join(repo, "del-unstaged.txt"));
    await runGit(repo, ["rm", "del-staged.txt"]);

    // Staged rename + worktree tweak
    await runGit(repo, ["mv", "old-name.txt", "new-name.txt"]);
    await writeFile(
      join(repo, "new-name.txt"),
      "rename-body-1\nrename-body-2\nrename-body-3\nrenamed-extra\n",
      "utf8",
    );

    const { call } = createHarness({ s1: repo, s2: unbornRepo });

    // 1. Staged + worktree modification
    const modRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "mod.txt",
      scope: "head",
    });
    assert.equal(modRes.ok, true);
    const modDiff = webGitDiffResultSchema.parse(modRes.value);
    assert.equal(modDiff.scope, "head");
    assert.equal(modDiff.status, "modified");
    assert.equal(modDiff.oldContent, "line1\nline2\nline3\n");
    assert.equal(modDiff.indexContent, "line1\nstaged-line\nline3\n");
    assert.equal(modDiff.newContent, "line1\nstaged-line\nline3\nworktree-line\n");
    assert.match(modDiff.patch, /\+staged-line/);
    assert.match(modDiff.patch, /\+worktree-line/);

    // 2. Untracked file under scope: "head"
    const untrackedRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "untracked.txt",
      scope: "head",
    });
    assert.equal(untrackedRes.ok, true);
    const untrackedDiff = webGitDiffResultSchema.parse(untrackedRes.value);
    assert.equal(untrackedDiff.scope, "head");
    assert.equal(untrackedDiff.status, "untracked");
    assert.equal(untrackedDiff.oldContent, "");
    assert.equal(untrackedDiff.indexContent, undefined);
    assert.equal(untrackedDiff.newContent, "brand new\n");
    assert.match(untrackedDiff.patch, /\+brand new/);

    // 3. Unstaged deletion (still present in index)
    const delUnstagedRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "del-unstaged.txt",
      scope: "head",
    });
    assert.equal(delUnstagedRes.ok, true);
    const delUnstagedDiff = webGitDiffResultSchema.parse(delUnstagedRes.value);
    assert.equal(delUnstagedDiff.scope, "head");
    assert.equal(delUnstagedDiff.status, "deleted");
    assert.equal(delUnstagedDiff.oldContent, "to-delete-unstaged\n");
    assert.equal(delUnstagedDiff.indexContent, "to-delete-unstaged\n");
    assert.equal(delUnstagedDiff.newContent, "");

    // 4. Staged deletion (removed from index)
    const delStagedRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "del-staged.txt",
      scope: "head",
    });
    assert.equal(delStagedRes.ok, true);
    const delStagedDiff = webGitDiffResultSchema.parse(delStagedRes.value);
    assert.equal(delStagedDiff.scope, "head");
    assert.equal(delStagedDiff.status, "deleted");
    assert.equal(delStagedDiff.oldContent, "to-delete-staged\n");
    assert.equal(delStagedDiff.indexContent, "");
    assert.equal(delStagedDiff.newContent, "");

    // 5. Renamed file
    const renamedRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "new-name.txt",
      scope: "head",
    });
    assert.equal(renamedRes.ok, true);
    const renamedDiff = webGitDiffResultSchema.parse(renamedRes.value);
    assert.equal(renamedDiff.scope, "head");
    assert.equal(renamedDiff.status, "renamed");
    assert.equal(renamedDiff.originalPath, "old-name.txt");
    assert.equal(renamedDiff.oldContent, "rename-body-1\nrename-body-2\nrename-body-3\n");
    assert.equal(renamedDiff.indexContent, "rename-body-1\nrename-body-2\nrename-body-3\n");
    assert.equal(
      renamedDiff.newContent,
      "rename-body-1\nrename-body-2\nrename-body-3\nrenamed-extra\n",
    );

    // 6. Unborn repository (no HEAD commit yet) with staged added file + further worktree edit
    await writeFile(join(unbornRepo, "init.txt"), "staged-first\n", "utf8");
    await runGit(unbornRepo, ["add", "init.txt"]);
    await writeFile(join(unbornRepo, "init.txt"), "staged-first\nunstaged-second\n", "utf8");
    const unbornRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s2",
      path: "init.txt",
      scope: "head",
    });
    assert.equal(unbornRes.ok, true);
    const unbornDiff = webGitDiffResultSchema.parse(unbornRes.value);
    assert.equal(unbornDiff.scope, "head");
    assert.equal(unbornDiff.status, "added");
    assert.equal(unbornDiff.oldContent, "");
    assert.equal(unbornDiff.indexContent, "staged-first\n");
    assert.equal(unbornDiff.newContent, "staged-first\nunstaged-second\n");
    assert.match(unbornDiff.patch, /\+unstaged-second/);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(unbornRepo, { recursive: true, force: true });
  }
});

test("applyPatch supports single-hunk stage, unstage, worktree revert, and rejects unsafe or unauthorized patches", async () => {
  const repo = await initTempRepo("ch-web-git-apply-patch-");
  const outside = await mkdtemp(join(tmpdir(), "ch-web-git-patch-outside-"));
  const nonRepo = await mkdtemp(join(tmpdir(), "ch-web-git-patch-nonrepo-"));
  try {
    const baseLines = [
      "line 1",
      "line 2",
      "line 3",
      "line 4",
      "line 5",
      "line 6",
      "line 7",
      "line 8",
      "line 9",
      "line 10",
    ];
    await writeFile(join(repo, "multi.txt"), `${baseLines.join("\n")}\n`, "utf8");
    await runGit(repo, ["add", "multi.txt"]);
    await runGit(repo, ["commit", "-m", "init multi"]);

    await writeFile(join(outside, "secret.txt"), "untouched\n", "utf8");
    await symlink(outside, join(repo, "escape-link"));

    // Modify two separated hunks: line 1 and line 10
    const modifiedLines = [...baseLines];
    modifiedLines[0] = "line 1 changed";
    modifiedLines[9] = "line 10 changed";
    await writeFile(join(repo, "multi.txt"), `${modifiedLines.join("\n")}\n`, "utf8");

    const hunk1Patch = [
      "diff --git a/multi.txt b/multi.txt",
      "--- a/multi.txt",
      "+++ b/multi.txt",
      "@@ -1,1 +1,1 @@",
      "-line 1",
      "+line 1 changed",
      "",
    ].join("\n");

    const hunk2Patch = [
      "diff --git a/multi.txt b/multi.txt",
      "--- a/multi.txt",
      "+++ b/multi.txt",
      "@@ -10,1 +10,1 @@",
      "-line 10",
      "+line 10 changed",
      "",
    ].join("\n");

    const { call } = createHarness({ s1: repo, s2: nonRepo });

    // 1. Stage only hunk 1
    const stageRes = await call(WEB_GIT_METHODS.applyPatch, {
      sessionId: "s1",
      patch: hunk1Patch,
      mode: "stage",
    });
    assert.equal(stageRes.ok, true);
    assert.equal(webGitOkResultSchema.parse(stageRes.value).ok, true);

    const stagedContent = await runGit(repo, ["show", ":multi.txt"]);
    assert.ok(stagedContent.includes("line 1 changed"));
    assert.ok(!stagedContent.includes("line 10 changed"));

    // 2. Unstage hunk 1
    const unstageRes = await call(WEB_GIT_METHODS.applyPatch, {
      sessionId: "s1",
      patch: hunk1Patch,
      mode: "unstage",
    });
    assert.equal(unstageRes.ok, true);
    const unstagedIndex = await runGit(repo, ["show", ":multi.txt"]);
    assert.ok(!unstagedIndex.includes("line 1 changed"));

    // 3. Revert hunk 2 in worktree (hunk 1 remains modified)
    const revertRes = await call(WEB_GIT_METHODS.applyPatch, {
      sessionId: "s1",
      patch: hunk2Patch,
      mode: "revert",
    });
    assert.equal(revertRes.ok, true);
    const worktreeAfterRevert = await readFile(join(repo, "multi.txt"), "utf8");
    assert.ok(worktreeAfterRevert.includes("line 1 changed"));
    assert.ok(!worktreeAfterRevert.includes("line 10 changed"));
    assert.ok(worktreeAfterRevert.includes("line 10\n"));

    // 4. Security boundaries: traversal, .git, fake -p1 prefix, absolute path, symlink escape, rename escape
    const unsafePatches = [
      [
        "diff --git a/../outside.txt b/../outside.txt",
        "--- a/../outside.txt",
        "+++ b/../outside.txt",
        "@@ -0,0 +1,1 @@",
        "+pwned",
      ].join("\n"),
      [
        "diff --git a/.git/config b/.git/config",
        "--- a/.git/config",
        "+++ b/.git/config",
        "@@ -1,1 +1,1 @@",
        "+[core]",
      ].join("\n"),
      ["--- x/.git/config", "+++ x/.git/config", "@@ -1,1 +1,1 @@", "+[core]"].join("\n"),
      ["--- /etc/passwd", "+++ /etc/passwd", "@@ -1,1 +1,1 @@", "+root"].join("\n"),
      [
        "diff --git a/escape-link/secret.txt b/escape-link/secret.txt",
        "--- a/escape-link/secret.txt",
        "+++ b/escape-link/secret.txt",
        "@@ -1,1 +1,1 @@",
        "-untouched",
        "+hacked",
      ].join("\n"),
      [
        "diff --git a/multi.txt b/multi.txt",
        "rename from multi.txt",
        "rename to ../outside.txt",
      ].join("\n"),
    ];

    for (const badPatch of unsafePatches) {
      const res = await call(WEB_GIT_METHODS.applyPatch, {
        sessionId: "s1",
        patch: badPatch,
        mode: "stage",
      });
      assert.equal(res.ok, false, `applyPatch should reject unsafe patch: ${badPatch}`);
      assert.equal(res.error.code, WEB_GIT_ERROR_CODES.invalidPath);
    }

    // Verify outside file was never modified
    assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "untouched\n");

    // 5. Reject oversized patch (> 1 MiB) and whitespace-only patch
    const oversizedPatch = `${hunk1Patch}\n${"a".repeat(1024 * 1024 + 16)}`;
    const oversizedRes = await call(WEB_GIT_METHODS.applyPatch, {
      sessionId: "s1",
      patch: oversizedPatch,
      mode: "stage",
    });
    assert.equal(oversizedRes.ok, false);
    assert.equal(oversizedRes.error.code, WEB_GIT_ERROR_CODES.invalidRequest);

    const emptyPatchRes = await call(WEB_GIT_METHODS.applyPatch, {
      sessionId: "s1",
      patch: "   \n  ",
      mode: "stage",
    });
    assert.equal(emptyPatchRes.ok, false);
    assert.equal(emptyPatchRes.error.code, WEB_GIT_ERROR_CODES.invalidRequest);

    // 6. Reject remote/read-only session and non-repo workspace
    const remoteRes = await call(WEB_GIT_METHODS.applyPatch, {
      sessionId: "web-remote:peer-1:thread-1",
      patch: hunk1Patch,
      mode: "stage",
    });
    assert.equal(remoteRes.ok, false);
    assert.equal(remoteRes.error.code, WEB_GIT_ERROR_CODES.remoteUnsupported);

    const nonRepoRes = await call(WEB_GIT_METHODS.applyPatch, {
      sessionId: "s2",
      patch: hunk1Patch,
      mode: "stage",
    });
    assert.equal(nonRepoRes.ok, false);
    assert.equal(nonRepoRes.error.code, WEB_GIT_ERROR_CODES.notRepo);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    await rm(nonRepo, { recursive: true, force: true });
  }
});

test("stashList, stashPush (paths + includeUntracked), commitFiles/diff on stash SHA, stashApply, stashPop, stashDrop, and ref validation", async () => {
  const repo = await initTempRepo("ch-web-git-stash-");
  try {
    await writeFile(join(repo, "a.txt"), "alpha base\n", "utf8");
    await writeFile(join(repo, "b.txt"), "beta base\n", "utf8");
    await runGit(repo, ["add", "-A"]);
    await runGit(repo, ["commit", "-m", "initial"]);

    const { call } = createHarness({ s1: repo });

    // Empty stash list initially
    const emptyRes = await call(WEB_GIT_METHODS.stashList, { sessionId: "s1" });
    assert.equal(emptyRes.ok, true);
    assert.deepEqual(webGitStashListResultSchema.parse(emptyRes.value).entries, []);

    // Edit a.txt, b.txt, and create an untracked file c.txt
    await writeFile(join(repo, "a.txt"), "alpha stashed\n", "utf8");
    await writeFile(join(repo, "b.txt"), "beta kept\n", "utf8");
    await writeFile(join(repo, "c.txt"), "untracked stashed\n", "utf8");

    // Stash only a.txt and untracked c.txt (leaving b.txt dirty in worktree)
    const pushRes = await call(WEB_GIT_METHODS.stashPush, {
      sessionId: "s1",
      message: "save alpha and c",
      paths: ["a.txt", "c.txt"],
      includeUntracked: true,
    });
    assert.equal(pushRes.ok, true);
    assert.equal(webGitOkResultSchema.parse(pushRes.value).ok, true);

    assert.equal(await readFile(join(repo, "a.txt"), "utf8"), "alpha base\n");
    assert.equal(await readFile(join(repo, "b.txt"), "utf8"), "beta kept\n");

    // stashList reflects the new entry with branch and custom message
    const listRes = await call(WEB_GIT_METHODS.stashList, { sessionId: "s1" });
    assert.equal(listRes.ok, true);
    const list = webGitStashListResultSchema.parse(listRes.value);
    assert.equal(list.entries.length, 1);
    const entry = list.entries[0]!;
    assert.equal(entry.ref, "stash@{0}");
    assert.equal(entry.index, 0);
    assert.equal(entry.branch, "main");
    assert.equal(entry.message, "save alpha and c");
    assert.ok(entry.sha.length >= 40);
    assert.ok(entry.authoredAt.length > 0);

    // commitFiles on the stash SHA includes both tracked a.txt and untracked c.txt
    const stashFilesRes = await call(WEB_GIT_METHODS.commitFiles, {
      sessionId: "s1",
      sha: entry.sha,
    });
    assert.equal(stashFilesRes.ok, true);
    const stashFiles = webGitCommitFilesResultSchema.parse(stashFilesRes.value);
    assert.equal(
      stashFiles.files.some((f) => f.path === "a.txt" && f.status === "modified"),
      true,
    );
    assert.equal(
      stashFiles.files.some((f) => f.path === "c.txt" && f.status === "added"),
      true,
    );

    // diff(scope: "commit") on stash SHA works for both tracked and untracked stashed files
    const stashTrackedDiffRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "a.txt",
      scope: "commit",
      commitSha: entry.sha,
    });
    assert.equal(stashTrackedDiffRes.ok, true);
    const stashTrackedDiff = webGitDiffResultSchema.parse(stashTrackedDiffRes.value);
    assert.match(stashTrackedDiff.patch, /\+alpha stashed/);
    assert.equal(stashTrackedDiff.oldContent, "alpha base\n");
    assert.equal(stashTrackedDiff.newContent, "alpha stashed\n");

    const stashUntrackedDiffRes = await call(WEB_GIT_METHODS.diff, {
      sessionId: "s1",
      path: "c.txt",
      scope: "commit",
      commitSha: entry.sha,
    });
    assert.equal(stashUntrackedDiffRes.ok, true);
    const stashUntrackedDiff = webGitDiffResultSchema.parse(stashUntrackedDiffRes.value);
    assert.equal(stashUntrackedDiff.status, "added");
    assert.match(stashUntrackedDiff.patch, /\+untracked stashed/);
    assert.equal(stashUntrackedDiff.oldContent, "");
    assert.equal(stashUntrackedDiff.newContent, "untracked stashed\n");

    // stashApply restores a.txt and c.txt while keeping stash@{0}
    const applyRes = await call(WEB_GIT_METHODS.stashApply, {
      sessionId: "s1",
      ref: "stash@{0}",
    });
    assert.equal(applyRes.ok, true);
    assert.equal(await readFile(join(repo, "a.txt"), "utf8"), "alpha stashed\n");
    assert.equal(await readFile(join(repo, "c.txt"), "utf8"), "untracked stashed\n");
    const listAfterApply = webGitStashListResultSchema.parse(
      (await call(WEB_GIT_METHODS.stashList, { sessionId: "s1" })).value,
    );
    assert.equal(listAfterApply.entries.length, 1);

    // stashDrop removes stash@{0}
    const dropRes = await call(WEB_GIT_METHODS.stashDrop, {
      sessionId: "s1",
      ref: "stash@{0}",
    });
    assert.equal(dropRes.ok, true);
    assert.equal(
      webGitStashListResultSchema.parse(
        (await call(WEB_GIT_METHODS.stashList, { sessionId: "s1" })).value,
      ).entries.length,
      0,
    );

    // Push a second stash and verify stashPop restores and removes it
    await call(WEB_GIT_METHODS.stashPush, {
      sessionId: "s1",
      message: "pop me",
      includeUntracked: true,
    });
    assert.equal(await readFile(join(repo, "b.txt"), "utf8"), "beta base\n");
    const popRes = await call(WEB_GIT_METHODS.stashPop, {
      sessionId: "s1",
      ref: "stash@{0}",
    });
    assert.equal(popRes.ok, true);
    assert.equal(await readFile(join(repo, "b.txt"), "utf8"), "beta kept\n");
    assert.equal(
      webGitStashListResultSchema.parse(
        (await call(WEB_GIT_METHODS.stashList, { sessionId: "s1" })).value,
      ).entries.length,
      0,
    );

    // Security: invalid stash refs rejected by schema
    for (const badRef of ["--exec=id", "HEAD", "stash@{0} --index", "stash@{abc}", "../0"]) {
      for (const method of [
        WEB_GIT_METHODS.stashApply,
        WEB_GIT_METHODS.stashPop,
        WEB_GIT_METHODS.stashDrop,
      ]) {
        const res = await call(method, { sessionId: "s1", ref: badRef });
        assert.equal(res.ok, false, `${method} should reject ${badRef}`);
        assert.equal(res.error.code, WEB_GIT_ERROR_CODES.invalidRequest);
      }
    }

    // Security: stashPush rejects path traversal and remote session
    const badPathPush = await call(WEB_GIT_METHODS.stashPush, {
      sessionId: "s1",
      paths: ["../outside.txt"],
    });
    assert.equal(badPathPush.ok, false);
    assert.equal(badPathPush.error.code, WEB_GIT_ERROR_CODES.invalidPath);

    const remotePush = await call(WEB_GIT_METHODS.stashPush, {
      sessionId: "web-remote:peer-1:thread-1",
    });
    assert.equal(remotePush.ok, false);
    assert.equal(remotePush.error.code, WEB_GIT_ERROR_CODES.remoteUnsupported);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("status detects in-progress merge conflicts and abortOperation cleanly restores or errors when idle", async () => {
  const repo = await initTempRepo("ch-web-git-abort-op-");
  try {
    await writeFile(join(repo, "conflict.txt"), "base\n", "utf8");
    await runGit(repo, ["add", "conflict.txt"]);
    await runGit(repo, ["commit", "-m", "base"]);

    await runGit(repo, ["checkout", "-b", "side"]);
    await writeFile(join(repo, "conflict.txt"), "side change\n", "utf8");
    await runGit(repo, ["add", "conflict.txt"]);
    await runGit(repo, ["commit", "-m", "side commit"]);

    await runGit(repo, ["checkout", "main"]);
    await writeFile(join(repo, "conflict.txt"), "main change\n", "utf8");
    await runGit(repo, ["add", "conflict.txt"]);
    await runGit(repo, ["commit", "-m", "main commit"]);

    const { call } = createHarness({ s1: repo });

    // No operation in progress -> status omits inProgressOperation, abortOperation returns commandFailed
    const idleStatus = webGitStatusResultSchema.parse(
      (await call(WEB_GIT_METHODS.status, { sessionId: "s1" })).value,
    );
    assert.equal(idleStatus.inProgressOperation, undefined);
    assert.equal(idleStatus.conflicted.length, 0);

    const idleAbort = await call(WEB_GIT_METHODS.abortOperation, { sessionId: "s1" });
    assert.equal(idleAbort.ok, false);
    assert.equal(idleAbort.error.code, WEB_GIT_ERROR_CODES.commandFailed);
    assert.equal(idleAbort.error.message, "No merge, rebase, cherry-pick, or revert in progress.");

    // Trigger a merge conflict
    await assert.rejects(runGit(repo, ["merge", "side"]));

    const conflictStatus = webGitStatusResultSchema.parse(
      (await call(WEB_GIT_METHODS.status, { sessionId: "s1" })).value,
    );
    assert.equal(conflictStatus.inProgressOperation, "merge");
    assert.ok(conflictStatus.conflicted.length > 0);
    assert.equal(conflictStatus.conflicted[0]?.path, "conflict.txt");

    // Abort the conflicted merge
    const abortRes = await call(WEB_GIT_METHODS.abortOperation, { sessionId: "s1" });
    assert.equal(abortRes.ok, true);
    assert.equal(webGitOkResultSchema.parse(abortRes.value).ok, true);

    const recoveredStatus = webGitStatusResultSchema.parse(
      (await call(WEB_GIT_METHODS.status, { sessionId: "s1" })).value,
    );
    assert.equal(recoveredStatus.inProgressOperation, undefined);
    assert.equal(recoveredStatus.conflicted.length, 0);
    assert.equal(await readFile(join(repo, "conflict.txt"), "utf8"), "main change\n");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("disabledReadHooksPath uses NUL on win32 and /dev/null on POSIX platforms", () => {
  assert.equal(disabledReadHooksPath("win32"), "NUL");
  assert.equal(disabledReadHooksPath("darwin"), "/dev/null");
  assert.equal(disabledReadHooksPath("linux"), "/dev/null");
});

test("discovers Git repositories across multiple workspace source folders", async () => {
  const repoA = await initTempRepo("ch-web-git-multi-a-");
  const repoB = await initTempRepo("ch-web-git-multi-b-");
  try {
    await writeFile(join(repoA, "web.ts"), "export const a = 1;\n", "utf8");
    await runGit(repoA, ["add", "-A"]);
    await runGit(repoA, ["commit", "-m", "init a"]);
    await writeFile(join(repoA, "web.ts"), "export const a = 2;\n", "utf8");

    await writeFile(join(repoB, "api.ts"), "export const b = 1;\n", "utf8");
    await runGit(repoB, ["add", "-A"]);
    await runGit(repoB, ["commit", "-m", "init b"]);
    await writeFile(join(repoB, "api.ts"), "export const b = 2;\n", "utf8");

    // Nested subrepo inside secondary root B must also be discovered.
    const nestedC = join(repoB, "nested-sub");
    await mkdir(nestedC, { recursive: true });
    await runGit(nestedC, ["init", "-b", "main"]);
    await runGit(nestedC, ["config", "user.name", "Test Author"]);
    await runGit(nestedC, ["config", "user.email", "test@example.com"]);
    await writeFile(join(nestedC, "c.ts"), "export const c = 1;\n", "utf8");
    await runGit(nestedC, ["add", "-A"]);
    await runGit(nestedC, ["commit", "-m", "init c"]);

    let currentRoots = [repoA, repoB];
    const rpc = new RpcRegistry();
    const git = new WebGit({
      fileWorkspaceRoot: (id) => (id === "multi" ? repoA : undefined),
      fileWorkspaceRoots: (id) => (id === "multi" ? currentRoots : []),
      ensureLocalWorkspaceRoot: async (id) => (id === "multi" ? repoA : undefined),
    });
    git.register(rpc);

    const reposRes = await rpc.dispatch(WEB_GIT_METHODS.repos, { args: { sessionId: "multi" } });
    assert.equal(reposRes.ok, true);
    const parsedRepos = webGitReposResultSchema.parse(reposRes.value);
    const discovered = new Set(
      await Promise.all(parsedRepos.repos.map((entry) => realpath(entry.repoRoot))),
    );
    assert.ok(discovered.has(await realpath(repoA)));
    assert.ok(discovered.has(await realpath(repoB)));
    assert.ok(discovered.has(await realpath(nestedC)));

    const statusB = await rpc.dispatch(WEB_GIT_METHODS.status, {
      args: { sessionId: "multi", repoPath: repoB },
    });
    assert.equal(statusB.ok, true);
    const parsedB = webGitStatusResultSchema.parse(statusB.value);
    assert.equal(parsedB.isGitRepo, true);
    assert.ok(parsedB.unstaged.some((entry) => entry.path === "api.ts"));

    // Removing repoB from workspace roots immediately invalidates the 3s allowed-repo cache.
    const ordinarySubdir = join(repoB, "selected");
    await mkdir(ordinarySubdir);
    currentRoots = [repoA, ordinarySubdir];
    const narrowed = await rpc.dispatch(WEB_GIT_METHODS.repos, { args: { sessionId: "multi" } });
    assert.equal(narrowed.ok, true);
    const narrowedRepos = webGitReposResultSchema.parse(narrowed.value);
    const canonicalB = await realpath(repoB);
    assert.ok(!narrowedRepos.repos.some((entry) => entry.repoRoot === canonicalB));
    currentRoots = [repoA, repoB];
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const racingGit = new WebGit({
      fileWorkspaceRoot: () => undefined,
      fileWorkspaceRoots: () => currentRoots,
      ensureLocalWorkspaceRoot: async () => {
        entered.resolve();
        await resume.promise;
        return repoA;
      },
    });
    const pending = racingGit.discoverRepos("multi");
    await entered.promise;
    currentRoots = [repoA];
    resume.resolve();
    const fresh = await pending;
    assert.ok(!fresh.repos.some((entry) => entry.repoRoot === canonicalB));

    // A write already waiting on discovery must also reject the obsolete permission.
    currentRoots = [repoA, repoB];
    const writeEntered = Promise.withResolvers<void>();
    const writeResume = Promise.withResolvers<void>();
    let workspaceLookups = 0;
    const writeGit = new WebGit({
      fileWorkspaceRoot: () => undefined,
      fileWorkspaceRoots: () => currentRoots,
      ensureLocalWorkspaceRoot: async () => {
        if (++workspaceLookups === 2) {
          writeEntered.resolve();
          await writeResume.promise;
        }
        return repoA;
      },
    });
    const pendingDiscard = writeGit.discard({
      sessionId: "multi",
      repoPath: repoB,
      paths: ["api.ts"],
    });
    await writeEntered.promise;
    currentRoots = [repoA];
    writeResume.resolve();
    await assert.rejects(pendingDiscard, { code: WEB_GIT_ERROR_CODES.invalidPath });
    assert.equal(await readFile(join(repoB, "api.ts"), "utf8"), "export const b = 2;\n");

    const revokedStatus = await rpc.dispatch(WEB_GIT_METHODS.status, {
      args: { sessionId: "multi", repoPath: repoB },
    });
    assert.equal(revokedStatus.ok, false);
    assert.equal(revokedStatus.error.code, WEB_GIT_ERROR_CODES.invalidPath);
  } finally {
    await rm(repoA, { recursive: true, force: true });
    await rm(repoB, { recursive: true, force: true });
  }
});

test("status refcounts caller AbortSignals so aborting one caller keeps sibling alive and aborting all aborts flight", async () => {
  const repo = await initTempRepo("ch-web-git-signal-");
  try {
    const releaseFirst = Promise.withResolvers<void>();
    const releaseSecond = Promise.withResolvers<void>();
    let resolveCalls = 0;
    const observedSignals: Array<AbortSignal | undefined> = [];
    const git = new WebGit({
      fileWorkspaceRoot: () => undefined,
      ensureLocalWorkspaceRoot: async () => {
        resolveCalls += 1;
        if (resolveCalls === 1) await releaseFirst.promise;
        else if (resolveCalls === 2) await releaseSecond.promise;
        return repo;
      },
    });
    const originalCompute = (
      git as unknown as {
        computeStatus: (root: string, signal?: AbortSignal) => Promise<WebGitStatusResult>;
      }
    ).computeStatus.bind(git);
    (
      git as unknown as {
        computeStatus: (root: string, signal?: AbortSignal) => Promise<WebGitStatusResult>;
      }
    ).computeStatus = (root, signal) => {
      observedSignals.push(signal);
      return originalCompute(root, signal);
    };

    const callerA = new AbortController();
    const callerB = new AbortController();
    const firstA = git.status("s1", callerA.signal);
    const firstB = git.status("s1", callerB.signal);
    callerA.abort();
    await assert.rejects(firstA, /Abort/iu);
    releaseFirst.resolve();
    const statusB = await firstB;
    assert.equal(statusB.isGitRepo, true);
    assert.equal(resolveCalls, 1);
    assert.equal(observedSignals[0]?.aborted, false);

    // When the sole caller aborts, the shared flight clears and a subsequent call starts fresh.
    const sole = new AbortController();
    const abortedCall = git.status("s1", sole.signal);
    sole.abort();
    await assert.rejects(abortedCall, /Abort/iu);
    releaseSecond.resolve();
    const recovered = await git.status("s1");
    assert.equal(recovered.isGitRepo, true);
    assert.equal(resolveCalls, 3);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("WebGit uses the selected WSL distribution for reads and writes without a shell", () => {
  const root = "\\\\wsl.localhost\\Ubuntu-20.04\\home\\user\\my repo";
  const paths = ["add", "--", "src/[a] $x.txt"];
  const write = gitCommand(root, paths, "write", "win32");
  assert.equal(write.file, "wsl.exe");
  assert.deepEqual(write.args.slice(0, 2), ["--distribution", "Ubuntu-20.04"]);
  assert.ok(write.args.includes("--exec"));
  assert.ok(write.args.includes("GIT_TERMINAL_PROMPT=0"));
  assert.ok(write.args.includes("--literal-pathspecs"));
  assert.deepEqual(write.args.slice(-5), ["-C", "/home/user/my repo", ...paths]);
  assert.ok(!write.args.some((arg) => arg.startsWith("core.hooksPath=")));

  const read = gitCommand("//wsl$/Debian/repo", ["status"], "read", "win32");
  assert.equal(read.file, "wsl.exe");
  assert.ok(read.args.includes("Debian"));
  assert.ok(read.args.includes("core.hooksPath=/dev/null"));
  assert.ok(read.args.includes("--no-optional-locks"));
  assert.deepEqual(read.args.slice(-3), ["-C", "/repo", "status"]);
  assert.equal(
    gitHostPath(root, "/home/user", "win32"),
    "\\\\wsl.localhost\\Ubuntu-20.04\\home\\user",
  );
  assert.equal(
    gitHostPath(root, "/tmp/wt/.git/MERGE_HEAD", "win32"),
    "\\\\wsl.localhost\\Ubuntu-20.04\\tmp\\wt\\.git\\MERGE_HEAD",
  );
  assert.equal(gitHostPath(root, ".git/MERGE_HEAD", "win32"), ".git/MERGE_HEAD");
});

// Simulate one UNC directory and the wsl.exe process, leaving native Git calls intact.
function mockWslProbe(t: TestContext, exitCode: 127 | 128) {
  const root = "\\\\wsl.localhost\\Debian\\repo";
  const platform = process.platform;
  const { stat, realpath, readdir } = fs;
  const { execFile } = childProcess;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", { value: platform });
  });
  Object.defineProperty(process, "platform", { value: "win32" });
  t.mock.method(fs, "realpath", async (path: string) => (path === root ? root : realpath(path)));
  t.mock.method(fs, "stat", (path: string) => stat(path === root ? tmpdir() : path));
  t.mock.method(fs, "readdir", async (path, options) =>
    path === root ? [] : readdir(path, options),
  );
  t.mock.method(childProcess, "execFile", (file, args, options, callback) => {
    if (file !== "wsl.exe") return execFile(file, args, options, callback);
    const stderr =
      exitCode === 127 ? "/usr/bin/env: git: No such file or directory" : "not a git repository";
    callback(
      Object.assign(new Error(stderr), { code: exitCode }),
      Buffer.alloc(0),
      Buffer.from(stderr),
    );
    return { stdin: null };
  });
  syncBuiltinESMExports();
  return root;
}

test("WebGit status reports missing Git in WSL (127) as a command failure", async (t) => {
  const { call } = createHarness({ wsl: mockWslProbe(t, 127) });
  const result = await call(WEB_GIT_METHODS.status, { sessionId: "wsl" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, WEB_GIT_ERROR_CODES.commandFailed);
  assert.match(result.error.message, /git: No such file/);
});

test("WebGit status treats a non-repository in WSL (128) as an empty result", async (t) => {
  const { call } = createHarness({ wsl: mockWslProbe(t, 128) });
  const result = await call(WEB_GIT_METHODS.status, { sessionId: "wsl" });
  assert.equal(result.ok, true);
  assert.equal(webGitStatusResultSchema.parse(result.value).isGitRepo, false);
});

test("WebGit isolates a failed extra WSL root and still discovers later repositories", async (t) => {
  const primary = await initTempRepo();
  t.after(() => rm(primary, { recursive: true, force: true }));
  const last = await initTempRepo();
  t.after(() => rm(last, { recursive: true, force: true }));
  const broken = mockWslProbe(t, 127);
  const git = new WebGit({
    fileWorkspaceRoot: () => primary,
    fileWorkspaceRoots: () => [primary, broken, last],
    ensureLocalWorkspaceRoot: async () => primary,
  });
  const result = webGitReposResultSchema.parse(await git.discoverRepos("multi"));
  assert.equal(result.defaultRepoRoot, await realpath(primary));
  assert.deepEqual(
    result.repos.map((repo) => repo.repoRoot),
    [await realpath(primary), await realpath(last)],
  );
  assert.equal(result.rootErrors?.[0]?.root, broken);
  assert.equal(result.rootErrors?.[0]?.code, WEB_GIT_ERROR_CODES.commandFailed);
  assert.match(result.rootErrors?.[0]?.message ?? "", /git: No such file/);
  assert.equal((await git.status("cold", undefined, last)).isGitRepo, true);
  await assert.rejects(git.status("multi", undefined, broken), {
    code: WEB_GIT_ERROR_CODES.commandFailed,
  });
});

test("WebGit keeps host Git for drives, other UNC shares and POSIX hosts", () => {
  assert.equal(isGitExitCode("git", 127), true);
  assert.equal(isGitExitCode("git", "ENOENT"), false);
  for (const root of [
    "C:\\repo",
    "\\\\server\\share\\repo",
    "\\\\wsl.localhost.example\\share\\repo",
  ]) {
    const { file, args } = gitCommand(root, ["status"], "read", "win32");
    assert.equal(file, "git");
    assert.ok(args.includes("core.hooksPath=NUL"));
    assert.deepEqual(args.slice(-3), ["-C", root, "status"]);
    assert.equal(gitHostPath(root, "C:/repo", "win32"), "C:/repo");
  }
  const posix = gitCommand("//wsl$/Debian/repo", ["status"], "read", "linux");
  assert.equal(posix.file, "git");
  assert.deepEqual(posix.args.slice(-3), ["-C", "//wsl$/Debian/repo", "status"]);
});
