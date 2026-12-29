import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
  WORKTREE_CREATE_METHOD,
  WORKTREE_DRAFT_INSPECT_METHOD,
  WORKTREE_DRAFT_SET_METHOD,
  WORKTREE_INSPECT_METHOD,
  type SessionWorktreeInfo,
} from "@codexhost/shared-contracts";
import { ChSessions } from "../src/ch-sessions.ts";
import { shouldReopenDraftAfterStartError } from "../src/ch-draft-worktree.ts";
import { invalidateSessionWorktreeCache, readSessionWorktreeInfo } from "../src/ch-worktree.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcError, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";
import { FakeChHost } from "./support/ch-host.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

it("readSessionWorktreeInfo detects linked worktrees without spawning git and skips normal repos", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-wt-info-"));
  t.after(() => {
    invalidateSessionWorktreeCache();
    rmSync(root, { recursive: true, force: true });
  });

  const plainDir = join(root, "plain");
  mkdirSync(plainDir, { recursive: true });
  assert.equal(await readSessionWorktreeInfo(plainDir), null);

  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.name", "Test User");
  git(repoDir, "config", "user.email", "test@example.com");
  writeFileSync(join(repoDir, "a.txt"), "hello\n", "utf8");
  git(repoDir, "add", "a.txt");
  git(repoDir, "commit", "-m", "init");

  // Main working tree (.git directory) returns null
  assert.equal(await readSessionWorktreeInfo(repoDir), null);

  // Managed linked worktree
  const managedPool = join(root, "managed-pool");
  const managedWt = join(managedPool, "repo-abc123", "feat-demo");
  mkdirSync(join(managedPool, "repo-abc123"), { recursive: true });
  git(repoDir, "worktree", "add", "-b", "feat/demo", managedWt, "HEAD");

  const env = { ...process.env, CODEXHOST_WORKTREES_DIR: managedPool };
  invalidateSessionWorktreeCache();
  const managedInfo = await readSessionWorktreeInfo(managedWt, env);
  assert.ok(managedInfo);
  assert.equal(managedInfo.branch, "feat/demo");
  assert.equal(managedInfo.detached, false);
  assert.equal(managedInfo.managed, true);
  assert.equal(realpathSync(managedInfo.mainRepoRoot!), realpathSync(repoDir));

  // Unmanaged detached linked worktree
  const unmanagedWt = join(root, "unmanaged-wt");
  git(repoDir, "worktree", "add", "--detach", unmanagedWt, "HEAD");
  const detachedInfo = await readSessionWorktreeInfo(unmanagedWt, env);
  assert.ok(detachedInfo);
  assert.equal(detachedInfo.branch, undefined);
  assert.equal(detachedInfo.detached, true);
  assert.match(detachedInfo.headSha ?? "", /^[0-9a-f]{7}$/u);
  assert.equal(detachedInfo.managed, false);

  // #2735 default sibling root (`${CODEXHOST_DATA_DIR}-worktrees`) and persisted `worktree-storage-v1.json`
  const customDataDir = join(root, "custom-ch-data");
  const siblingDefaultPool = `${customDataDir}-worktrees`;
  const siblingWt = join(siblingDefaultPool, "repo-abc123", "feat-sibling");
  mkdirSync(join(siblingDefaultPool, "repo-abc123"), { recursive: true });
  git(repoDir, "worktree", "add", "-b", "feat/sibling", siblingWt, "HEAD");

  const persistedPool = join(root, "persisted-custom-pool");
  const persistedWt = join(persistedPool, "repo-abc123", "feat-persisted");
  mkdirSync(join(persistedPool, "repo-abc123"), { recursive: true });
  git(repoDir, "worktree", "add", "-b", "feat/persisted", persistedWt, "HEAD");
  mkdirSync(customDataDir, { recursive: true });
  writeFileSync(
    join(customDataDir, "worktree-storage-v1.json"),
    JSON.stringify({ version: 1, worktreesDir: persistedPool }),
    "utf8",
  );

  const dataDirEnv = { ...process.env, CODEXHOST_DATA_DIR: customDataDir };
  delete dataDirEnv.CODEXHOST_WORKTREES_DIR;
  invalidateSessionWorktreeCache();
  const siblingInfo = await readSessionWorktreeInfo(siblingWt, dataDirEnv);
  assert.equal(siblingInfo?.managed, true);
  const persistedInfo = await readSessionWorktreeInfo(persistedWt, dataDirEnv);
  assert.equal(persistedInfo?.managed, true);

  // Submodule directory without commondir returns null; linked worktree under .git/modules/* with valid commondir is detected
  const plainSubmodule = join(root, "plain-submodule");
  const plainSubGitDir = join(repoDir, ".git", "modules", "plain-sub");
  mkdirSync(plainSubmodule, { recursive: true });
  mkdirSync(plainSubGitDir, { recursive: true });
  writeFileSync(join(plainSubmodule, ".git"), `gitdir: ${plainSubGitDir}\n`, "utf8");
  assert.equal(await readSessionWorktreeInfo(plainSubmodule, dataDirEnv), null);

  const subWt = join(root, "submodule-linked-wt");
  const subWtGitDir = join(plainSubGitDir, "worktrees", "sub-wt");
  mkdirSync(subWt, { recursive: true });
  mkdirSync(subWtGitDir, { recursive: true });
  writeFileSync(join(subWtGitDir, "commondir"), "../..\n", "utf8");
  writeFileSync(join(subWtGitDir, "HEAD"), "ref: refs/heads/sub-feat\n", "utf8");
  writeFileSync(join(subWt, ".git"), `gitdir: ${subWtGitDir}\n`, "utf8");
  const subWtInfo = await readSessionWorktreeInfo(subWt, dataDirEnv);
  assert.equal(subWtInfo?.branch, "sub-feat");
});

it("readSessionWorktreeInfo deduplicates concurrent async lookups, reuses 30s TTL cache, and invalidates subpaths", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-wt-cache-"));
  t.after(() => {
    invalidateSessionWorktreeCache();
    rmSync(root, { recursive: true, force: true });
  });

  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.name", "Test User");
  git(repoDir, "config", "user.email", "test@example.com");
  writeFileSync(join(repoDir, "a.txt"), "hello\n", "utf8");
  git(repoDir, "add", "a.txt");
  git(repoDir, "commit", "-m", "init");

  const wtA = join(root, "wt-a");
  const wtB = join(root, "wt-b");
  git(repoDir, "worktree", "add", "-b", "feat/alpha", wtA, "HEAD");
  git(repoDir, "worktree", "add", "-b", "feat/beta", wtB, "HEAD");
  const nestedInA = join(wtA, "packages", "sub");
  mkdirSync(nestedInA, { recursive: true });

  invalidateSessionWorktreeCache();

  // 1. Concurrent reads for the same cwd share the exact same in-flight promise.
  const p1 = readSessionWorktreeInfo(wtA);
  const p2 = readSessionWorktreeInfo(wtA);
  assert.equal(
    p1,
    p2,
    "concurrent async lookups for the same cwd must share one in-flight promise",
  );
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1?.branch, "feat/alpha");
  assert.deepEqual(r1, r2);

  // 2. Concurrent lookups across duplicates, undefined entries, and subdirectories stay bounded and cached.
  await Promise.all(
    [undefined, wtA, wtB, wtB, nestedInA, repoDir].map((cwd) => readSessionWorktreeInfo(cwd)),
  );
  assert.equal((await readSessionWorktreeInfo(wtB))?.branch, "feat/beta");
  assert.equal((await readSessionWorktreeInfo(nestedInA))?.branch, "feat/alpha");
  assert.equal(await readSessionWorktreeInfo(repoDir), null);

  // 3. Cached value is reused within TTL (30s) until explicitly invalidated; invalidating the
  //    worktree root also invalidates cached nested subdirectories inside that worktree.
  git(wtA, "checkout", "-b", "feat/alpha-v2");
  assert.equal((await readSessionWorktreeInfo(wtA))?.branch, "feat/alpha");
  assert.equal((await readSessionWorktreeInfo(nestedInA))?.branch, "feat/alpha");

  invalidateSessionWorktreeCache(wtA);
  assert.equal((await readSessionWorktreeInfo(wtA))?.branch, "feat/alpha-v2");
  assert.equal((await readSessionWorktreeInfo(nestedInA))?.branch, "feat/alpha-v2");
});

it("readSessionWorktreeInfo re-reads after in-flight invalidation including canonical alias paths", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-wt-inflight-inv-"));
  t.after(() => {
    invalidateSessionWorktreeCache();
    rmSync(root, { recursive: true, force: true });
  });

  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.name", "Test User");
  git(repoDir, "config", "user.email", "test@example.com");
  writeFileSync(join(repoDir, "a.txt"), "hello\n", "utf8");
  git(repoDir, "add", "a.txt");
  git(repoDir, "commit", "-m", "init");

  const wtReal = join(root, "wt-real");
  git(repoDir, "worktree", "add", "-b", "feat/v1", wtReal, "HEAD");
  const gitfile = readFileSync(join(wtReal, ".git"), "utf8");
  const gitDir = gitfile.match(/^gitdir:\s*(.+)$/mu)?.[1]?.trim();
  assert.ok(gitDir);
  const headPath = join(gitDir, "HEAD");

  const wtAlias = join(root, "wt-alias");
  symlinkSync(wtReal, wtAlias, process.platform === "win32" ? "junction" : "dir");

  // 1. Direct invalidation while lookup is in flight must not return a stale result to the caller.
  invalidateSessionWorktreeCache();
  const directPending = readSessionWorktreeInfo(wtReal);
  writeFileSync(headPath, "ref: refs/heads/feat/v2\n", "utf8");
  invalidateSessionWorktreeCache(wtReal);
  const directAfter = readSessionWorktreeInfo(wtReal);
  assert.notEqual(
    directPending,
    directAfter,
    "invalidation must detach the superseded direct in-flight lookup",
  );
  assert.equal((await directPending)?.branch, "feat/v2");
  assert.equal((await directAfter)?.branch, "feat/v2");

  // 2. Invalidating the canonical target while an alias lookup is in flight must prevent stale cache population.
  writeFileSync(headPath, "ref: refs/heads/feat/alias-v1\n", "utf8");
  invalidateSessionWorktreeCache();
  const aliasPending = readSessionWorktreeInfo(wtAlias);
  writeFileSync(headPath, "ref: refs/heads/feat/alias-v2\n", "utf8");
  invalidateSessionWorktreeCache(wtReal);
  assert.equal((await aliasPending)?.branch, "feat/alias-v2");
  assert.equal((await readSessionWorktreeInfo(wtAlias))?.branch, "feat/alias-v2");
});

it("shouldReopenDraftAfterStartError retains draft lock on unknown worktree disconnect", () => {
  const draft = { worktree: { mode: "worktree" as const } };
  assert.equal(
    shouldReopenDraftAfterStartError(draft, new RpcError("host/disconnected", "lost"), false),
    false,
  );
  assert.equal(
    shouldReopenDraftAfterStartError(
      draft,
      new RpcError("host/disconnected", "not sent", { requestNotSent: true }),
      false,
    ),
    true,
  );
  assert.equal(
    shouldReopenDraftAfterStartError(draft, new RpcError("host/rejected", "branch exists"), false),
    true,
  );
  assert.equal(
    shouldReopenDraftAfterStartError(
      { ...draft, started: { thread: { id: "t1" } } },
      new RpcError("host/disconnected", "lost"),
      true,
    ),
    true,
  );
});

it("ChSessions supports draft Local/Worktree toggle, first-send worktree creation, and failure recovery", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-draft-wt-"));
  const repoDir = join(root, "repo");
  const wtDir = join(root, "managed-pool", "repo-1234", "feat-test");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(join(root, "managed-pool", "repo-1234"), { recursive: true });
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.name", "Test User");
  git(repoDir, "config", "user.email", "test@example.com");
  writeFileSync(join(repoDir, "a.txt"), "hello\n", "utf8");
  git(repoDir, "add", "a.txt");
  git(repoDir, "commit", "-m", "init");

  const host = new FakeChHost();
  const baseRequest = host.request.bind(host);
  const createCalls: Record<string, unknown>[] = [];
  let failNextCreate = false;

  host.request = async <R>(method: string, params: Record<string, unknown>): Promise<R> => {
    if (method === WORKTREE_INSPECT_METHOD) {
      return {
        isGitRepo: true,
        hasCommits: true,
        hasHeadCommit: true,
        autoInitGitSupported: true,
        isLinkedWorktree: false,
        isManagedWorktree: false,
        branch: "main",
        detached: false,
        headSha: "1234567",
        mainRepoRoot: repoDir,
        worktreeRoot: repoDir,
      } as R;
    }
    if (method === WORKTREE_CREATE_METHOD) {
      createCalls.push(params);
      if (failNextCreate) {
        failNextCreate = false;
        throw new RpcError("host/rejected", "Git branch already exists: feat/clash");
      }
      git(repoDir, "worktree", "add", "-b", String(params.branch ?? "codex/wt-1"), wtDir, "HEAD");
      return {
        path: wtDir,
        branch: String(params.branch ?? "codex/wt-1"),
        base: "HEAD",
        mainRepoRoot: repoDir,
      } as R;
    }
    return baseRequest<R>(method, params);
  };

  const workspaces = new Workspaces(new DataDir(root), root);
  const events = new EventHub(root);
  const sessions = new ChSessions(host, workspaces, events);
  t.after(async () => {
    invalidateSessionWorktreeCache();
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });

  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());

  const created = await rpc.dispatch("session/create", {
    args: { request: { cwd: repoDir } },
  });
  assert.ok(created.ok);
  const { sessionId } = created.value as { sessionId: string };

  // Inspect draft worktree eligibility
  const inspected = await rpc.dispatch(WORKTREE_DRAFT_INSPECT_METHOD, {
    args: { request: { sessionId } },
  });
  assert.ok(inspected.ok);
  assert.equal((inspected.value as { branch?: string }).branch, "main");

  // Default projection is Local
  const initialProj = await rpc.dispatch("session/projections", {
    args: { request: { sessionId } },
  });
  assert.ok(initialProj.ok);
  assert.deepEqual(
    (initialProj.value as { values: { draftWorktree: unknown } }).values.draftWorktree,
    { mode: "local" },
  );

  // Switch to Worktree with base and colliding branch first -> verify failure reopens draft
  const setFail = await rpc.dispatch(WORKTREE_DRAFT_SET_METHOD, {
    args: {
      request: { sessionId, mode: "worktree", base: "main", branch: "feat/clash" },
    },
  });
  assert.ok(setFail.ok);

  failNextCreate = true;
  const failedPrompt = await rpc.dispatch("session/prompt", {
    args: { request: { sessionId, content: [{ type: "text", text: "Hello" }] } },
  });
  assert.ok(!failedPrompt.ok);
  assert.equal(createCalls.length, 1);
  assert.ok(!host.requests.some((r) => r.method === "thread/start"));

  // Draft stays editable after pre-thread/start worktree failure: update branch and send again
  const setOk = await rpc.dispatch(WORKTREE_DRAFT_SET_METHOD, {
    args: {
      request: { sessionId, mode: "worktree", base: "main", branch: "feat/single-chat" },
    },
  });
  assert.ok(setOk.ok);
  assert.deepEqual(setOk.value, {
    draftWorktree: { mode: "worktree", base: "main", branch: "feat/single-chat" },
  });

  const sent = await rpc.dispatch("session/prompt", {
    args: { request: { sessionId, content: [{ type: "text", text: "Implement feature" }] } },
  });
  assert.ok(sent.ok);
  assert.equal(createCalls.length, 2);
  assert.equal(createCalls[1]?.base, "main");
  assert.equal(createCalls[1]?.branch, "feat/single-chat");
  assert.equal(createCalls[1]?.autoInitGit, false);

  const threadStart = host.requests.find((r) => r.method === "thread/start");
  assert.ok(threadStart);
  assert.equal(threadStart.params.cwd, wtDir);

  // Subsequent session list summary and authoritative session projections expose worktreeInfo
  const listed = await rpc.dispatch("session/list", { args: { request: {} } });
  assert.ok(listed.ok);
  const items = (
    listed.value as {
      items: Array<{
        sessionId: string;
        cwd?: string;
        projections?: { values?: { worktreeInfo?: SessionWorktreeInfo | null } };
      }>;
    }
  ).items;
  const wtSession = items.find((item) => item.cwd === wtDir);
  assert.ok(wtSession);
  assert.equal(wtSession.projections?.values?.worktreeInfo?.branch, "feat/single-chat");

  const openedProj = await rpc.dispatch("session/projections", {
    args: { request: { sessionId: wtSession.sessionId } },
  });
  assert.ok(openedProj.ok);
  assert.equal(
    (openedProj.value as { values: { worktreeInfo?: SessionWorktreeInfo | null } }).values
      .worktreeInfo?.branch,
    "feat/single-chat",
  );
});
