import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  WEB_GIT_ERROR_CODES,
  WEB_GIT_METHODS,
  webGitBranchesResultSchema,
  webGitCommitFilesResultSchema,
  webGitDiffResultSchema,
  webGitLogResultSchema,
  webGitReposResultSchema,
  webGitStatusResultSchema,
} from "@codexhost/shared-contracts";
import {
  PEER_GIT_READONLY_HEADER,
  sanitizeRemoteGitErrorMessage,
  servePeerGitReadonly,
  type PeerGitReadonlyDeps,
} from "../src/peer-git-readonly-http.ts";
import { DataDir } from "../src/store.ts";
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

async function initTempRepo(dir: string, branch = "main"): Promise<void> {
  await mkdir(dir, { recursive: true });
  await runGit(dir, ["init", "-b", branch]);
  await runGit(dir, ["config", "user.name", "Test Author"]);
  await runGit(dir, ["config", "user.email", "test@example.com"]);
  await runGit(dir, ["config", "core.autocrlf", "false"]);
}

async function withServer(
  deps: PeerGitReadonlyDeps,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    if (pathname === "/api/peer/v1/git/rpc") {
      void servePeerGitReadonly(req, res, deps);
      return;
    }
    res.writeHead(404).end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  try {
    await run(`http://127.0.0.1:${addr.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

async function postPeerGit(
  baseUrl: string,
  method: string,
  args: Record<string, unknown>,
  rpcId = "rpc-1",
): Promise<{
  status: number;
  header: string | null;
  json: {
    type: string;
    rpcId: string;
    result:
      | { ok: true; value: unknown }
      | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };
  };
}> {
  const res = await fetch(`${baseUrl}/api/peer/v1/git/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId,
      method,
      payload: { args },
    }),
  });
  const json = (await res.json()) as {
    type: string;
    rpcId: string;
    result:
      | { ok: true; value: unknown }
      | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };
  };
  return { status: res.status, header: res.headers.get(PEER_GIT_READONLY_HEADER), json };
}

test("Peer read-only Git RPC serves multi-repo discovery, status, branches, paginated log, commitFiles, and diffs while blocking manual repos and writes", async () => {
  const outer = await mkdtemp(join(tmpdir(), "ch-peer-git-ro-"));
  const workspaceRepo = join(outer, "workspace");
  const subRepo = join(workspaceRepo, "packages", "sub-lib");
  const linkedWt = join(outer, "linked-wt");
  const manualRepo = join(outer, "manual-external");
  const outsideRepo = join(outer, "outside-secret-repo");
  const dataRoot = join(outer, "data");

  try {
    await initTempRepo(workspaceRepo, "feature/remote");
    await writeFile(join(workspaceRepo, "app.ts"), "export const v = 1;\n", "utf8");
    await runGit(workspaceRepo, ["add", "app.ts"]);
    await runGit(workspaceRepo, ["commit", "-m", "initial commit"]);
    const firstSha = await runGit(workspaceRepo, ["rev-parse", "HEAD"]);

    await writeFile(join(workspaceRepo, "app.ts"), "export const v = 2;\n", "utf8");
    await runGit(workspaceRepo, ["add", "app.ts"]);
    await runGit(workspaceRepo, ["commit", "-m", "second commit"]);
    const secondSha = await runGit(workspaceRepo, ["rev-parse", "HEAD"]);

    await runGit(workspaceRepo, ["branch", "release/v1"]);
    await runGit(workspaceRepo, ["worktree", "add", "-b", "wt/preview", linkedWt]);

    // Staged + unstaged + untracked changes in workspaceRepo
    await writeFile(join(workspaceRepo, "app.ts"), "export const v = 3;\n", "utf8");
    await runGit(workspaceRepo, ["add", "app.ts"]);
    await writeFile(join(workspaceRepo, "app.ts"), "export const v = 4;\n", "utf8");
    await writeFile(join(workspaceRepo, "notes.txt"), "untracked line\n", "utf8");

    // Sub-repository inside workspace
    await initTempRepo(subRepo, "sub-main");
    await writeFile(join(subRepo, "lib.ts"), "export const sub = true;\n", "utf8");
    await runGit(subRepo, ["add", "lib.ts"]);
    await runGit(subRepo, ["commit", "-m", "init subrepo"]);

    // Manually added local external repo (must be excluded on remote read-only)
    await initTempRepo(manualRepo, "manual-branch");
    await writeFile(join(manualRepo, "manual.txt"), "manual\n", "utf8");
    await runGit(manualRepo, ["add", "manual.txt"]);
    await runGit(manualRepo, ["commit", "-m", "init manual"]);

    // Unrelated outside repo
    await initTempRepo(outsideRepo, "secret-branch");
    await writeFile(join(outsideRepo, "secret.txt"), "secret\n", "utf8");
    await runGit(outsideRepo, ["add", "secret.txt"]);
    await runGit(outsideRepo, ["commit", "-m", "init outside"]);

    const webGit = new WebGit(
      {
        fileWorkspaceRoot: (id) => (id === "thread-1" ? workspaceRepo : undefined),
        ensureLocalWorkspaceRoot: async (id) => (id === "thread-1" ? workspaceRepo : undefined),
      },
      { dataDir: new DataDir(dataRoot) },
    );
    // Register manualRepo locally on the Peer host; remote read-only must NOT expose it.
    await webGit.addRepo("thread-1", manualRepo);

    const canonicalWorkspace = await realpath(workspaceRepo);
    const canonicalSub = await realpath(subRepo);
    const canonicalWt = await realpath(linkedWt);
    const canonicalManual = await realpath(manualRepo);
    const canonicalOutside = await realpath(outsideRepo);

    await withServer(
      {
        enabled: true,
        webGit,
        resolveWorkspaceRoot: (id) => (id === "thread-1" ? workspaceRepo : undefined),
      },
      async (baseUrl) => {
        // 1. repos excludes manual repos and forces canWrite: false, removable: false
        const reposRes = await postPeerGit(baseUrl, WEB_GIT_METHODS.repos, {
          sessionId: "thread-1",
        });
        assert.equal(reposRes.status, 200);
        assert.equal(reposRes.header, "1");
        assert.equal(reposRes.json.result.ok, true);
        const repos = webGitReposResultSchema.parse(reposRes.json.result.value);
        const roots = repos.repos.map((r) => r.repoRoot);
        assert.ok(roots.includes(canonicalWorkspace));
        assert.ok(roots.includes(canonicalSub));
        assert.ok(roots.includes(canonicalWt));
        assert.ok(
          !roots.includes(canonicalManual),
          "manual repo must be excluded from remote repos",
        );
        assert.ok(!roots.includes(canonicalOutside));
        for (const repo of repos.repos) {
          assert.equal(repo.canWrite, false);
          assert.equal(repo.removable, false);
        }

        // 2. status returns staged, unstaged, untracked with canWrite: false
        const statusRes = await postPeerGit(baseUrl, WEB_GIT_METHODS.status, {
          sessionId: "thread-1",
        });
        assert.equal(statusRes.json.result.ok, true);
        const status = webGitStatusResultSchema.parse(statusRes.json.result.value);
        assert.equal(status.isGitRepo, true);
        assert.equal(status.canWrite, false);
        assert.equal(status.branch, "feature/remote");
        assert.ok(status.staged.some((f) => f.path === "app.ts"));
        assert.ok(status.unstaged.some((f) => f.path === "app.ts"));
        assert.ok(status.unstaged.some((f) => f.path === "notes.txt" && f.status === "untracked"));

        // 3. Multi-repo selection queries subrepo independently
        const subStatusRes = await postPeerGit(baseUrl, WEB_GIT_METHODS.status, {
          sessionId: "thread-1",
          repoPath: canonicalSub,
        });
        assert.equal(subStatusRes.json.result.ok, true);
        const subStatus = webGitStatusResultSchema.parse(subStatusRes.json.result.value);
        assert.equal(subStatus.branch, "sub-main");
        assert.equal(subStatus.canWrite, false);

        // 4. branches lists current and local branches
        const branchesRes = await postPeerGit(baseUrl, WEB_GIT_METHODS.branches, {
          sessionId: "thread-1",
        });
        assert.equal(branchesRes.json.result.ok, true);
        const branches = webGitBranchesResultSchema.parse(branchesRes.json.result.value);
        assert.equal(branches.current, "feature/remote");
        assert.ok(branches.local.some((b) => b.name === "release/v1"));

        // 5. Paginated log (limit + skip)
        const page1Res = await postPeerGit(baseUrl, WEB_GIT_METHODS.log, {
          sessionId: "thread-1",
          limit: 1,
          skip: 0,
          all: false,
        });
        assert.equal(page1Res.json.result.ok, true);
        const page1 = webGitLogResultSchema.parse(page1Res.json.result.value);
        assert.equal(page1.commits.length, 1);
        assert.equal(page1.commits[0]?.sha, secondSha);
        assert.equal(page1.hasMore, true);

        const page2Res = await postPeerGit(baseUrl, WEB_GIT_METHODS.log, {
          sessionId: "thread-1",
          limit: 1,
          skip: 1,
          all: false,
        });
        assert.equal(page2Res.json.result.ok, true);
        const page2 = webGitLogResultSchema.parse(page2Res.json.result.value);
        assert.equal(page2.commits.length, 1);
        assert.equal(page2.commits[0]?.sha, firstSha);
        assert.equal(page2.hasMore, false);

        // 6. commitFiles
        const commitFilesRes = await postPeerGit(baseUrl, WEB_GIT_METHODS.commitFiles, {
          sessionId: "thread-1",
          sha: secondSha,
        });
        assert.equal(commitFilesRes.json.result.ok, true);
        const commitFiles = webGitCommitFilesResultSchema.parse(commitFilesRes.json.result.value);
        assert.equal(commitFiles.sha, secondSha);
        assert.ok(commitFiles.files.some((f) => f.path === "app.ts"));

        // 7. diffs: staged, unstaged, untracked, commit
        const stagedDiffRes = await postPeerGit(baseUrl, WEB_GIT_METHODS.diff, {
          sessionId: "thread-1",
          path: "app.ts",
          scope: "staged",
        });
        assert.equal(stagedDiffRes.json.result.ok, true);
        const stagedDiff = webGitDiffResultSchema.parse(stagedDiffRes.json.result.value);
        assert.match(stagedDiff.patch, /\+export const v = 3;/);

        const commitDiffRes = await postPeerGit(baseUrl, WEB_GIT_METHODS.diff, {
          sessionId: "thread-1",
          path: "app.ts",
          scope: "commit",
          commitSha: secondSha,
        });
        assert.equal(commitDiffRes.json.result.ok, true);
        const commitDiff = webGitDiffResultSchema.parse(commitDiffRes.json.result.value);
        assert.match(commitDiff.patch, /\+export const v = 2;/);

        const untrackedDiffRes = await postPeerGit(baseUrl, WEB_GIT_METHODS.diff, {
          sessionId: "thread-1",
          path: "notes.txt",
          scope: "unstaged",
        });
        assert.equal(untrackedDiffRes.json.result.ok, true);
        const untrackedDiff = webGitDiffResultSchema.parse(untrackedDiffRes.json.result.value);
        assert.equal(untrackedDiff.status, "untracked");
        assert.match(untrackedDiff.patch, /\+untracked line/);

        // 8. Rejects manual and unrelated outside repo paths
        for (const forbiddenRepo of [canonicalManual, canonicalOutside, join(outer, "missing")]) {
          const denied = await postPeerGit(baseUrl, WEB_GIT_METHODS.status, {
            sessionId: "thread-1",
            repoPath: forbiddenRepo,
          });
          assert.equal(denied.json.result.ok, false);
          assert.equal(denied.json.result.error.code, WEB_GIT_ERROR_CODES.invalidPath);
        }

        // 9. Rejects all write/mutation Git methods and arbitrary non-Git methods
        const writeMethods = [
          WEB_GIT_METHODS.stage,
          WEB_GIT_METHODS.unstage,
          WEB_GIT_METHODS.discard,
          WEB_GIT_METHODS.applyPatch,
          WEB_GIT_METHODS.commit,
          WEB_GIT_METHODS.push,
          WEB_GIT_METHODS.pull,
          WEB_GIT_METHODS.checkout,
          WEB_GIT_METHODS.addRepo,
          WEB_GIT_METHODS.removeRepo,
          WEB_GIT_METHODS.removeWorktree,
          WEB_GIT_METHODS.stashPush,
          WEB_GIT_METHODS.stashApply,
          WEB_GIT_METHODS.stashPop,
          WEB_GIT_METHODS.stashDrop,
          WEB_GIT_METHODS.abortOperation,
        ];
        for (const method of writeMethods) {
          const rejected = await postPeerGit(baseUrl, method, { sessionId: "thread-1" });
          assert.equal(rejected.json.result.ok, false, `${method} must be rejected`);
          assert.equal(rejected.json.result.error.code, WEB_GIT_ERROR_CODES.remoteUnsupported);
        }

        for (const arbitrary of ["terminal/create", "session/prompt", "git/exec"]) {
          const rejected = await postPeerGit(baseUrl, arbitrary, { sessionId: "thread-1" });
          assert.equal(rejected.json.result.ok, false);
          assert.equal(rejected.json.result.error.code, WEB_GIT_ERROR_CODES.invalidRequest);
        }
      },
    );
  } finally {
    await rm(outer, { recursive: true, force: true });
  }
});

test("Peer read-only Git enforces session authorization, non-repo reporting, symlink confinement, pagination bounds, and response caps", async () => {
  const outer = await mkdtemp(join(tmpdir(), "ch-peer-git-sec-"));
  const repoDir = join(outer, "repo");
  const nonGitDir = join(outer, "plain-dir");
  const secretFile = join(outer, "outside-secret.txt");

  try {
    await initTempRepo(repoDir, "main");
    await writeFile(join(repoDir, "ok.txt"), "hello\n", "utf8");
    await writeFile(join(repoDir, "big.txt"), `${"x".repeat(400)}\n`.repeat(20), "utf8");
    await runGit(repoDir, ["add", "ok.txt"]);
    await runGit(repoDir, ["commit", "-m", "init"]);
    await mkdir(nonGitDir, { recursive: true });
    await writeFile(secretFile, "TOP_SECRET_CREDENTIAL\n", "utf8");

    // Attempt to create symlinks escaping repoDir or pointing into .git (skip only if OS forbids symlinks)
    let symlinkCreated = false;
    let dotGitSymlinkCreated = false;
    try {
      await symlink(secretFile, join(repoDir, "escape-link.txt"));
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    try {
      await symlink(join(repoDir, ".git", "config"), join(repoDir, "dotgit-config-link.txt"));
      dotGitSymlinkCreated = true;
    } catch {
      dotGitSymlinkCreated = false;
    }

    const roots: Record<string, string> = {
      "thread-repo": repoDir,
      "thread-nongit": nonGitDir,
      "thread-empty": "",
    };
    const webGit = new WebGit({
      fileWorkspaceRoot: (id) => roots[id],
      ensureLocalWorkspaceRoot: async (id) => roots[id],
    });

    await withServer(
      {
        enabled: true,
        webGit,
        resolveWorkspaceRoot: (id) => roots[id],
        maxResponseBytes: 1500,
      },
      async (baseUrl) => {
        // Unauthorized / unknown threadId -> git/permission-denied
        const unknownRes = await postPeerGit(baseUrl, WEB_GIT_METHODS.repos, {
          sessionId: "unknown-thread",
        });
        assert.equal(unknownRes.json.result.ok, false);
        assert.equal(unknownRes.json.result.error.code, WEB_GIT_ERROR_CODES.permissionDenied);

        // Nested remote / draft thread IDs rejected
        for (const badId of [
          "web-remote:remote-peer:p1:t1",
          "remote-control:t1",
          "remote-peer:p1",
          "draft-123",
        ]) {
          const nestedRes = await postPeerGit(baseUrl, WEB_GIT_METHODS.repos, {
            sessionId: badId,
          });
          assert.equal(nestedRes.json.result.ok, false);
          assert.equal(nestedRes.json.result.error.code, WEB_GIT_ERROR_CODES.invalidRequest);
        }

        // Non-Git directory cleanly distinguishes not-repo
        const nonGitRepos = await postPeerGit(baseUrl, WEB_GIT_METHODS.repos, {
          sessionId: "thread-nongit",
        });
        assert.equal(nonGitRepos.json.result.ok, true);
        const parsedNonGitRepos = webGitReposResultSchema.parse(nonGitRepos.json.result.value);
        assert.equal(parsedNonGitRepos.repos.length, 0);
        assert.equal(parsedNonGitRepos.reason, "not-repo");

        const nonGitStatus = await postPeerGit(baseUrl, WEB_GIT_METHODS.status, {
          sessionId: "thread-nongit",
        });
        assert.equal(nonGitStatus.json.result.ok, true);
        const parsedNonGitStatus = webGitStatusResultSchema.parse(nonGitStatus.json.result.value);
        assert.equal(parsedNonGitStatus.isGitRepo, false);
        assert.equal(parsedNonGitStatus.reason, "not-repo");

        const nonGitBranches = await postPeerGit(baseUrl, WEB_GIT_METHODS.branches, {
          sessionId: "thread-nongit",
        });
        assert.equal(nonGitBranches.json.result.ok, false);
        assert.equal(nonGitBranches.json.result.error.code, WEB_GIT_ERROR_CODES.notRepo);

        // Empty workspace reports no-workspace
        const emptyRepos = await postPeerGit(baseUrl, WEB_GIT_METHODS.repos, {
          sessionId: "thread-empty",
        });
        assert.equal(emptyRepos.json.result.ok, true);
        assert.equal(
          webGitReposResultSchema.parse(emptyRepos.json.result.value).reason,
          "no-workspace",
        );

        // Traversal, Windows NTFS .git variants (8.3 short names, trailing dots/ADS), & internal .git paths rejected
        for (const badPath of [
          "../outside-secret.txt",
          ".git/config",
          ".git./config",
          ".git /config",
          ".git:$INDEX_ALLOCATION/config",
          "GIT~1/config",
          "git~2/config",
          "/etc/passwd",
          "a\\b.txt",
        ]) {
          const badDiff = await postPeerGit(baseUrl, WEB_GIT_METHODS.diff, {
            sessionId: "thread-repo",
            path: badPath,
            scope: "unstaged",
          });
          assert.equal(badDiff.json.result.ok, false);
          assert.equal(badDiff.json.result.error.code, WEB_GIT_ERROR_CODES.invalidPath);
        }

        // Symlink escaping repo root is rejected without leaking outside file contents
        if (symlinkCreated) {
          const symlinkDiff = await postPeerGit(baseUrl, WEB_GIT_METHODS.diff, {
            sessionId: "thread-repo",
            path: "escape-link.txt",
            scope: "unstaged",
          });
          assert.equal(symlinkDiff.json.result.ok, false);
          assert.equal(symlinkDiff.json.result.error.code, WEB_GIT_ERROR_CODES.invalidPath);
          assert.doesNotMatch(JSON.stringify(symlinkDiff.json), /TOP_SECRET_CREDENTIAL/u);
        }

        // Internal symlink pointing into .git/config is also rejected
        if (dotGitSymlinkCreated) {
          const dotGitLinkDiff = await postPeerGit(baseUrl, WEB_GIT_METHODS.diff, {
            sessionId: "thread-repo",
            path: "dotgit-config-link.txt",
            scope: "unstaged",
          });
          assert.equal(dotGitLinkDiff.json.result.ok, false);
          assert.equal(dotGitLinkDiff.json.result.error.code, WEB_GIT_ERROR_CODES.invalidPath);
        }

        // Aborted client TCP connection mid-POST body resolves cleanly without unhandled rejection
        const parsedUrl = new URL(baseUrl);
        await new Promise<void>((resolveReset) => {
          const sock = netConnect(Number(parsedUrl.port), "127.0.0.1", () => {
            sock.write(
              "POST /api/peer/v1/git/rpc HTTP/1.1\r\n" +
                `Host: 127.0.0.1:${parsedUrl.port}\r\n` +
                "Content-Type: application/json\r\n" +
                "Content-Length: 2048\r\n\r\n" +
                '{"partial":',
            );
            setTimeout(() => {
              sock.resetAndDestroy();
              resolveReset();
            }, 25);
          });
          sock.on("error", () => resolveReset());
        });
        await new Promise((r) => setTimeout(r, 40));

        // Oversized diff response degrades cleanly to tooLarge: true within maxResponseBytes
        const bigDiff = await postPeerGit(baseUrl, WEB_GIT_METHODS.diff, {
          sessionId: "thread-repo",
          path: "big.txt",
          scope: "unstaged",
          force: true,
        });
        assert.equal(bigDiff.json.result.ok, true);
        const parsedBigDiff = webGitDiffResultSchema.parse(bigDiff.json.result.value);
        assert.equal(parsedBigDiff.tooLarge, true);
        assert.equal(parsedBigDiff.patch, "");
        assert.ok(parsedBigDiff.truncatedReason);

        // Pagination bounds rejected
        const overLimit = await postPeerGit(baseUrl, WEB_GIT_METHODS.log, {
          sessionId: "thread-repo",
          limit: 500,
        });
        assert.equal(overLimit.json.result.ok, false);
        assert.equal(overLimit.json.result.error.code, WEB_GIT_ERROR_CODES.invalidRequest);

        const overSkip = await postPeerGit(baseUrl, WEB_GIT_METHODS.log, {
          sessionId: "thread-repo",
          skip: 200_000,
        });
        assert.equal(overSkip.json.result.ok, false);
        assert.equal(overSkip.json.result.error.code, WEB_GIT_ERROR_CODES.invalidRequest);

        // Non-POST returns 405
        const getRes = await fetch(`${baseUrl}/api/peer/v1/git/rpc`, { method: "GET" });
        assert.equal(getRes.status, 405);

        // Oversized request body returns 413
        const bigBodyRes = await fetch(`${baseUrl}/api/peer/v1/git/rpc`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "x".repeat(70 * 1024),
        });
        assert.equal(bigBodyRes.status, 413);

        // UNC, device, mixed-slash, and relative repoPath values are rejected immediately before realpath
        for (const badRepoPath of [
          "\\\\192.0.2.1\\share\\repo",
          "//192.0.2.1/share/repo",
          "/\\192.0.2.1/share/repo",
          "\\\\?\\C:\\Windows\\System32",
          "relative/repo",
        ]) {
          const startedAt = Date.now();
          const uncRes = await postPeerGit(baseUrl, WEB_GIT_METHODS.status, {
            sessionId: "thread-repo",
            repoPath: badRepoPath,
          });
          assert.equal(uncRes.json.result.ok, false);
          assert.equal(uncRes.json.result.error.code, WEB_GIT_ERROR_CODES.invalidPath);
          assert.ok(
            Date.now() - startedAt < 2_000,
            `UNC/relative repoPath ${badRepoPath} must fail fast without network probe`,
          );
        }

        // Empty allowlist (non-git session) also rejects arbitrary repoPath immediately
        const nonGitUncRes = await postPeerGit(baseUrl, WEB_GIT_METHODS.status, {
          sessionId: "thread-nongit",
          repoPath: "\\\\192.0.2.1\\share\\repo",
        });
        assert.equal(nonGitUncRes.json.result.ok, false);
        assert.equal(nonGitUncRes.json.result.error.code, WEB_GIT_ERROR_CODES.invalidPath);

        // Credential sanitizer scrubs both user:pass@ and single-token HTTPS URLs without mangling query emails
        const scrubbed = sanitizeRemoteGitErrorMessage(
          "fatal: https://ghp_singleToken456@github.com/org/repo.git and https://alice:pass123@git.example.com/a.git?contact=a@b.com Bearer tok_999",
        );
        assert.doesNotMatch(scrubbed, /ghp_singleToken456|pass123|tok_999/u);
        assert.match(scrubbed, /https:\/\/\*\*\*@github\.com\/org\/repo\.git/u);
        assert.match(scrubbed, /https:\/\/\*\*\*@git\.example\.com\/a\.git\?contact=a@b\.com/u);
        assert.match(scrubbed, /Bearer \[redacted\]/u);
      },
    );
  } finally {
    await rm(outer, { recursive: true, force: true });
  }
});
