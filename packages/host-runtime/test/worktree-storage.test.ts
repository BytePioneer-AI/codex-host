import { execFile } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  STORAGE_CACHE_CLEAN_METHOD,
  STORAGE_OPEN_FOLDER_METHOD,
  STORAGE_RPC_METHODS,
  STORAGE_SUMMARY_METHOD,
  WORKTREE_STORAGE_CLEAN_METHOD,
  WORKTREE_STORAGE_LIST_METHOD,
  WORKTREE_STORAGE_SETTINGS_GET_METHOD,
  WORKTREE_STORAGE_SETTINGS_SET_METHOD,
} from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CODEXHOST_WORKTREES_DIR_ENV,
  delegationWorktreeTarget,
  legacyManagedWorktreesRoot,
  managedWorktreesRoot,
} from "../src/delegation-worktree-paths.js";
import {
  DesktopControlRequests,
  type DesktopControlRequestHost,
} from "../src/desktop-control-requests.js";
import { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import { USAGE_CACHE_VERSION } from "../src/usage-statistics-store.js";
import {
  cleanManagedWorktrees,
  cleanStorageCache,
  clearWorktreeStorageSizeCache,
  getStorageSummary,
  getWorktreeStorageSettings,
  listManagedWorktrees,
  openStorageFolder,
  setWorktreeStorageSettings,
  type WorktreeStorageOptions,
} from "../src/worktree-storage.js";
import {
  measureDirectoryBytes,
  measureDirectoryBytesUncached,
  WORKTREE_SIZE_CACHE_FILE,
} from "../src/worktree-storage-sizing.js";

const mockState = vi.hoisted(() => ({
  execDu: null as null | typeof execFile,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const { promisify: nodePromisify } = await import("node:util");
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFileWrapper = ((...args: Parameters<typeof actual.execFile>) => {
    if (args[0] === "du" && mockState.execDu) {
      return mockState.execDu(...args);
    }
    return actual.execFile(...args);
  }) as typeof actual.execFile;
  const customPromisify = (actual.execFile as unknown as Record<symbol, unknown>)[
    nodePromisify.custom
  ];
  if (customPromisify) {
    Object.defineProperty(execFileWrapper, nodePromisify.custom, { value: customPromisify });
  }
  return {
    ...actual,
    execFile: execFileWrapper,
  };
});

const execFileAsync = promisify(execFile);
const TWO_DAYS_MS = 48 * 60 * 60 * 1000;

let tempRoot: string;
let dataDir: string;
let repoDir: string;
let env: NodeJS.ProcessEnv;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);
  return stdout.trim();
}

async function initRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.name", "Storage Test");
  await git(dir, "config", "user.email", "storage@example.invalid");
  await git(dir, "config", "commit.gpgsign", "false");
  await writeFile(path.join(dir, ".gitignore"), "node_modules/\ntarget/\n");
  await writeFile(path.join(dir, "README.md"), "hello\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "init");
}

async function createWorktreeAt(
  repo: string,
  targetPath: string,
  branch: string,
  options?: { ageMs?: number },
): Promise<string> {
  await mkdir(path.dirname(targetPath), { recursive: true });
  await git(repo, "worktree", "add", "-q", "-b", branch, targetPath);
  if (options?.ageMs) {
    const oldTime = new Date(Date.now() - options.ageMs);
    await utimes(targetPath, oldTime, oldTime);
  }
  return realpath(targetPath);
}

beforeEach(async () => {
  tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "codexhost-wt-storage-")));
  dataDir = path.join(tempRoot, "data");
  repoDir = path.join(tempRoot, "repo-alpha");
  env = { CODEXHOST_DATA_DIR: dataDir };
  await mkdir(dataDir, { recursive: true });
  await initRepo(repoDir);
});

afterEach(async () => {
  mockState.execDu = null;
  await rm(tempRoot, { recursive: true, force: true });
});

describe("worktree storage settings", () => {
  it("reads defaults, validates and persists custom directory, and honors env override", async () => {
    const initial = await getWorktreeStorageSettings(env);
    expect(initial.configuredDir).toBeNull();
    expect(initial.envOverrideDir).toBeNull();
    expect(initial.defaultDir).toBe(`${dataDir}-worktrees`);
    expect(initial.effectiveDir).toBe(`${dataDir}-worktrees`);
    expect(initial.legacyDir).toBe(path.join(dataDir, "worktrees"));

    const customDir = path.join(tempRoot, "custom-wt-root");
    const saved = await setWorktreeStorageSettings(
      { worktreesDir: customDir },
      { environment: env },
    );
    expect(saved.configuredDir).toBe(customDir);
    expect(saved.effectiveDir).toBe(customDir);
    expect(managedWorktreesRoot(env)).toBe(customDir);

    const envDir = path.join(tempRoot, "env-override-root");
    const overridden = await getWorktreeStorageSettings({
      ...env,
      [CODEXHOST_WORKTREES_DIR_ENV]: envDir,
    });
    expect(overridden.envOverrideDir).toBe(envDir);
    expect(overridden.configuredDir).toBe(customDir);
    expect(overridden.effectiveDir).toBe(envDir);

    const reset = await setWorktreeStorageSettings({ worktreesDir: null }, { environment: env });
    expect(reset.configuredDir).toBeNull();
    expect(reset.effectiveDir).toBe(`${dataDir}-worktrees`);
  });

  it("rejects forbidden or invalid custom worktree directories", async () => {
    const rootFs = path.parse(tempRoot).root;
    const insideDataDir = path.join(dataDir, "nested-wt");
    const insideRepo = path.join(repoDir, "sub-wt");
    const regularFile = path.join(tempRoot, "not-a-dir");
    await writeFile(regularFile, "file");

    for (const badPath of [
      rootFs,
      os.homedir(),
      os.tmpdir(),
      dataDir,
      insideDataDir,
      insideRepo,
      regularFile,
    ]) {
      await expect(
        setWorktreeStorageSettings({ worktreesDir: badPath }, { environment: env }),
      ).rejects.toThrow();
    }

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const readOnlyDir = path.join(tempRoot, "ro-parent");
      await mkdir(readOnlyDir, { recursive: true });
      await chmod(readOnlyDir, 0o555);
      try {
        await expect(
          setWorktreeStorageSettings(
            { worktreesDir: path.join(readOnlyDir, "wt") },
            { environment: env },
          ),
        ).rejects.toThrow(/not writable/i);
      } finally {
        await chmod(readOnlyDir, 0o755);
      }
    }
  });
});

describe("worktree storage scan and safe cleanup", () => {
  it("scans current and legacy pools with two-phase sizes and accurate status classification", async () => {
    const baseOpts: WorktreeStorageOptions = {
      environment: env,
      findProcessCwds: async () => [],
    };

    const mergedTarget = await delegationWorktreeTarget(repoDir, "feat-merged", env);
    const mergedPath = await createWorktreeAt(repoDir, mergedTarget.path, "feat-merged");
    await writeFile(path.join(mergedPath, "merged.txt"), "landed\n");
    await git(mergedPath, "add", "merged.txt");
    await git(mergedPath, "commit", "-m", "feat: merged work");
    await git(repoDir, "merge", "--ff-only", "feat-merged");
    // Switch main repo HEAD to a different branch to verify multi-ref default-branch detection.
    await git(repoDir, "checkout", "-b", "other-local-branch");
    await mkdir(path.join(mergedPath, "node_modules", "pkg"), { recursive: true });
    await writeFile(path.join(mergedPath, "node_modules", "pkg", "index.js"), "x".repeat(4096));
    const mergedOldTime = new Date(Date.now() - TWO_DAYS_MS);
    await utimes(mergedPath, mergedOldTime, mergedOldTime);

    const dirtyTarget = await delegationWorktreeTarget(repoDir, "feat-dirty", env);
    const dirtyPath = await createWorktreeAt(repoDir, dirtyTarget.path, "feat-dirty", {
      ageMs: TWO_DAYS_MS,
    });
    await writeFile(path.join(dirtyPath, "uncommitted.txt"), "wip\n");

    const activeTarget = await delegationWorktreeTarget(repoDir, "feat-active", env);
    const activePath = await createWorktreeAt(repoDir, activeTarget.path, "feat-active", {
      ageMs: TWO_DAYS_MS,
    });

    const recentTarget = await delegationWorktreeTarget(repoDir, "feat-recent", env);
    const recentPath = await createWorktreeAt(repoDir, recentTarget.path, "feat-recent");

    // Legacy worktree inside <dataDir>/worktrees with an unmerged commit.
    const legacyBucket = path.join(legacyManagedWorktreesRoot(env), "repo-alpha-deadbeef1234");
    const legacyPath = await createWorktreeAt(
      repoDir,
      path.join(legacyBucket, "feat-legacy"),
      "feat-legacy",
      { ageMs: TWO_DAYS_MS },
    );
    await writeFile(path.join(legacyPath, "committed.txt"), "keep branch\n");
    await git(legacyPath, "add", "committed.txt");
    await git(legacyPath, "commit", "-m", "work on legacy branch");
    const oldTime = new Date(Date.now() - TWO_DAYS_MS);
    await utimes(legacyPath, oldTime, oldTime);

    const optsWithActive: WorktreeStorageOptions = {
      ...baseOpts,
      activeWorktreePaths: [path.join(activePath, "subdir")],
    };

    // Phase 1: fast list without sizes
    const fast = await listManagedWorktrees({ includeSizes: false }, optsWithActive);
    expect(fast.sizesIncluded).toBe(false);
    expect(fast.totalBytes).toBeNull();
    expect(fast.cleanableBytes).toBeNull();
    expect(fast.totalCount).toBe(5);
    expect(fast.cleanableCount).toBe(2); // feat-merged + feat-legacy
    expect(fast.recentCleanCount).toBe(1); // feat-recent
    expect(fast.dirtyCount).toBe(1);
    expect(fast.activeCount).toBe(1);
    expect(fast.legacyCount).toBe(1);

    const byPath = new Map(fast.entries.map((entry) => [entry.path, entry]));
    expect(byPath.get(mergedPath)).toMatchObject({
      status: "clean-merged",
      isLegacyLocation: false,
      isRecent: false,
      sizeBytes: null,
    });
    expect(byPath.get(dirtyPath)).toMatchObject({ status: "dirty", isLegacyLocation: false });
    expect(byPath.get(activePath)).toMatchObject({ status: "active" });
    expect(byPath.get(recentPath)).toMatchObject({ status: "clean-merged", isRecent: true });
    expect(byPath.get(legacyPath)).toMatchObject({
      status: "clean",
      isLegacyLocation: true,
      isRecent: false,
    });

    // Phase 2: includeSizes populates accurate byte totals
    const sized = await listManagedWorktrees({ includeSizes: true }, optsWithActive);
    expect(sized.sizesIncluded).toBe(true);
    expect(sized.totalBytes).toBeGreaterThan(4096);
    expect(sized.cleanableBytes).toBeGreaterThan(4096);
    expect(sized.entries.find((e) => e.path === mergedPath)?.sizeBytes).toBeGreaterThanOrEqual(
      4096,
    );

    // Safe bulk clean: removes only clean non-recent worktrees (merged + legacy), keeps dirty/active/recent AND keeps local Git branches!
    const cleaned = await cleanManagedWorktrees({ mode: "safe" }, optsWithActive);
    expect(cleaned.removedCount).toBe(2);
    expect(cleaned.skippedCount).toBe(3);
    expect(cleaned.failedCount).toBe(0);
    expect(cleaned.freedBytes).toBeGreaterThanOrEqual(4096);
    expect(cleaned.prunedRepos).toContain(repoDir);

    await expect(lstat(mergedPath)).rejects.toThrow();
    await expect(lstat(legacyPath)).rejects.toThrow();
    // Legacy <dataDir>/worktrees removed once completely emptied.
    await expect(lstat(legacyManagedWorktreesRoot(env))).rejects.toThrow();
    // Skipped directories stay intact.
    expect((await lstat(dirtyPath)).isDirectory()).toBe(true);
    expect((await lstat(activePath)).isDirectory()).toBe(true);
    expect((await lstat(recentPath)).isDirectory()).toBe(true);
    // Local branches are NEVER deleted!
    expect(await git(repoDir, "branch", "--list", "feat-merged")).toContain("feat-merged");
    expect(await git(repoDir, "branch", "--list", "feat-legacy")).toContain("feat-legacy");

    // Single-path delete: active is ALWAYS rejected; dirty requires forceDirty: true.
    await expect(
      cleanManagedWorktrees({ paths: [activePath], forceDirty: true }, optsWithActive),
    ).rejects.toThrow(/active/i);
    await expect(cleanManagedWorktrees({ paths: [dirtyPath] }, optsWithActive)).rejects.toThrow(
      /uncommitted/i,
    );
    expect((await lstat(dirtyPath)).isDirectory()).toBe(true);

    const forced = await cleanManagedWorktrees(
      { paths: [dirtyPath], forceDirty: true },
      optsWithActive,
    );
    expect(forced.removedCount).toBe(1);
    await expect(lstat(dirtyPath)).rejects.toThrow();
    expect(await git(repoDir, "branch", "--list", "feat-dirty")).toContain("feat-dirty");

    // External path outside managed pools is strictly forbidden.
    await expect(
      cleanManagedWorktrees({ paths: [repoDir], forceDirty: true }, optsWithActive),
    ).rejects.toThrow(/not a recognized managed worktree/i);
  });
});

describe("storage summary, safe cache cleanup, and controlled folder open", () => {
  it("computes dataDir bytes excluding worktrees/ and cleans only safe cache categories", async () => {
    // Core user data that must NEVER be deleted
    await mkdir(path.join(dataDir, "roles"), { recursive: true });
    await writeFile(path.join(dataDir, "roles", "architect.json"), '{"name":"arch"}');
    await writeFile(path.join(dataDir, "external-threads.sqlite"), "sqlite-data");

    // Legacy worktrees directory that must be excluded from dataDirBytes
    await mkdir(path.join(dataDir, "worktrees", "huge-bucket", "wt"), { recursive: true });
    await writeFile(
      path.join(dataDir, "worktrees", "huge-bucket", "wt", "blob.bin"),
      "w".repeat(100_000),
    );

    // Safe caches: host-builds (1 running + 1 newest + 2 stale + 1 .preparing), old usage-statistics, recovery, backups
    const buildsDir = path.join(dataDir, "host-builds");
    const buildRunning = path.join(buildsDir, "aaa-running");
    const buildStale = path.join(buildsDir, "bbb-stale");
    const buildNewest = path.join(buildsDir, "ccc-newest");
    const buildPreparing = path.join(buildsDir, ".preparing-1234");
    for (const dir of [buildRunning, buildStale, buildNewest, buildPreparing]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "bundle.js"), "b".repeat(2048));
    }
    const now = Date.now();
    await utimes(buildRunning, new Date(now - 30_000), new Date(now - 30_000));
    await utimes(buildStale, new Date(now - 20_000), new Date(now - 20_000));
    await utimes(buildNewest, new Date(now - 1_000), new Date(now - 1_000));

    const oldUsage = path.join(dataDir, "usage-statistics", `v${USAGE_CACHE_VERSION - 1}`);
    const curUsage = path.join(dataDir, "usage-statistics", `v${USAGE_CACHE_VERSION}`);
    await mkdir(oldUsage, { recursive: true });
    await mkdir(curUsage, { recursive: true });
    await writeFile(path.join(oldUsage, "old.sqlite"), "u".repeat(3000));
    await writeFile(path.join(curUsage, "cur.sqlite"), "c".repeat(1000));

    await mkdir(path.join(dataDir, "recovery"), { recursive: true });
    await writeFile(path.join(dataDir, "recovery", "dump.log"), "r".repeat(1500));
    await mkdir(path.join(dataDir, "legacy-web"), { recursive: true });
    await writeFile(path.join(dataDir, "legacy-web", "old.js"), "l".repeat(1200));

    const opts: WorktreeStorageOptions = {
      environment: env,
      activeHostBuildDirs: [path.join(buildRunning, "app", "host-runtime.mjs")],
    };

    const fastSummary = await getStorageSummary({ includeSizes: false }, opts);
    expect(fastSummary.sizesIncluded).toBe(false);
    expect(fastSummary.dataDirBytes).toBeNull();
    expect(fastSummary.cleanableCacheBytes).toBeNull();
    expect(fastSummary.cleanableCacheCount).toBe(4);
    expect(fastSummary.hasLegacyWorktrees).toBe(true);

    const summary = await getStorageSummary({ includeSizes: true }, opts);
    expect(summary.sizesIncluded).toBe(true);
    expect(summary.hasLegacyWorktrees).toBe(true);
    // Must exclude legacy worktrees/ regardless of filesystem block size (e.g. 4 KiB ext4 under du -sk).
    expect(summary.dataDirBytes).not.toBeNull();
    expect(summary.dataDirBytes!).toBeGreaterThan(0);
    await writeFile(
      path.join(dataDir, "worktrees", "huge-bucket", "wt", "blob-extra.bin"),
      "x".repeat(200_000),
    );
    const summaryAfterExtraBlob = await getStorageSummary(
      { includeSizes: true, forceRefresh: true },
      opts,
    );
    expect(summaryAfterExtraBlob.dataDirBytes).toBe(summary.dataDirBytes);
    expect(summary.cleanableCacheCount).toBe(4); // buildStale + oldUsage + recovery + legacy-web
    expect(summary.cleanableCacheBytes).not.toBeNull();
    expect(summary.cleanableCacheBytes!).toBeGreaterThanOrEqual(2048 + 3000 + 1500 + 1200);

    // Subsequent fast summary hits the in-memory cache without re-crawling.
    const cachedSummary = await getStorageSummary({ includeSizes: false }, opts);
    expect(cachedSummary.sizesIncluded).toBe(true);
    expect(cachedSummary.dataDirBytes).toBe(summary.dataDirBytes);

    const cleaned = await cleanStorageCache({}, opts);
    expect(cleaned.removedCount).toBe(4);
    expect(cleaned.failedCount).toBe(0);
    expect(cleaned.freedBytes).toBe(summary.cleanableCacheBytes);

    // Core data, running build, newest build, .preparing dir, current usage cache, and legacy worktrees remain untouched!
    expect((await lstat(path.join(dataDir, "roles", "architect.json"))).isFile()).toBe(true);
    expect((await lstat(path.join(dataDir, "external-threads.sqlite"))).isFile()).toBe(true);
    expect((await lstat(buildRunning)).isDirectory()).toBe(true);
    expect((await lstat(buildNewest)).isDirectory()).toBe(true);
    expect((await lstat(buildPreparing)).isDirectory()).toBe(true);
    expect((await lstat(curUsage)).isDirectory()).toBe(true);
    expect((await lstat(path.join(dataDir, "worktrees"))).isDirectory()).toBe(true);

    // Stale caches were removed
    await expect(lstat(buildStale)).rejects.toThrow();
    await expect(lstat(oldUsage)).rejects.toThrow();
    await expect(lstat(path.join(dataDir, "recovery"))).rejects.toThrow();
    await expect(lstat(path.join(dataDir, "legacy-web"))).rejects.toThrow();
  });

  it("enforces strict folder open allowlist, blocks symlink escapes, and handles missing root gracefully", async () => {
    const openedSpecs: Array<{ command: string; args: readonly string[] }> = [];
    const opener = vi.fn(async (spec: { command: string; args: readonly string[] }) => {
      openedSpecs.push(spec);
    });
    const opts: WorktreeStorageOptions = { environment: env, opener };

    // 1. Opening non-existent default worktrees root returns not-found without opening $HOME or throwing.
    const defaultRoot = managedWorktreesRoot(env);
    const missing = await openStorageFolder({ path: defaultRoot }, opts);
    expect(missing).toEqual({ opened: false, resolvedPath: defaultRoot, reason: "not-found" });
    expect(opener).not.toHaveBeenCalled();

    // 2. Opening dataDir itself succeeds.
    const openedData = await openStorageFolder({ path: dataDir }, opts);
    expect(openedData.opened).toBe(true);
    expect(openedData.resolvedPath).toBe(await realpath(dataDir));
    expect(opener).toHaveBeenCalledTimes(1);

    // 3. Opening a managed worktree succeeds.
    const wtTarget = await delegationWorktreeTarget(repoDir, "open-me", env);
    const wtPath = await createWorktreeAt(repoDir, wtTarget.path, "open-me");
    const openedWt = await openStorageFolder({ path: wtPath }, opts);
    expect(openedWt.opened).toBe(true);
    expect(openedWt.resolvedPath).toBe(wtPath);

    // 4. Opening arbitrary external path or subdirectory of dataDir is rejected.
    await expect(openStorageFolder({ path: repoDir }, opts)).rejects.toThrow(
      /outside the allowed/i,
    );
    const dataSubdir = path.join(dataDir, "roles");
    await mkdir(dataSubdir, { recursive: true });
    await expect(openStorageFolder({ path: dataSubdir }, opts)).rejects.toThrow(
      /outside the allowed/i,
    );

    // 5. Symlink inside managed pool pointing outside allowlist is strictly blocked.
    if (process.platform !== "win32") {
      const escapeLink = path.join(wtTarget.parent, "escape-link");
      await symlink(repoDir, escapeLink);
      await expect(openStorageFolder({ path: escapeLink }, opts)).rejects.toThrow(
        /outside the allowed/i,
      );
    }

    // Sanity check method constants are referenced
    expect([
      WORKTREE_STORAGE_SETTINGS_GET_METHOD,
      WORKTREE_STORAGE_SETTINGS_SET_METHOD,
      WORKTREE_STORAGE_LIST_METHOD,
      WORKTREE_STORAGE_CLEAN_METHOD,
      STORAGE_SUMMARY_METHOD,
      STORAGE_CACHE_CLEAN_METHOD,
      STORAGE_OPEN_FOLDER_METHOD,
    ]).toHaveLength(7);
  });

  it("routes all storage RPC methods through DesktopControlRequests and SharedThreadBridge", async () => {
    const replies: unknown[] = [];
    const pending: Promise<void>[] = [];
    const hostStub = {
      environment: env,
      writeJson: async (value: unknown) => {
        replies.push(value);
      },
      dispatchReply: (_request: unknown, run: () => Promise<void>) => {
        pending.push(run());
      },
      diagnose: () => undefined,
      listActiveWorktreePaths: () => [],
      listKnownRepoPaths: () => [repoDir],
    } as unknown as DesktopControlRequestHost;

    const controller = new DesktopControlRequests(hostStub);
    const handled = await controller.handle({
      id: 1,
      method: WORKTREE_STORAGE_SETTINGS_GET_METHOD,
      params: {},
    });
    expect(handled).toBe(true);
    await Promise.all(pending);
    expect(replies[0]).toMatchObject({
      id: 1,
      result: {
        configuredDir: null,
        effectiveDir: `${dataDir}-worktrees`,
        dataDir,
      },
    });

    // Rejects invalid path with JSON-RPC -32602
    pending.length = 0;
    await controller.handle({
      id: 2,
      method: WORKTREE_STORAGE_SETTINGS_SET_METHOD,
      params: { worktreesDir: "relative/bad" },
    });
    await Promise.all(pending);
    expect(replies[1]).toMatchObject({ id: 2, error: { code: -32602 } });

    // Rejects forbidden external open-folder with -32003
    pending.length = 0;
    await controller.handle({
      id: 3,
      method: STORAGE_OPEN_FOLDER_METHOD,
      params: { path: repoDir },
    });
    await Promise.all(pending);
    expect(replies[2]).toMatchObject({ id: 3, error: { code: -32003 } });

    // SharedThreadBridge delegates all storage RPC methods when delegateCreates is true
    const bridge = new SharedThreadBridge({
      socketPath: path.join(tempRoot, "unused.sock"),
      delegateCreates: true,
    });
    for (const method of STORAGE_RPC_METHODS) {
      expect(bridge.handlesControl(method)).toBe(true);
    }
  });

  it("serializes concurrent single-worktree deletions for the same repository without Git lock errors", async () => {
    const targetA = await delegationWorktreeTarget(repoDir, "concurrent-a", env);
    const targetB = await delegationWorktreeTarget(repoDir, "concurrent-b", env);
    const wtA = await createWorktreeAt(repoDir, targetA.path, "concurrent-a");
    const wtB = await createWorktreeAt(repoDir, targetB.path, "concurrent-b");

    const opts: WorktreeStorageOptions = {
      environment: env,
      findProcessCwds: async () => [],
      knownRepoPaths: [repoDir],
    };

    const [resA, resB] = await Promise.all([
      cleanManagedWorktrees({ paths: [wtA] }, opts),
      cleanManagedWorktrees({ paths: [wtB] }, opts),
    ]);

    expect(resA.removedCount).toBe(1);
    expect(resA.failedCount).toBe(0);
    expect(resB.removedCount).toBe(1);
    expect(resB.failedCount).toBe(0);

    await expect(lstat(wtA)).rejects.toThrow();
    await expect(lstat(wtB)).rejects.toThrow();

    // Local Git branches are preserved in the main repository.
    const branches = await git(repoDir, "branch", "--list");
    expect(branches).toContain("concurrent-a");
    expect(branches).toContain("concurrent-b");
  });

  it("protects the live shared Host build dir from manual cache cleanup", async () => {
    const buildsDir = path.join(dataDir, "host-builds");
    const liveBuild = path.join(buildsDir, "aaa-live-shared-host");
    const staleBuild = path.join(buildsDir, "bbb-stale-build");
    const newestBuild = path.join(buildsDir, "ccc-newest-build");
    for (const dir of [liveBuild, staleBuild, newestBuild]) {
      await mkdir(path.join(dir, "app"), { recursive: true });
      await writeFile(path.join(dir, "app", "host-runtime.mjs"), "export {};");
    }
    const now = Date.now();
    await utimes(liveBuild, new Date(now - 30_000), new Date(now - 30_000));
    await utimes(staleBuild, new Date(now - 20_000), new Date(now - 20_000));
    await utimes(newestBuild, new Date(now - 1_000), new Date(now - 1_000));

    await writeFile(
      path.join(dataDir, "shared-host-ready.json"),
      JSON.stringify({
        pid: process.pid,
        runtime: path.join(liveBuild, "app", "host-runtime.mjs"),
      }),
    );

    const replies: Array<{ result?: { removedCount?: number; failedCount?: number } }> = [];
    const pending: Promise<void>[] = [];
    const hostStub = {
      environment: env,
      writeJson: async (value: unknown) => {
        replies.push(value as { result?: { removedCount?: number; failedCount?: number } });
      },
      dispatchReply: (_request: unknown, run: () => Promise<void>) => {
        pending.push(run());
      },
      diagnose: () => undefined,
    } as unknown as DesktopControlRequestHost;

    const controller = new DesktopControlRequests(hostStub);
    await controller.handle({ id: 10, method: STORAGE_CACHE_CLEAN_METHOD, params: {} });
    await Promise.all(pending);

    expect(replies[0]?.result?.removedCount).toBe(1);
    expect(replies[0]?.result?.failedCount).toBe(0);
    expect((await lstat(liveBuild)).isDirectory()).toBe(true);
    expect((await lstat(newestBuild)).isDirectory()).toBe(true);
    await expect(lstat(staleBuild)).rejects.toThrow();
  });

  it("never silently loses unique commits on a detached HEAD worktree", async () => {
    const wtTarget = await delegationWorktreeTarget(repoDir, "detached-unique", env);
    const wtPath = await createWorktreeAt(repoDir, wtTarget.path, "detached-tmp", {
      ageMs: TWO_DAYS_MS,
    });
    await git(wtPath, "checkout", "--detach");
    await git(repoDir, "branch", "-D", "detached-tmp");
    await writeFile(path.join(wtPath, "unique.txt"), "only-on-detached\n");
    await git(wtPath, "add", "unique.txt");
    await git(wtPath, "commit", "-m", "detached unique commit");
    const uniqueSha = await git(wtPath, "rev-parse", "HEAD");
    const oldTime = new Date(Date.now() - TWO_DAYS_MS);
    await utimes(wtPath, oldTime, oldTime);

    const opts: WorktreeStorageOptions = {
      environment: env,
      findProcessCwds: async () => [],
      knownRepoPaths: [repoDir],
    };

    const listed = await listManagedWorktrees({ includeSizes: false }, opts);
    const entry = listed.entries.find((item) => item.path === wtPath);
    expect(entry?.status).toBe("dirty");

    const safeResult = await cleanManagedWorktrees({ mode: "safe" }, opts);
    expect(safeResult.removedCount).toBe(0);
    expect(safeResult.items).toContainEqual({
      path: wtPath,
      status: "skipped",
      reason: "dirty",
    });
    expect((await lstat(wtPath)).isDirectory()).toBe(true);

    const forced = await cleanManagedWorktrees({ paths: [wtPath], forceDirty: true }, opts);
    expect(forced.removedCount).toBe(1);
    await expect(lstat(wtPath)).rejects.toThrow();

    const refs = await git(
      repoDir,
      "for-each-ref",
      `--contains=${uniqueSha}`,
      "--format=%(refname)",
    );
    expect(refs).toMatch(/^refs\/codexhost\/archived-worktrees\//u);
  });

  it("re-checks active occupancy immediately before removing each worktree", async () => {
    const wtTarget = await delegationWorktreeTarget(repoDir, "race-active", env);
    const wtPath = await createWorktreeAt(repoDir, wtTarget.path, "race-active", {
      ageMs: TWO_DAYS_MS,
    });
    let calls = 0;
    const opts: WorktreeStorageOptions = {
      environment: env,
      findProcessCwds: async () => [],
      knownRepoPaths: [repoDir],
      activeWorktreePaths: () => {
        calls += 1;
        return calls === 1 ? [] : [wtPath];
      },
    };

    const cleaned = await cleanManagedWorktrees({ mode: "safe" }, opts);
    expect(cleaned.removedCount).toBe(0);
    expect(cleaned.skippedCount).toBe(1);
    expect(cleaned.items).toContainEqual({
      path: wtPath,
      status: "skipped",
      reason: "active",
    });
    expect((await lstat(wtPath)).isDirectory()).toBe(true);
  });

  it("samples shared heavy dirs once per repo, persists mtime disk cache, and never falls back to JS on du timeout", async () => {
    const targetA = await delegationWorktreeTarget(repoDir, "sample-a", env);
    const targetB = await delegationWorktreeTarget(repoDir, "sample-b", env);
    const wtA = await createWorktreeAt(repoDir, targetA.path, "sample-a", { ageMs: TWO_DAYS_MS });
    const wtB = await createWorktreeAt(repoDir, targetB.path, "sample-b", { ageMs: TWO_DAYS_MS });

    for (const wt of [wtA, wtB]) {
      await mkdir(path.join(wt, "node_modules", "big"), { recursive: true });
      await writeFile(path.join(wt, "node_modules", "big", "bundle.js"), "x".repeat(8192));
    }

    const duCalls: Array<{ targets: readonly string[]; excludeNames?: readonly string[] }> = [];
    const runDu: WorktreeStorageOptions["runDu"] = async (targets, opts) => {
      duCalls.push({
        targets,
        ...(opts?.excludeNames ? { excludeNames: opts.excludeNames } : {}),
      });
      if (targets.some((t) => t.endsWith("node_modules"))) {
        return { status: "ok", bytes: 500_000_000 };
      }
      return { status: "ok", bytes: 10_000_000 };
    };

    const opts: WorktreeStorageOptions = {
      environment: env,
      platform: "darwin",
      findProcessCwds: async () => [],
      runDu,
    };

    // First call: samples node_modules ONCE across the two sibling worktrees -> sizesEstimated: true.
    const first = await listManagedWorktrees({ includeSizes: true }, opts);
    expect(first.sizesIncluded).toBe(true);
    expect(first.sizesEstimated).toBe(true);
    expect(first.totalBytes).toBe(1_020_000_000);
    expect(duCalls.filter((c) => c.targets.some((t) => t.endsWith("node_modules")))).toHaveLength(
      1,
    );
    expect((await lstat(path.join(dataDir, WORKTREE_SIZE_CACHE_FILE))).isFile()).toBe(true);

    // Clear in-memory cache and re-scan -> must hit persistent disk cache with ZERO du calls!
    clearWorktreeStorageSizeCache();
    duCalls.length = 0;
    const fromDisk = await listManagedWorktrees({ includeSizes: true }, opts);
    expect(fromDisk.sizesIncluded).toBe(true);
    expect(fromDisk.sizesEstimated).toBe(true);
    expect(fromDisk.totalBytes).toBe(1_020_000_000);
    expect(duCalls).toHaveLength(0);

    // Timeout on du must NEVER fall back to recursive JS traversal: returns null sizes instead.
    clearWorktreeStorageSizeCache();
    const timedOut = await listManagedWorktrees(
      { includeSizes: true, forceRefresh: true },
      {
        ...opts,
        runDu: async () => ({ status: "timeout" }),
      },
    );
    expect(timedOut.sizesIncluded).toBe(false);
    expect(timedOut.entries.every((e) => e.sizeBytes === null)).toBe(true);

    // ENOENT (du unavailable) still falls back to JS traversal cleanly.
    const jsFallback = await listManagedWorktrees(
      { includeSizes: true, forceRefresh: true },
      {
        ...opts,
        runDu: async () => ({ status: "unavailable" }),
      },
    );
    expect(jsFallback.sizesIncluded).toBe(true);
    expect(jsFallback.totalBytes).toBeGreaterThanOrEqual(16_384);
  });

  it("skips a timed-out dataDir subdirectory in getStorageSummary without failing or JS fallback", async () => {
    await mkdir(path.join(dataDir, "small-dir"), { recursive: true });
    await writeFile(path.join(dataDir, "small-dir", "a.txt"), "a".repeat(1024));
    await mkdir(path.join(dataDir, "huge-slow-dir"), { recursive: true });
    await writeFile(path.join(dataDir, "huge-slow-dir", "b.txt"), "b".repeat(50_000));

    const summary = await getStorageSummary(
      { includeSizes: true, forceRefresh: true },
      {
        environment: env,
        platform: "darwin",
        runDu: async (targets) => {
          if (targets.some((t) => t.endsWith("huge-slow-dir"))) {
            return { status: "timeout" };
          }
          return { status: "ok", bytes: 4096 };
        },
      },
    );

    expect(summary.sizesIncluded).toBe(true);
    expect(summary.sizesEstimated).toBe(true);
    expect(summary.dataDirBytes).toBe(4096);
  });

  it("stops deletion when aborted without skipping the live pre-delete active check", async () => {
    const wtTarget = await delegationWorktreeTarget(repoDir, "abort-active", env);
    const wtPath = await createWorktreeAt(repoDir, wtTarget.path, "abort-active", {
      ageMs: TWO_DAYS_MS,
    });
    const controller = new AbortController();
    const calls: boolean[] = [];
    const opts: WorktreeStorageOptions = {
      environment: env,
      knownRepoPaths: [repoDir],
      signal: controller.signal,
      findProcessCwds: async () => {
        calls.push(controller.signal.aborted);
        if (calls.length === 1) {
          // Abort right after initial scan completes, before pre-delete loop runs.
          controller.abort();
          return [];
        }
        return [wtPath];
      },
    };

    const cleaned = await cleanManagedWorktrees({ mode: "safe" }, opts);
    expect(cleaned.removedCount).toBe(0);
    expect((await lstat(wtPath)).isDirectory()).toBe(true);
  });

  it("preserves unrelated disk cache entries on forceRefresh and expires disk cache after 5 minutes", async () => {
    const targetA = await delegationWorktreeTarget(repoDir, "cache-keep-a", env);
    const targetB = await delegationWorktreeTarget(repoDir, "cache-keep-b", env);
    const wtA = await createWorktreeAt(repoDir, targetA.path, "cache-keep-a", {
      ageMs: TWO_DAYS_MS,
    });
    await createWorktreeAt(repoDir, targetB.path, "cache-keep-b", { ageMs: TWO_DAYS_MS });
    await mkdir(path.join(wtA, "node_modules", "lib"), { recursive: true });
    await writeFile(path.join(wtA, "node_modules", "lib", "data.bin"), "x".repeat(100));
    await mkdir(path.join(dataDir, "sample-dir"), { recursive: true });
    await writeFile(path.join(dataDir, "sample-dir", "item.bin"), "y".repeat(200));

    const cacheFile = path.join(dataDir, WORKTREE_SIZE_CACHE_FILE);
    const t0 = 1_700_000_000_000;
    const baseOpts: WorktreeStorageOptions = {
      environment: env,
      platform: "darwin",
      findProcessCwds: async () => [],
      now: () => t0,
      runDu: async () => ({ status: "unavailable" }),
    };

    const first = await listManagedWorktrees({ includeSizes: true }, baseOpts);
    expect(first.sizesIncluded).toBe(true);
    const beforeKeys = Object.keys(
      (JSON.parse(await readFile(cacheFile, "utf8")) as { entries: Record<string, unknown> })
        .entries,
    );
    expect(beforeKeys.some((key) => key.includes("cache-keep-a"))).toBe(true);

    // Refreshing dataDir summary with forceRefresh must keep existing worktree cache entries.
    await getStorageSummary({ includeSizes: true, forceRefresh: true }, baseOpts);
    const afterKeys = Object.keys(
      (JSON.parse(await readFile(cacheFile, "utf8")) as { entries: Record<string, unknown> })
        .entries,
    );
    expect(afterKeys.some((key) => key.includes("cache-keep-a"))).toBe(true);

    // Overwriting an existing nested file without changing directory mtime must be picked up after 6 minutes.
    await writeFile(path.join(wtA, "node_modules", "lib", "data.bin"), "z".repeat(10_000));
    clearWorktreeStorageSizeCache();
    const afterTtl = await listManagedWorktrees(
      { includeSizes: true },
      { ...baseOpts, now: () => t0 + 6 * 60 * 1000 },
    );
    expect(afterTtl.entries.find((e) => e.path === wtA)?.sizeBytes).toBeGreaterThanOrEqual(10_000);
  });

  it("skips estimated cache entries when allowEstimated is false and isolates aborted callers from in-flight measurements", async () => {
    const wtTarget = await delegationWorktreeTarget(repoDir, "inflight-iso", env);
    const wtPath = await createWorktreeAt(repoDir, wtTarget.path, "inflight-iso", {
      ageMs: TWO_DAYS_MS,
    });
    const otherTarget = await delegationWorktreeTarget(repoDir, "inflight-other", env);
    const otherPath = await createWorktreeAt(repoDir, otherTarget.path, "inflight-other", {
      ageMs: TWO_DAYS_MS,
    });
    await mkdir(path.join(wtPath, "node_modules"), { recursive: true });
    await writeFile(path.join(wtPath, "node_modules", "a.bin"), "a".repeat(200));
    await mkdir(path.join(otherPath, "node_modules"), { recursive: true });
    await writeFile(path.join(otherPath, "node_modules", "b.bin"), "b".repeat(8000));
    // Ensure otherPath is strictly newer so it is deterministically picked as the heavy-dir sample
    // regardless of filesystem mtime granularity or readdir order.
    const olderTime = new Date(Date.now() - TWO_DAYS_MS);
    const newerTime = new Date(Date.now() - TWO_DAYS_MS / 2);
    await utimes(wtPath, olderTime, olderTime);
    await utimes(otherPath, newerTime, newerTime);

    // Populate an estimated cache entry via repo sampling.
    clearWorktreeStorageSizeCache();
    await listManagedWorktrees(
      { includeSizes: true, forceRefresh: true },
      {
        environment: env,
        platform: "darwin",
        findProcessCwds: async () => [],
        runDu: async (targets) => ({
          status: "ok",
          bytes: targets.some((t) => t.endsWith("node_modules")) ? 999_000 : 1_000,
        }),
      },
    );
    const exactBytes = await measureDirectoryBytes(wtPath, {
      platform: "darwin",
      allowEstimated: false,
      runDu: async () => ({ status: "ok", bytes: 12_345 }),
    });
    expect(exactBytes).toBe(12_345);

    // Caller A aborts its signal while caller B (no signal) measures the same path.
    clearWorktreeStorageSizeCache();
    const controller = new AbortController();
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const runDu: WorktreeStorageOptions["runDu"] = async (_targets, duOpts) => {
      if (duOpts?.signal) {
        await gateA;
        return duOpts.signal.aborted ? { status: "aborted" } : { status: "ok", bytes: 1 };
      }
      return { status: "ok", bytes: 54_321 };
    };
    const promiseA = measureDirectoryBytes(wtPath, {
      platform: "darwin",
      signal: controller.signal,
      runDu,
    });
    const promiseB = measureDirectoryBytes(wtPath, { platform: "darwin", runDu });
    controller.abort();
    releaseA();
    expect(await promiseA).toBeNull();
    expect(await promiseB).toBe(54_321);
  });

  it("includes deep nested node_modules beyond heavy-dir discovery depth during multi-worktree scans", async () => {
    const targetA = await delegationWorktreeTarget(repoDir, "deep-nm-a", env);
    const targetB = await delegationWorktreeTarget(repoDir, "deep-nm-b", env);
    const wtA = await createWorktreeAt(repoDir, targetA.path, "deep-nm-a", { ageMs: TWO_DAYS_MS });
    const wtB = await createWorktreeAt(repoDir, targetB.path, "deep-nm-b", { ageMs: TWO_DAYS_MS });
    for (const wt of [wtA, wtB]) {
      await mkdir(path.join(wt, "node_modules"), { recursive: true });
      await writeFile(path.join(wt, "node_modules", "root.bin"), "r".repeat(100));
      await mkdir(path.join(wt, "packages", "client", "ui", "node_modules"), { recursive: true });
      await writeFile(
        path.join(wt, "packages", "client", "ui", "node_modules", "deep.bin"),
        "d".repeat(10_000),
      );
    }

    clearWorktreeStorageSizeCache();
    const res = await listManagedWorktrees(
      { includeSizes: true, forceRefresh: true },
      {
        environment: env,
        platform: "darwin",
        findProcessCwds: async () => [],
        runDu: async () => ({ status: "unavailable" }),
      },
    );
    expect(res.sizesIncluded).toBe(true);
    for (const entry of res.entries) {
      expect(entry.sizeBytes).toBeGreaterThanOrEqual(10_100);
    }
  });

  it("chunks large du target lists within ARG_MAX bounds and turns synchronous spawn errors into null without JS fallback", async () => {
    const wtDir = path.join(tempRoot, "many-siblings-wt");
    await mkdir(path.join(wtDir, "apps", "web", "node_modules"), { recursive: true });
    await writeFile(path.join(wtDir, "apps", "web", "node_modules", "skip.bin"), "s".repeat(4096));
    const fileCount = 1200;
    const fileNamePrefix = "sibling-entry-name-with-padding-";
    const writeBatchSize = 32;
    for (let start = 0; start < fileCount; start += writeBatchSize) {
      const end = Math.min(start + writeBatchSize, fileCount);
      await Promise.all(
        Array.from({ length: end - start }, (_, offset) =>
          writeFile(path.join(wtDir, `${fileNamePrefix}${start + offset}.txt`), "x"),
        ),
      );
    }

    const batches: string[][] = [];
    mockState.execDu = ((_cmd: unknown, args: unknown, _opts: unknown, cb: unknown) => {
      const argList = args as readonly string[];
      const sepIndex = argList.indexOf("--");
      const targetArgs = sepIndex >= 0 ? argList.slice(sepIndex + 1) : [...argList];
      batches.push(targetArgs);
      const callback = cb as (error: Error | null, stdout: string, stderr: string) => void;
      queueMicrotask(() => {
        const output = targetArgs.map((target) => `1\t${target}`).join("\n");
        callback(null, output, "");
      });
      return undefined;
    }) as unknown as typeof execFile;

    const totalBytes = await measureDirectoryBytesUncached(wtDir, {
      excludeRelativePaths: ["apps/web/node_modules"],
      platform: "darwin",
    });

    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) {
      expect(batch.length).toBeLessThanOrEqual(512);
      const batchBytes = batch.reduce((sum, item) => sum + Buffer.byteLength(item, "utf8") + 16, 0);
      expect(batchBytes).toBeLessThanOrEqual(64 * 1024);
    }
    const seenTargets = batches.flat();
    expect(seenTargets).toHaveLength(fileCount);
    expect(seenTargets.some((target) => target.endsWith("node_modules"))).toBe(false);
    expect(totalBytes).toBe(fileCount * 1024);

    // Synchronous spawn E2BIG must be converted to a failed measurement (null), not thrown or JS-traversed.
    mockState.execDu = (() => {
      const err = new Error("spawn E2BIG") as NodeJS.ErrnoException;
      err.code = "E2BIG";
      throw err;
    }) as unknown as typeof execFile;

    const failedBytes = await measureDirectoryBytesUncached(wtDir, {
      excludeRelativePaths: ["apps/web/node_modules"],
      platform: "darwin",
    });
    expect(failedBytes).toBeNull();
  });
});
