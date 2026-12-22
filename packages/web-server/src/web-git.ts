/**
 * Local project Git workbench RPC service for CodexHost Web.
 *
 * Read-only git invocations disable optional index locks, hooks, fsmonitor, external diff drivers,
 * and textconv filters so inspection never locks `.git/index` or runs untrusted repo hooks.
 */

import { execFile } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { lstat, open, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import {
  WEB_GIT_ERROR_CODES,
  WEB_GIT_METHODS,
  WORKTREE_STORAGE_CLEAN_METHOD,
  WORKTREE_STORAGE_SETTINGS_GET_METHOD,
  webGitAbortOperationParamsSchema,
  webGitAddRepoParamsSchema,
  webGitApplyPatchParamsSchema,
  webGitBranchesParamsSchema,
  webGitCheckoutParamsSchema,
  webGitCommitFilesParamsSchema,
  webGitCommitParamsSchema,
  webGitDiffParamsSchema,
  webGitDiscardParamsSchema,
  webGitLogParamsSchema,
  webGitPullParamsSchema,
  webGitPushParamsSchema,
  webGitRemoveRepoParamsSchema,
  webGitRemoveWorktreeParamsSchema,
  webGitReposParamsSchema,
  webGitStageParamsSchema,
  webGitStashListParamsSchema,
  webGitStashPushParamsSchema,
  webGitStashRefParamsSchema,
  webGitStatusParamsSchema,
  webGitUnstageParamsSchema,
  worktreeStorageCleanResultSchema,
  worktreeStorageSettingsSchema,
  type GitApplyPatchMode,
  type GitBranchInfo,
  type GitCommitNode,
  type GitCommitRef,
  type GitDiffScope,
  type GitDiffTotals,
  type GitFileEntry,
  type GitFileStatus,
  type GitInProgressOperation,
  type GitRepoDescriptor,
  type GitRepoKind,
  type WebGitBranchesResult,
  type WebGitCheckoutResult,
  type WebGitCommitFilesResult,
  type WebGitCommitResult,
  type WebGitDiffResult,
  type WebGitLogResult,
  type WebGitOkResult,
  type WebGitReposResult,
  type WebGitStashListResult,
  type WebGitStatusResult,
  type WebGitSyncResult,
} from "@codexhost/shared-contracts";
import type { z } from "zod";
import { isRemoteWorkspaceScopeId } from "./remote-peer-workspace-files.ts";
import { requestOf, type DataDir } from "./store.ts";
import { RpcError, type RpcContext, type RpcRegistry } from "./transport.ts";
import { extractPatchHeaderPaths, parseStashListOutput } from "./web-git-patch.ts";

export interface WebGitWorkspaceResolver {
  fileWorkspaceRoot(sessionId: string): string | undefined;
  ensureLocalWorkspaceRoot(sessionId: string, signal?: AbortSignal): Promise<string | undefined>;
}

export interface WebGitWorktreeStorageClient {
  request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
}

export interface WebGitOptions {
  readonly dataDir?: DataDir | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly worktreeStorage?: WebGitWorktreeStorageClient | undefined;
  readonly readTimeoutMs?: number | undefined;
  readonly networkTimeoutMs?: number | undefined;
  readonly maxDiffLines?: number | undefined;
  readonly maxDiffBytes?: number | undefined;
  readonly maxForceDiffBytes?: number | undefined;
  readonly maxContentBytes?: number | undefined;
  readonly maxContentLines?: number | undefined;
}

const DEFAULT_READ_TIMEOUT_MS = 15_000;
const DEFAULT_NETWORK_TIMEOUT_MS = 60_000;
const WORKTREE_CLEAN_TIMEOUT_MS = 120_000;
const WORKTREE_SETTINGS_TIMEOUT_MS = 5_000;
const HOST_MANAGED_ROOTS_TTL_MS = 5_000;
const WORKTREE_STORAGE_SETTINGS_FILE = "worktree-storage-v1.json";
const MAX_WORKTREE_SETTINGS_BYTES = 4_096;
const DEFAULT_MAX_DIFF_LINES = 2_000;
const DEFAULT_MAX_DIFF_BYTES = 256 * 1024;
const DEFAULT_MAX_FORCE_DIFF_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_CONTENT_BYTES = 256 * 1024;
const DEFAULT_MAX_CONTENT_LINES = 3_000;
const DEFAULT_METADATA_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_APPLY_PATCH_BYTES = 1024 * 1024;
const BINARY_SNIFF_BYTES = 8_192;
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const MANUAL_REPOS_FILE = "web-git-repos.json";
const MAX_SCAN_DEPTH = 2;
const MAX_SCAN_DIRS = 200;
const MAX_DISCOVERED_REPOS = 32;
const IGNORED_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "vendor",
  "coverage",
  "__pycache__",
  ".venv",
]);

const REPO_KIND_PRIORITY: Readonly<Record<GitRepoKind, number>> = {
  current: 0,
  subrepo: 1,
  worktree: 2,
  manual: 3,
};

interface PersistedManualReposFile {
  readonly version: 1;
  readonly workspaces: Record<string, string[]>;
}

interface ParsedWorktreeEntry {
  readonly path: string;
  readonly headSha?: string;
  readonly branch?: string;
  readonly detached: boolean;
  readonly bare: boolean;
  readonly prunable: boolean;
  readonly isMainWorktree: boolean;
}

interface DiscoveredRepoCandidate {
  repoRoot: string;
  kind: GitRepoKind;
  branch?: string;
  detached?: boolean;
  headSha?: string;
  isMainWorktree?: boolean;
  removable: boolean;
}

const COMMIT_SHA_PATTERN = /^[0-9a-fA-F]{4,64}$/u;
const STASH_REF_PATTERN = /^stash@\{\d+\}$/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:/u;
const RECORD_SEPARATOR = "\x1e";
const FIELD_SEPARATOR = "\x1f";

interface GitRunResult {
  readonly stdout: Buffer;
  readonly stderr: string;
  readonly exitCode: number;
  readonly maxBufferExceeded?: boolean;
}

interface GitNumstatEntry {
  readonly additions?: number;
  readonly deletions?: number;
  readonly binary: boolean;
}

function emptyStatus(reason?: string): WebGitStatusResult {
  return {
    isGitRepo: false,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    conflicted: [],
    stagedTotals: { additions: 0, deletions: 0 },
    unstagedTotals: { additions: 0, deletions: 0 },
    canWrite: false,
    ...(reason === undefined ? {} : { reason }),
  };
}

function sanitizeGitOutput(raw: string, maxLength = 1_200): string {
  const cleaned = raw
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/gu, "")
    .replace(/\u0000/gu, "")
    .replace(/(https?:\/\/)([^/\s@:]+:[^/\s@]+@)/giu, "$1***@")
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength)}...`;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function normalizePathKey(p: string): string {
  const resolved = resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isWithinManagedPool(candidateKey: string, rootKey: string): boolean {
  const rel = relative(rootKey, candidateKey);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return rel.split(sep).filter(Boolean).length === 2;
}

function safeRealpathBestEffortSync(target: string): string {
  const resolved = resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    const tail: string[] = [];
    let current = resolved;
    for (;;) {
      const parent = dirname(current);
      if (parent === current) return resolved;
      tail.push(basename(current));
      current = parent;
      try {
        return join(realpathSync(current), ...tail.reverse());
      } catch {
        // Walk upward until an existing ancestor resolves.
      }
    }
  }
}

function pathKeyVariantsSync(target: string): string[] {
  const resolvedKey = normalizePathKey(target);
  const realKey = normalizePathKey(safeRealpathBestEffortSync(target));
  return realKey === resolvedKey ? [resolvedKey] : [resolvedKey, realKey];
}

function resolveCodexhostDataDir(environment: NodeJS.ProcessEnv): string {
  const raw = environment.CODEXHOST_DATA_DIR?.trim();
  return raw ? resolve(raw) : join(homedir(), ".codexhost");
}

function readConfiguredWorktreesRootSync(environment: NodeJS.ProcessEnv): string | undefined {
  const settingsPath = join(resolveCodexhostDataDir(environment), WORKTREE_STORAGE_SETTINGS_FILE);
  try {
    const info = lstatSync(settingsPath);
    if (!info.isFile() || info.size === 0 || info.size > MAX_WORKTREE_SETTINGS_BYTES)
      return undefined;
    const raw = readFileSync(settingsPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1 || typeof record.worktreesDir !== "string") return undefined;
    const trimmed = record.worktreesDir.trim();
    if (!trimmed || !isAbsolute(trimmed)) return undefined;
    return resolve(trimmed);
  } catch {
    return undefined;
  }
}

function isWithinConventionalManagedPool(candidatePath: string): boolean {
  const parsed = parse(candidatePath);
  const remainder = candidatePath.slice(parsed.root.length);
  const segments = remainder
    .split(process.platform === "win32" ? /[\\/]+/u : /\/+/u)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i] === ".codexhost-worktrees" && segments.length - i === 3) return true;
    if (
      segments[i] === ".codexhost" &&
      segments[i + 1] === "worktrees" &&
      segments.length - i === 4
    )
      return true;
  }
  return false;
}

/** True when `repoRoot` is a checkout inside one of CodexHost's managed worktree pools. */
export function isManagedWorktreeRepoRoot(
  repoRoot: string,
  environment: NodeJS.ProcessEnv = process.env,
  extraManagedRoots: readonly string[] = [],
): boolean {
  if (!isAbsolute(repoRoot)) return false;
  const candidateKeys = pathKeyVariantsSync(repoRoot);
  const dataDir = resolveCodexhostDataDir(environment);
  const explicit = environment.CODEXHOST_WORKTREES_DIR?.trim();
  const configured = readConfiguredWorktreesRootSync(environment);
  const roots: string[] = [
    ...(explicit ? [resolve(explicit)] : []),
    ...(configured ? [configured] : []),
    `${dataDir}-worktrees`,
    join(dataDir, "worktrees"),
    ...extraManagedRoots.filter((root) => isAbsolute(root)),
  ];
  for (const root of roots) {
    const rootKeys = pathKeyVariantsSync(root);
    for (const candidateKey of candidateKeys) {
      for (const rootKey of rootKeys) {
        if (isWithinManagedPool(candidateKey, rootKey)) return true;
      }
    }
  }
  return (
    isWithinConventionalManagedPool(repoRoot) ||
    isWithinConventionalManagedPool(safeRealpathBestEffortSync(repoRoot))
  );
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return text.endsWith("\n") ? count : count + 1;
}

function statusFromPorcelainCode(code: string): GitFileStatus {
  switch (code) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "U":
      return "conflicted";
    case "?":
      return "untracked";
    default:
      return "modified";
  }
}

function parseNumstat(output: string): Map<string, GitNumstatEntry> {
  const result = new Map<string, GitNumstatEntry>();
  const cleaned = output.replace(/^\n+/u, "");
  if (cleaned.length === 0) return result;
  const tokens = cleaned.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const match = token.match(/^(\d+|-)\t(\d+|-)\t(.*)$/su);
    if (!match) continue;
    const [, addRaw, delRaw, rest] = match;
    let filePath = rest ?? "";
    if (filePath.length === 0) {
      // Rename/copy entry in `-z` format: `<add>\t<del>\t\0<origPath>\0<newPath>\0`.
      i += 1; // skip origPath
      filePath = tokens[++i] ?? "";
    }
    if (!filePath) continue;
    if (addRaw === "-" || delRaw === "-") {
      result.set(filePath, { binary: true });
    } else {
      result.set(filePath, {
        additions: Number.parseInt(addRaw ?? "0", 10),
        deletions: Number.parseInt(delRaw ?? "0", 10),
        binary: false,
      });
    }
  }
  return result;
}

function parseNameStatus(
  output: string,
): Array<{ path: string; originalPath?: string; status: GitFileStatus }> {
  const result: Array<{ path: string; originalPath?: string; status: GitFileStatus }> = [];
  const cleaned = output.replace(/^\n+/u, "");
  if (cleaned.length === 0) return result;
  const tokens = cleaned.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const rawStatus = tokens[i]?.replace(/^\n+/u, "");
    if (!rawStatus) continue;
    const code = rawStatus[0] ?? "M";
    if (code === "R" || code === "C") {
      const originalPath = tokens[++i] ?? "";
      const path = tokens[++i] ?? "";
      if (path) {
        result.push({
          path,
          ...(originalPath ? { originalPath } : {}),
          status: statusFromPorcelainCode(code),
        });
      }
    } else {
      const path = tokens[++i] ?? "";
      if (path) {
        result.push({
          path,
          status: statusFromPorcelainCode(code),
        });
      }
    }
  }
  return result;
}

function applyNumstat(entry: GitFileEntry, numstat: Map<string, GitNumstatEntry>): GitFileEntry {
  const stats = numstat.get(entry.path);
  if (!stats) return entry;
  if (stats.binary) {
    return { ...entry, binary: true };
  }
  return {
    ...entry,
    ...(stats.additions === undefined ? {} : { additions: stats.additions }),
    ...(stats.deletions === undefined ? {} : { deletions: stats.deletions }),
  };
}

function sumTotals(entries: readonly GitFileEntry[]): GitDiffTotals {
  let additions = 0;
  let deletions = 0;
  for (const entry of entries) {
    additions += entry.additions ?? 0;
    deletions += entry.deletions ?? 0;
  }
  return { additions, deletions };
}

function parsePorcelainV2Status(
  output: string,
  stagedNumstat: Map<string, GitNumstatEntry>,
  unstagedNumstat: Map<string, GitNumstatEntry>,
  repoRoot: string,
): WebGitStatusResult {
  let branch: string | undefined;
  let detached = false;
  let headSha: string | undefined;
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  const staged: GitFileEntry[] = [];
  const unstaged: GitFileEntry[] = [];
  const conflicted: GitFileEntry[] = [];

  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;

    if (token.startsWith("# ")) {
      if (token.startsWith("# branch.oid ")) {
        const oid = token.slice("# branch.oid ".length).trim();
        if (oid && oid !== "(initial)") headSha = oid;
      } else if (token.startsWith("# branch.head ")) {
        const head = token.slice("# branch.head ".length).trim();
        if (head === "(detached)") {
          detached = true;
          branch = undefined;
        } else if (head) {
          detached = false;
          branch = head;
        }
      } else if (token.startsWith("# branch.upstream ")) {
        const up = token.slice("# branch.upstream ".length).trim();
        if (up) upstream = up;
      } else if (token.startsWith("# branch.ab ")) {
        const match = token.match(/^# branch\.ab \+(\d+) -(\d+)/u);
        if (match) {
          ahead = Number.parseInt(match[1] ?? "0", 10);
          behind = Number.parseInt(match[2] ?? "0", 10);
        }
      }
      continue;
    }

    if (token.startsWith("1 ")) {
      const match = token.match(/^1 (..) \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/su);
      if (!match) continue;
      const xy = match[1] ?? "..";
      const filePath = match[2] ?? "";
      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      if (x !== ".") {
        staged.push(
          applyNumstat({ path: filePath, status: statusFromPorcelainCode(x) }, stagedNumstat),
        );
      }
      if (y !== ".") {
        unstaged.push(
          applyNumstat({ path: filePath, status: statusFromPorcelainCode(y) }, unstagedNumstat),
        );
      }
      continue;
    }

    if (token.startsWith("2 ")) {
      const match = token.match(/^2 (..) \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/su);
      const originalPath = tokens[++i] ?? "";
      if (!match) continue;
      const xy = match[1] ?? "..";
      const filePath = match[2] ?? "";
      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      if (x !== ".") {
        staged.push(
          applyNumstat(
            {
              path: filePath,
              ...(originalPath ? { originalPath } : {}),
              status: statusFromPorcelainCode(x),
            },
            stagedNumstat,
          ),
        );
      }
      if (y !== ".") {
        unstaged.push(
          applyNumstat({ path: filePath, status: statusFromPorcelainCode(y) }, unstagedNumstat),
        );
      }
      continue;
    }

    if (token.startsWith("u ")) {
      const match = token.match(/^u (..) \S+ \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/su);
      if (!match) continue;
      const filePath = match[2] ?? "";
      conflicted.push({ path: filePath, status: "conflicted" });
      continue;
    }

    if (token.startsWith("? ")) {
      const filePath = token.slice(2);
      if (filePath) unstaged.push({ path: filePath, status: "untracked" });
    }
  }

  return {
    isGitRepo: true,
    repoRoot,
    ...(branch === undefined ? {} : { branch }),
    detached,
    ...(headSha === undefined ? {} : { headSha }),
    ...(upstream === undefined ? {} : { upstream }),
    ahead,
    behind,
    staged,
    unstaged,
    conflicted,
    stagedTotals: sumTotals(staged),
    unstagedTotals: sumTotals(unstaged),
    canWrite: true,
  };
}

function parseCommitRefs(raw: string): GitCommitRef[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const refs: GitCommitRef[] = [];
  for (const part of trimmed.split(", ")) {
    const token = part.trim();
    if (!token) continue;
    if (token === "HEAD") {
      refs.push({ kind: "head", name: "HEAD" });
      continue;
    }
    if (token.startsWith("HEAD -> ")) {
      refs.push({ kind: "head", name: "HEAD" });
      const target = token.slice("HEAD -> ".length).trim();
      if (target.startsWith("refs/heads/")) {
        refs.push({ kind: "branch", name: target.slice("refs/heads/".length) });
      } else if (target) {
        refs.push({ kind: "branch", name: target });
      }
      continue;
    }
    if (token.startsWith("tag: ")) {
      const rawTag = token.slice("tag: ".length).trim();
      const name = rawTag.startsWith("refs/tags/") ? rawTag.slice("refs/tags/".length) : rawTag;
      if (name) refs.push({ kind: "tag", name });
      continue;
    }
    if (token.startsWith("refs/heads/")) {
      refs.push({ kind: "branch", name: token.slice("refs/heads/".length) });
      continue;
    }
    if (token.startsWith("refs/remotes/")) {
      const name = token.slice("refs/remotes/".length);
      if (!name.endsWith("/HEAD")) refs.push({ kind: "remote", name });
      continue;
    }
    if (token === "refs/stash") continue;
    refs.push({ kind: "branch", name: token });
  }
  return refs;
}

function parseBranchTrack(raw: string): { ahead?: number; behind?: number } {
  if (!raw) return {};
  const aheadMatch = raw.match(/ahead (\d+)/u);
  const behindMatch = raw.match(/behind (\d+)/u);
  return {
    ...(aheadMatch ? { ahead: Number.parseInt(aheadMatch[1] ?? "0", 10) } : {}),
    ...(behindMatch ? { behind: Number.parseInt(behindMatch[1] ?? "0", 10) } : {}),
  };
}

function buildUntrackedUnifiedDiff(
  filePath: string,
  content: string,
): {
  patch: string;
  lineCount: number;
} {
  if (content.length === 0) {
    return {
      patch: [
        `diff --git a/${filePath} b/${filePath}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${filePath}`,
      ].join("\n"),
      lineCount: 0,
    };
  }
  const hasTrailingNewline = content.endsWith("\n");
  const lines = (hasTrailingNewline ? content.slice(0, -1) : content).split("\n");
  const lineCount = lines.length;
  const headerRange = lineCount === 1 ? "+1" : `+1,${lineCount}`;
  const out = [
    `diff --git a/${filePath} b/${filePath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${filePath}`,
    `@@ -0,0 ${headerRange} @@`,
    ...lines.map((line) => `+${line}`),
  ];
  if (!hasTrailingNewline) {
    out.push("\\ No newline at end of file");
  }
  return { patch: out.join("\n"), lineCount };
}

function isBinaryBuffer(buffer: Buffer): boolean {
  const length = Math.min(buffer.byteLength, BINARY_SNIFF_BYTES);
  for (let i = 0; i < length; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function parseWorktreeListPorcelain(output: string): ParsedWorktreeEntry[] {
  const blocks = output
    .split(/\r?\n\r?\n/u)
    .map((block) => block.trim())
    .filter(Boolean);
  const results: ParsedWorktreeEntry[] = [];
  let sawFirstNonBare = false;

  for (const block of blocks) {
    let wtPath = "";
    let headSha: string | undefined;
    let branch: string | undefined;
    let detached = false;
    let bare = false;
    let prunable = false;

    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith("worktree ")) {
        wtPath = line.slice("worktree ".length).trim();
      } else if (line.startsWith("HEAD ")) {
        const sha = line.slice("HEAD ".length).trim();
        if (sha && !/^0+$/u.test(sha)) headSha = sha;
      } else if (line.startsWith("branch ")) {
        const rawRef = line.slice("branch ".length).trim();
        branch = rawRef.startsWith("refs/heads/") ? rawRef.slice("refs/heads/".length) : rawRef;
      } else if (line === "detached") {
        detached = true;
      } else if (line === "bare") {
        bare = true;
      } else if (line === "prunable" || line.startsWith("prunable ")) {
        prunable = true;
      }
    }

    if (!wtPath) continue;
    const isMainWorktree = !bare && !sawFirstNonBare;
    if (!bare) sawFirstNonBare = true;

    results.push({
      path: wtPath,
      ...(headSha ? { headSha } : {}),
      ...(branch ? { branch } : {}),
      detached,
      bare,
      prunable,
      isMainWorktree,
    });
  }

  return results;
}

function expandUserPath(rawPath: string, baseDir: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith(`~${sep}`)) {
    return join(homedir(), trimmed.slice(2));
  }
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir, trimmed);
}

function formatDisplayPath(
  targetPath: string,
  workspaceRoot: string,
): {
  readonly name: string;
  readonly displayPath: string;
} {
  if (isInsideRoot(workspaceRoot, targetPath) && targetPath !== workspaceRoot) {
    const rel = relative(workspaceRoot, targetPath).split(sep).join("/");
    return { name: rel, displayPath: rel };
  }
  const home = homedir();
  const displayPath =
    home && isInsideRoot(home, targetPath)
      ? targetPath === home
        ? "~"
        : `~/${relative(home, targetPath).split(sep).join("/")}`
      : targetPath;
  const name = basename(targetPath) || targetPath;
  return { name, displayPath };
}

const MAX_ALLOWED_REPOS_CACHE = 128;

export function disabledReadHooksPath(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "NUL" : "/dev/null";
}

export class WebGit {
  private readonly dataDir: DataDir | undefined;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly worktreeStorage: WebGitWorktreeStorageClient | undefined;
  private readonly readTimeoutMs: number;
  private readonly networkTimeoutMs: number;
  private readonly maxDiffLines: number;
  private readonly maxDiffBytes: number;
  private readonly maxForceDiffBytes: number;
  private readonly maxContentBytes: number;
  private readonly maxContentLines: number;
  private readonly statusInFlight = new Map<string, Promise<WebGitStatusResult>>();
  private readonly discoverInFlight = new Map<string, Promise<WebGitReposResult>>();
  private readonly allowedReposCache = new Map<
    string,
    { readonly expiresAt: number; readonly roots: ReadonlySet<string> }
  >();
  private hostManagedRootsCache:
    { readonly expiresAt: number; readonly roots: readonly string[] } | undefined;
  private readonly manualReposMemory = new Map<string, string[]>();

  constructor(
    private readonly workspaces: WebGitWorkspaceResolver,
    options: WebGitOptions = {},
  ) {
    this.dataDir = options.dataDir;
    this.environment = options.environment ?? process.env;
    this.worktreeStorage = options.worktreeStorage;
    this.readTimeoutMs = options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
    this.networkTimeoutMs = options.networkTimeoutMs ?? DEFAULT_NETWORK_TIMEOUT_MS;
    this.maxDiffLines = options.maxDiffLines ?? DEFAULT_MAX_DIFF_LINES;
    this.maxDiffBytes = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
    this.maxForceDiffBytes = options.maxForceDiffBytes ?? DEFAULT_MAX_FORCE_DIFF_BYTES;
    this.maxContentBytes = options.maxContentBytes ?? DEFAULT_MAX_CONTENT_BYTES;
    this.maxContentLines = options.maxContentLines ?? DEFAULT_MAX_CONTENT_LINES;
  }

  register(rpc: RpcRegistry): void {
    const bind = <P extends z.ZodType>(
      method: string,
      schema: P,
      handler: (params: z.infer<P>, context: RpcContext) => Promise<unknown>,
    ) => {
      rpc.register(method, async (args, context) => {
        const parsed = schema.safeParse(requestOf(args));
        if (!parsed.success) {
          throw new RpcError(WEB_GIT_ERROR_CODES.invalidRequest, "Invalid Git request parameters.");
        }
        return handler(parsed.data, context);
      });
    };

    bind(WEB_GIT_METHODS.repos, webGitReposParamsSchema, (p, ctx) =>
      this.discoverRepos(p.sessionId, ctx.signal),
    );
    bind(WEB_GIT_METHODS.addRepo, webGitAddRepoParamsSchema, (p, ctx) =>
      this.addRepo(p.sessionId, p.path, ctx.signal),
    );
    bind(WEB_GIT_METHODS.removeRepo, webGitRemoveRepoParamsSchema, (p, ctx) =>
      this.removeRepo(p.sessionId, p.repoPath, ctx.signal),
    );
    bind(WEB_GIT_METHODS.removeWorktree, webGitRemoveWorktreeParamsSchema, (p, ctx) =>
      this.removeWorktree(p, ctx.signal),
    );
    bind(WEB_GIT_METHODS.status, webGitStatusParamsSchema, (p, ctx) =>
      this.status(p.sessionId, ctx.signal, p.repoPath),
    );
    bind(WEB_GIT_METHODS.diff, webGitDiffParamsSchema, (p, ctx) => this.diff(p, ctx.signal));
    bind(WEB_GIT_METHODS.log, webGitLogParamsSchema, (p, ctx) => this.log(p, ctx.signal));
    bind(WEB_GIT_METHODS.commitFiles, webGitCommitFilesParamsSchema, (p, ctx) =>
      this.commitFiles(p.sessionId, p.sha, ctx.signal, p.repoPath),
    );
    bind(WEB_GIT_METHODS.branches, webGitBranchesParamsSchema, (p, ctx) =>
      this.branches(p.sessionId, ctx.signal, p.repoPath),
    );
    bind(WEB_GIT_METHODS.stage, webGitStageParamsSchema, (p, ctx) => this.stage(p, ctx.signal));
    bind(WEB_GIT_METHODS.unstage, webGitUnstageParamsSchema, (p, ctx) =>
      this.unstage(p, ctx.signal),
    );
    bind(WEB_GIT_METHODS.discard, webGitDiscardParamsSchema, (p, ctx) =>
      this.discard(p, ctx.signal),
    );
    bind(WEB_GIT_METHODS.applyPatch, webGitApplyPatchParamsSchema, (p, ctx) =>
      this.applyPatch(p, ctx.signal),
    );
    bind(WEB_GIT_METHODS.commit, webGitCommitParamsSchema, (p, ctx) => this.commit(p, ctx.signal));
    bind(WEB_GIT_METHODS.push, webGitPushParamsSchema, (p, ctx) => this.push(p, ctx.signal));
    bind(WEB_GIT_METHODS.pull, webGitPullParamsSchema, (p, ctx) =>
      this.pull(p.sessionId, ctx.signal, p.repoPath),
    );
    bind(WEB_GIT_METHODS.checkout, webGitCheckoutParamsSchema, (p, ctx) =>
      this.checkout(p, ctx.signal),
    );
    bind(WEB_GIT_METHODS.stashList, webGitStashListParamsSchema, (p, ctx) =>
      this.stashList(p.sessionId, ctx.signal, p.repoPath),
    );
    bind(WEB_GIT_METHODS.stashPush, webGitStashPushParamsSchema, (p, ctx) =>
      this.stashPush(p, ctx.signal),
    );
    bind(WEB_GIT_METHODS.stashApply, webGitStashRefParamsSchema, (p, ctx) =>
      this.stashApply(p, ctx.signal),
    );
    bind(WEB_GIT_METHODS.stashPop, webGitStashRefParamsSchema, (p, ctx) =>
      this.stashPop(p, ctx.signal),
    );
    bind(WEB_GIT_METHODS.stashDrop, webGitStashRefParamsSchema, (p, ctx) =>
      this.stashDrop(p, ctx.signal),
    );
    bind(WEB_GIT_METHODS.abortOperation, webGitAbortOperationParamsSchema, (p, ctx) =>
      this.abortOperation(p, ctx.signal),
    );
  }

  private async execGit(
    repoRoot: string,
    args: readonly string[],
    options: {
      readonly mode: "read" | "write";
      readonly timeoutMs?: number | undefined;
      readonly maxBuffer?: number | undefined;
      readonly stdin?: string | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly allowNonZero?: boolean | undefined;
      readonly allowMaxBuffer?: boolean | undefined;
    },
  ): Promise<GitRunResult> {
    const prefix =
      options.mode === "read"
        ? [
            "--no-optional-locks",
            "-c",
            `core.hooksPath=${disabledReadHooksPath()}`,
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.quotepath=false",
            "-C",
            repoRoot,
          ]
        : ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "-C", repoRoot];
    const fullArgs = [...prefix, ...args];
    const timeoutMs = options.timeoutMs ?? this.readTimeoutMs;
    const maxBuffer = options.maxBuffer ?? DEFAULT_METADATA_MAX_BUFFER;

    const timeoutController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, timeoutMs);
    timer.unref();

    const combinedSignal = options.signal
      ? AbortSignal.any([options.signal, timeoutController.signal])
      : timeoutController.signal;

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_PAGER: "cat",
      LC_MESSAGES: "C",
    };

    try {
      return await new Promise<GitRunResult>((resolveRun, rejectRun) => {
        const child = execFile(
          "git",
          fullArgs,
          {
            encoding: "buffer",
            maxBuffer,
            windowsHide: true,
            env,
            signal: combinedSignal,
          },
          (error, stdout, stderr) => {
            const stdoutBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "");
            const stderrText = Buffer.isBuffer(stderr)
              ? stderr.toString("utf8")
              : String(stderr ?? "");
            if (!error) {
              resolveRun({ stdout: stdoutBuf, stderr: stderrText, exitCode: 0 });
              return;
            }
            const err = error as NodeJS.ErrnoException & { code?: string | number };
            if (timedOut) {
              rejectRun(new RpcError(WEB_GIT_ERROR_CODES.timeout, "Git command timed out."));
              return;
            }
            if (options.signal?.aborted) {
              rejectRun(new RpcError("gateway/cancelled", "Git request was cancelled."));
              return;
            }
            if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && options.allowMaxBuffer) {
              resolveRun({
                stdout: stdoutBuf,
                stderr: stderrText,
                exitCode: 0,
                maxBufferExceeded: true,
              });
              return;
            }
            if (options.allowNonZero && typeof err.code === "number") {
              resolveRun({ stdout: stdoutBuf, stderr: stderrText, exitCode: err.code });
              return;
            }
            const detail = sanitizeGitOutput(stderrText || err.message);
            rejectRun(
              new RpcError(WEB_GIT_ERROR_CODES.commandFailed, detail || "Git command failed."),
            );
          },
        );
        child.stdin?.on("error", () => {
          // Ignore EPIPE when git exits before consuming stdin.
        });
        if (options.stdin !== undefined) {
          child.stdin?.end(options.stdin, "utf8");
        } else {
          child.stdin?.end();
        }
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private readManualReposMap(): Record<string, string[]> {
    if (this.dataDir) {
      const parsed = this.dataDir.readJson<Partial<PersistedManualReposFile>>(MANUAL_REPOS_FILE, {
        version: 1,
        workspaces: {},
      });
      if (
        parsed &&
        typeof parsed === "object" &&
        parsed.workspaces &&
        typeof parsed.workspaces === "object"
      ) {
        const out: Record<string, string[]> = {};
        for (const [key, list] of Object.entries(parsed.workspaces)) {
          if (Array.isArray(list)) {
            out[key] = list.filter(
              (item): item is string => typeof item === "string" && item.length > 0,
            );
          }
        }
        return out;
      }
      return {};
    }
    const out: Record<string, string[]> = {};
    for (const [key, list] of this.manualReposMemory.entries()) {
      out[key] = [...list];
    }
    return out;
  }

  private writeManualReposMap(workspaces: Record<string, string[]>): void {
    if (this.dataDir) {
      const payload: PersistedManualReposFile = { version: 1, workspaces };
      this.dataDir.writeJson(MANUAL_REPOS_FILE, payload);
      return;
    }
    this.manualReposMemory.clear();
    for (const [key, list] of Object.entries(workspaces)) {
      if (list.length > 0) this.manualReposMemory.set(key, [...list]);
    }
  }

  private getManualReposForWorkspace(canonicalWorkspace: string): string[] {
    return this.readManualReposMap()[canonicalWorkspace] ?? [];
  }

  private async resolveCanonicalWorkspace(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<
    | { readonly kind: "workspace"; readonly workspaceRoot: string }
    | { readonly kind: "remote" }
    | { readonly kind: "no-workspace" }
  > {
    if (isRemoteWorkspaceScopeId(sessionId)) {
      return { kind: "remote" };
    }
    const workspaceRoot =
      this.workspaces.fileWorkspaceRoot(sessionId) ??
      (await this.workspaces.ensureLocalWorkspaceRoot(sessionId, signal));
    if (!workspaceRoot) {
      return { kind: "no-workspace" };
    }
    try {
      const canonical = await realpath(workspaceRoot);
      const info = await stat(canonical);
      if (!info.isDirectory()) return { kind: "no-workspace" };
      return { kind: "workspace", workspaceRoot: canonical };
    } catch {
      return { kind: "no-workspace" };
    }
  }

  private async resolveTopLevel(dir: string, signal?: AbortSignal): Promise<string | undefined> {
    const check = await this.execGit(dir, ["rev-parse", "--show-toplevel"], {
      mode: "read",
      signal,
      allowNonZero: true,
    });
    if (check.exitCode !== 0) return undefined;
    const rawTop = check.stdout.toString("utf8").trim();
    if (!rawTop) return undefined;
    try {
      return await realpath(rawTop);
    } catch {
      return resolve(rawTop);
    }
  }

  private async readRepoHeadMeta(
    repoRoot: string,
    signal?: AbortSignal,
  ): Promise<{ readonly branch?: string; readonly detached: boolean; readonly headSha?: string }> {
    const [symref, head] = await Promise.all([
      this.execGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
        mode: "read",
        signal,
        allowNonZero: true,
      }),
      this.execGit(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"], {
        mode: "read",
        signal,
        allowNonZero: true,
      }),
    ]);
    const branch =
      symref.exitCode === 0 ? symref.stdout.toString("utf8").trim() || undefined : undefined;
    const headSha =
      head.exitCode === 0 ? head.stdout.toString("utf8").trim() || undefined : undefined;
    const detached = branch === undefined && headSha !== undefined;
    return {
      ...(branch ? { branch } : {}),
      detached,
      ...(headSha ? { headSha } : {}),
    };
  }

  private async collectWorktreesForRepo(
    repoRoot: string,
    currentRoot: string | undefined,
    candidates: Map<string, DiscoveredRepoCandidate>,
    signal?: AbortSignal,
  ): Promise<void> {
    const res = await this.execGit(repoRoot, ["worktree", "list", "--porcelain"], {
      mode: "read",
      signal,
      allowNonZero: true,
    });
    if (res.exitCode !== 0) return;

    const entries = parseWorktreeListPorcelain(res.stdout.toString("utf8"));
    for (const entry of entries) {
      if (entry.bare || entry.prunable) continue;
      if (candidates.size >= MAX_DISCOVERED_REPOS) break;
      let canonicalPath: string;
      try {
        const info = await stat(entry.path);
        if (!info.isDirectory()) continue;
        canonicalPath = await realpath(entry.path);
      } catch {
        continue;
      }

      const existing = candidates.get(canonicalPath);
      if (existing) {
        if (entry.branch && !existing.branch) existing.branch = entry.branch;
        if (entry.headSha && !existing.headSha) existing.headSha = entry.headSha;
        if (existing.detached === undefined) existing.detached = entry.detached;
        if (existing.isMainWorktree === undefined) existing.isMainWorktree = entry.isMainWorktree;
        continue;
      }

      candidates.set(canonicalPath, {
        repoRoot: canonicalPath,
        kind: canonicalPath === currentRoot ? "current" : "worktree",
        ...(entry.branch ? { branch: entry.branch } : {}),
        detached: entry.detached,
        ...(entry.headSha ? { headSha: entry.headSha } : {}),
        isMainWorktree: entry.isMainWorktree,
        removable: false,
      });
    }
  }

  private async scanShallowSubrepos(
    canonicalWorkspace: string,
    candidates: Map<string, DiscoveredRepoCandidate>,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const foundSubrepos: string[] = [];
    const queue: Array<{ readonly dir: string; readonly depth: number }> = [
      { dir: canonicalWorkspace, depth: 0 },
    ];
    let visitedDirs = 0;

    while (
      queue.length > 0 &&
      visitedDirs < MAX_SCAN_DIRS &&
      candidates.size < MAX_DISCOVERED_REPOS
    ) {
      if (signal?.aborted) break;
      const item = queue.shift()!;
      if (item.depth >= MAX_SCAN_DEPTH) continue;

      let dirEntries;
      try {
        dirEntries = await readdir(item.dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of dirEntries) {
        if (visitedDirs >= MAX_SCAN_DIRS || candidates.size >= MAX_DISCOVERED_REPOS) break;
        if (!entry.isDirectory()) continue;
        const name = entry.name;
        if (name.startsWith(".") || IGNORED_SCAN_DIRS.has(name)) continue;

        visitedDirs += 1;
        const childDir = join(item.dir, name);
        let hasGitMarker = false;
        try {
          await lstat(join(childDir, ".git"));
          hasGitMarker = true;
        } catch {
          hasGitMarker = false;
        }

        if (hasGitMarker) {
          const topLevel = await this.resolveTopLevel(childDir, signal);
          if (topLevel && !candidates.has(topLevel)) {
            candidates.set(topLevel, {
              repoRoot: topLevel,
              kind: "subrepo",
              removable: false,
            });
            foundSubrepos.push(topLevel);
          }
        }

        if (item.depth + 1 < MAX_SCAN_DEPTH) {
          queue.push({ dir: childDir, depth: item.depth + 1 });
        }
      }
    }

    return foundSubrepos;
  }

  async discoverRepos(sessionId: string, _signal?: AbortSignal): Promise<WebGitReposResult> {
    const existing = this.discoverInFlight.get(sessionId);
    if (existing) return existing;

    const task = this.computeDiscoverRepos(sessionId)
      .then((result) => {
        if (result.workspaceRoot && result.repos.length > 0) {
          this.setAllowedReposCache(
            `${sessionId}\0${result.workspaceRoot}`,
            new Set(result.repos.map((entry) => entry.repoRoot)),
          );
        }
        return result;
      })
      .finally(() => {
        if (this.discoverInFlight.get(sessionId) === task) {
          this.discoverInFlight.delete(sessionId);
        }
      });
    this.discoverInFlight.set(sessionId, task);
    return task;
  }

  private setAllowedReposCache(key: string, roots: ReadonlySet<string>): void {
    const now = Date.now();
    this.allowedReposCache.delete(key);
    for (const [entryKey, entry] of this.allowedReposCache) {
      if (entry.expiresAt <= now) this.allowedReposCache.delete(entryKey);
    }
    while (this.allowedReposCache.size >= MAX_ALLOWED_REPOS_CACHE) {
      const oldestKey = this.allowedReposCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.allowedReposCache.delete(oldestKey);
    }
    this.allowedReposCache.set(key, { expiresAt: now + 3_000, roots });
  }

  private async computeDiscoverRepos(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<WebGitReposResult> {
    const ws = await this.resolveCanonicalWorkspace(sessionId, signal);
    if (ws.kind === "remote") {
      return { repos: [], reason: "remote-unsupported" };
    }
    if (ws.kind === "no-workspace") {
      return { repos: [], reason: "no-workspace" };
    }

    const { workspaceRoot } = ws;
    const candidates = new Map<string, DiscoveredRepoCandidate>();

    // 1. Current repo + its linked worktrees.
    const currentRoot = await this.resolveTopLevel(workspaceRoot, signal);
    if (currentRoot) {
      candidates.set(currentRoot, {
        repoRoot: currentRoot,
        kind: "current",
        removable: false,
      });
      await this.collectWorktreesForRepo(currentRoot, currentRoot, candidates, signal);
    }

    // 2. Bounded shallow scan for sub-repositories / submodules.
    const subrepos = await this.scanShallowSubrepos(workspaceRoot, candidates, signal);

    // When the workspace itself is a non-Git parent directory, also discover linked worktrees
    // of discovered subrepos (bounded by MAX_DISCOVERED_REPOS).
    if (!currentRoot && subrepos.length > 0) {
      for (const subRoot of subrepos) {
        if (candidates.size >= MAX_DISCOVERED_REPOS) break;
        await this.collectWorktreesForRepo(subRoot, undefined, candidates, signal);
      }
    }

    // 3. Manually registered local repositories persisted for this workspace.
    const manualPaths = this.getManualReposForWorkspace(workspaceRoot);
    for (const storedPath of manualPaths) {
      if (candidates.size >= MAX_DISCOVERED_REPOS) break;
      try {
        const info = await stat(storedPath);
        if (!info.isDirectory()) continue;
        const canonicalDir = await realpath(storedPath);
        const topLevel = await this.resolveTopLevel(canonicalDir, signal);
        if (!topLevel) continue;
        if (!candidates.has(topLevel)) {
          candidates.set(topLevel, {
            repoRoot: topLevel,
            kind: "manual",
            removable: true,
          });
        }
      } catch {
        // Stale or inaccessible manual repo paths are skipped silently.
      }
    }

    // 4. Concurrently fill lightweight branch/HEAD metadata for repos missing it.
    const list = [...candidates.values()];
    await Promise.all(
      list.map(async (item) => {
        if (
          item.branch !== undefined ||
          item.headSha !== undefined ||
          item.detached !== undefined
        ) {
          return;
        }
        try {
          const meta = await this.readRepoHeadMeta(item.repoRoot, signal);
          if (meta.branch) item.branch = meta.branch;
          item.detached = meta.detached;
          if (meta.headSha) item.headSha = meta.headSha;
        } catch {
          // Leave metadata absent if git fails for this repo.
        }
      }),
    );

    // 5. Assign friendly names & disambiguate colliding base names.
    const preliminary = list.map((item) => {
      const formatted = formatDisplayPath(item.repoRoot, workspaceRoot);
      return { item, name: formatted.name, displayPath: formatted.displayPath };
    });

    const nameCounts = new Map<string, number>();
    for (const entry of preliminary) {
      nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
    }

    const hasWorktreeCandidate = preliminary.some(
      ({ item }) =>
        item.isMainWorktree !== true && (item.kind === "worktree" || item.kind === "current"),
    );
    const hostManagedRoots = hasWorktreeCandidate ? await this.readHostManagedWorktreeRoots() : [];

    const repos: GitRepoDescriptor[] = preliminary.map(({ item, name, displayPath }) => {
      let finalName = name;
      if ((nameCounts.get(name) ?? 0) > 1 && !name.includes("/")) {
        const parentName = basename(dirname(item.repoRoot));
        if (parentName) finalName = `${parentName}/${name}`;
      }
      const managedWorktree =
        item.isMainWorktree !== true &&
        (item.kind === "worktree" || item.kind === "current") &&
        isManagedWorktreeRepoRoot(item.repoRoot, this.environment, hostManagedRoots);
      return {
        repoRoot: item.repoRoot,
        name: finalName,
        displayPath,
        kind: item.kind,
        ...(item.branch ? { branch: item.branch } : {}),
        ...(item.detached === undefined ? {} : { detached: item.detached }),
        ...(item.headSha ? { headSha: item.headSha } : {}),
        ...(item.isMainWorktree === undefined ? {} : { isMainWorktree: item.isMainWorktree }),
        ...(managedWorktree ? { managedWorktree: true } : {}),
        canWrite: true,
        removable: item.removable,
      };
    });

    repos.sort((a, b) => {
      const pa = REPO_KIND_PRIORITY[a.kind];
      const pb = REPO_KIND_PRIORITY[b.kind];
      if (pa !== pb) return pa - pb;
      return a.name.localeCompare(b.name);
    });

    const defaultRepoRoot = repos[0]?.repoRoot;
    return {
      workspaceRoot,
      repos,
      ...(defaultRepoRoot ? { defaultRepoRoot } : {}),
    };
  }

  async addRepo(
    sessionId: string,
    rawPath: string,
    signal?: AbortSignal,
  ): Promise<WebGitReposResult> {
    const ws = await this.resolveCanonicalWorkspace(sessionId, signal);
    if (ws.kind === "remote") {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.remoteUnsupported,
        "Git operations are not supported for remote peer sessions.",
      );
    }
    if (ws.kind === "no-workspace") {
      throw new RpcError(WEB_GIT_ERROR_CODES.notRepo, "Current session has no local workspace.");
    }

    const trimmed = rawPath.trim();
    if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed)) {
      throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Invalid repository path.");
    }

    const candidatePath = expandUserPath(trimmed, ws.workspaceRoot);
    let canonicalDir: string;
    try {
      const info = await stat(candidatePath);
      if (!info.isDirectory()) {
        throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Selected path is not a directory.");
      }
      canonicalDir = await realpath(candidatePath);
    } catch (error) {
      if (error instanceof RpcError) throw error;
      throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Directory does not exist.");
    }

    const topLevel = await this.resolveTopLevel(canonicalDir, signal);
    if (!topLevel) {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.notRepo,
        "Selected directory is not a Git repository.",
      );
    }

    const map = this.readManualReposMap();
    const existing = map[ws.workspaceRoot] ?? [];
    if (!existing.includes(topLevel)) {
      map[ws.workspaceRoot] = [...existing, topLevel];
      this.writeManualReposMap(map);
    }

    this.allowedReposCache.delete(`${sessionId}\0${ws.workspaceRoot}`);
    this.discoverInFlight.delete(sessionId);
    return this.discoverRepos(sessionId, signal);
  }

  async removeRepo(
    sessionId: string,
    rawRepoPath: string,
    signal?: AbortSignal,
  ): Promise<WebGitReposResult> {
    const ws = await this.resolveCanonicalWorkspace(sessionId, signal);
    if (ws.kind === "remote") {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.remoteUnsupported,
        "Git operations are not supported for remote peer sessions.",
      );
    }
    if (ws.kind === "no-workspace") {
      throw new RpcError(WEB_GIT_ERROR_CODES.notRepo, "Current session has no local workspace.");
    }

    const trimmed = rawRepoPath.trim();
    if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed)) {
      throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Invalid repository path.");
    }

    let targetCanonical: string;
    try {
      targetCanonical = await realpath(trimmed);
    } catch {
      targetCanonical = resolve(trimmed);
    }

    const map = this.readManualReposMap();
    const existing = map[ws.workspaceRoot] ?? [];
    const filtered = existing.filter((entry) => entry !== targetCanonical && entry !== trimmed);
    if (filtered.length !== existing.length) {
      if (filtered.length === 0) {
        delete map[ws.workspaceRoot];
      } else {
        map[ws.workspaceRoot] = filtered;
      }
      this.writeManualReposMap(map);
    }

    this.allowedReposCache.delete(`${sessionId}\0${ws.workspaceRoot}`);
    this.discoverInFlight.delete(sessionId);
    return this.discoverRepos(sessionId, signal);
  }

  private async readHostManagedWorktreeRoots(): Promise<readonly string[]> {
    if (!this.worktreeStorage) return [];
    const now = Date.now();
    if (this.hostManagedRootsCache && this.hostManagedRootsCache.expiresAt > now) {
      return this.hostManagedRootsCache.roots;
    }
    try {
      const raw = await this.worktreeStorage.request(
        WORKTREE_STORAGE_SETTINGS_GET_METHOD,
        {},
        WORKTREE_SETTINGS_TIMEOUT_MS,
      );
      const parsed = worktreeStorageSettingsSchema.safeParse(raw);
      if (!parsed.success) return [];
      const candidates = [
        parsed.data.envOverrideDir,
        parsed.data.configuredDir,
        parsed.data.effectiveDir,
        parsed.data.defaultDir,
        parsed.data.legacyDir,
      ].filter((value): value is string => typeof value === "string" && isAbsolute(value));
      const roots = [...new Set(candidates)];
      this.hostManagedRootsCache = { expiresAt: Date.now() + HOST_MANAGED_ROOTS_TTL_MS, roots };
      return roots;
    } catch {
      return [];
    }
  }

  async removeWorktree(
    params: {
      readonly sessionId: string;
      readonly repoPath: string;
      readonly force?: boolean | undefined;
    },
    signal?: AbortSignal,
  ): Promise<WebGitReposResult> {
    const ws = await this.resolveCanonicalWorkspace(params.sessionId, signal);
    if (ws.kind === "remote") {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.remoteUnsupported,
        "Git operations are not supported for remote peer sessions.",
      );
    }
    if (ws.kind === "no-workspace") {
      throw new RpcError(WEB_GIT_ERROR_CODES.notRepo, "Current session has no local workspace.");
    }

    const trimmed = params.repoPath.trim();
    if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed)) {
      throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Invalid worktree path.");
    }

    const discovered = await this.computeDiscoverRepos(params.sessionId, signal);
    let targetCanonical: string;
    try {
      targetCanonical = await realpath(trimmed);
    } catch {
      targetCanonical = resolve(trimmed);
    }
    const targetKey = normalizePathKey(targetCanonical);
    const repo = discovered.repos.find((entry) => normalizePathKey(entry.repoRoot) === targetKey);
    if (!repo) {
      throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Worktree is not in this workspace.");
    }
    if (repo.kind !== "worktree" || repo.isMainWorktree === true) {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.invalidRequest,
        "Only linked worktrees outside the active checkout can be removed.",
      );
    }
    if (repo.managedWorktree !== true) {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.invalidRequest,
        "Only CodexHost-managed worktrees can be cleaned up from the Git panel.",
      );
    }
    if (
      normalizePathKey(ws.workspaceRoot) === targetKey ||
      isInsideRoot(targetCanonical, ws.workspaceRoot)
    ) {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.invalidRequest,
        "Cannot remove the active session's current worktree.",
      );
    }

    if (!this.worktreeStorage) {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.commandFailed,
        "Managed worktree cleanup requires an active CodexHost runtime.",
      );
    }

    let rawCleanResult: unknown;
    try {
      rawCleanResult = await this.worktreeStorage.request(
        WORKTREE_STORAGE_CLEAN_METHOD,
        {
          mode: "paths",
          paths: [targetCanonical],
          ...(params.force ? { forceDirty: true } : {}),
        },
        WORKTREE_CLEAN_TIMEOUT_MS,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const details =
        error instanceof RpcError && error.details && typeof error.details === "object"
          ? (error.details as { readonly hostCode?: unknown })
          : undefined;
      const hostCode = typeof details?.hostCode === "number" ? details.hostCode : undefined;
      if (
        !params.force &&
        /uncommitted changes|forceDirty|contains modified or untracked files/iu.test(message)
      ) {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.worktreeDirty,
          "Worktree has uncommitted, untracked, or detached-HEAD commit changes. Confirm force removal: uncommitted and untracked files are discarded, and detached commits are archived.",
        );
      }
      if (/currently active|cannot be removed/iu.test(message) && /active/iu.test(message)) {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.invalidRequest,
          "Worktree is currently active in another session and cannot be removed.",
        );
      }
      if (hostCode === -32003) {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.invalidRequest,
          sanitizeGitOutput(message, 800) ||
            "Only CodexHost-managed worktrees can be cleaned up from the Git panel.",
        );
      }
      if (
        (error instanceof RpcError && error.code === "host/method-unavailable") ||
        hostCode === -32601
      ) {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.commandFailed,
          "Connected CodexHost runtime does not support managed worktree cleanup.",
        );
      }
      throw new RpcError(
        WEB_GIT_ERROR_CODES.commandFailed,
        sanitizeGitOutput(message, 800) || "Failed to remove Git worktree.",
      );
    }

    const parsedClean = worktreeStorageCleanResultSchema.safeParse(rawCleanResult);
    if (!parsedClean.success) {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.commandFailed,
        "Host returned an invalid worktree cleanup response.",
      );
    }
    const cleanResult = parsedClean.data;
    const targetItem =
      cleanResult.items.find((item) => normalizePathKey(item.path) === targetKey) ??
      cleanResult.items[0];
    if (targetItem?.status === "skipped") {
      if (targetItem.reason === "active") {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.invalidRequest,
          "Worktree is currently active in another session and cannot be removed.",
        );
      }
      if (targetItem.reason === "dirty" && !params.force) {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.worktreeDirty,
          "Worktree has uncommitted, untracked, or detached-HEAD commit changes. Confirm force removal: uncommitted and untracked files are discarded, and detached commits are archived.",
        );
      }
      throw new RpcError(
        WEB_GIT_ERROR_CODES.commandFailed,
        targetItem.reason
          ? `Worktree cleanup skipped: ${sanitizeGitOutput(targetItem.reason, 400)}`
          : "Worktree cleanup was skipped.",
      );
    }
    if (targetItem?.status === "failed" || cleanResult.removedCount === 0) {
      const reason = sanitizeGitOutput(targetItem?.reason ?? "", 800);
      if (
        !params.force &&
        /contains modified or untracked files|--force|use -f|submodules/iu.test(reason)
      ) {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.worktreeDirty,
          "Worktree has uncommitted, untracked, or detached-HEAD commit changes. Confirm force removal: uncommitted and untracked files are discarded, and detached commits are archived.",
        );
      }
      throw new RpcError(
        WEB_GIT_ERROR_CODES.commandFailed,
        reason || "Failed to remove Git worktree.",
      );
    }

    this.allowedReposCache.delete(`${params.sessionId}\0${ws.workspaceRoot}`);
    this.discoverInFlight.delete(params.sessionId);
    this.hostManagedRootsCache = undefined;
    return this.discoverRepos(params.sessionId, signal);
  }

  private async resolveRepoRoot(
    sessionId: string,
    repoPath?: string,
    signal?: AbortSignal,
  ): Promise<
    | { readonly kind: "repo"; readonly repoRoot: string }
    | { readonly kind: "remote" }
    | { readonly kind: "not-repo"; readonly reason?: string }
    | { readonly kind: "invalid-repo" }
  > {
    const ws = await this.resolveCanonicalWorkspace(sessionId, signal);
    if (ws.kind === "remote") {
      return { kind: "remote" };
    }
    if (ws.kind === "no-workspace") {
      return { kind: "not-repo", reason: "no-workspace" };
    }

    if (repoPath === undefined) {
      const currentTop = await this.resolveTopLevel(ws.workspaceRoot, signal);
      if (currentTop) {
        return { kind: "repo", repoRoot: currentTop };
      }
      const discovered = await this.discoverRepos(sessionId, signal);
      if (discovered.defaultRepoRoot) {
        return { kind: "repo", repoRoot: discovered.defaultRepoRoot };
      }
      return { kind: "not-repo" };
    }

    if (
      typeof repoPath !== "string" ||
      repoPath.length === 0 ||
      CONTROL_CHAR_PATTERN.test(repoPath)
    ) {
      return { kind: "invalid-repo" };
    }

    let canonicalRequested: string;
    try {
      canonicalRequested = await realpath(repoPath);
    } catch {
      return { kind: "invalid-repo" };
    }

    const cacheKey = `${sessionId}\0${ws.workspaceRoot}`;
    const cached = this.allowedReposCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt <= Date.now()) {
        this.allowedReposCache.delete(cacheKey);
      } else if (cached.roots.has(canonicalRequested)) {
        return { kind: "repo", repoRoot: canonicalRequested };
      }
    }

    const discovered = await this.discoverRepos(sessionId, signal);
    if (discovered.repos.some((entry) => entry.repoRoot === canonicalRequested)) {
      return { kind: "repo", repoRoot: canonicalRequested };
    }
    return { kind: "invalid-repo" };
  }

  private async requireRepoRoot(
    sessionId: string,
    repoPath?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const resolved = await this.resolveRepoRoot(sessionId, repoPath, signal);
    if (resolved.kind === "remote") {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.remoteUnsupported,
        "Git operations are not supported for remote peer sessions.",
      );
    }
    if (resolved.kind === "invalid-repo") {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.invalidPath,
        "Repository path is not registered in this workspace.",
      );
    }
    if (resolved.kind === "not-repo") {
      throw new RpcError(WEB_GIT_ERROR_CODES.notRepo, "Current workspace is not a Git repository.");
    }
    return resolved.repoRoot;
  }

  private async validateRepoPath(
    repoRoot: string,
    rawPath: string,
    options?: { readonly allowSymlinkEscape?: boolean },
  ): Promise<{ readonly repoPath: string; readonly absPath: string }> {
    if (
      typeof rawPath !== "string" ||
      rawPath.length === 0 ||
      CONTROL_CHAR_PATTERN.test(rawPath) ||
      rawPath.includes("\\") ||
      rawPath.startsWith("/") ||
      WINDOWS_DRIVE_PATTERN.test(rawPath) ||
      isAbsolute(rawPath)
    ) {
      throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Invalid repository file path.");
    }
    const segments = rawPath.split("/");
    for (const segment of segments) {
      if (segment === "" || segment === "." || segment === "..") {
        throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Invalid repository file path.");
      }
    }
    if (segments.some((segment) => segment.toLowerCase() === ".git")) {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.invalidPath,
        "Access to internal .git metadata paths is not allowed.",
      );
    }
    const absPath = resolve(repoRoot, rawPath);
    if (!isInsideRoot(repoRoot, absPath) || absPath === repoRoot) {
      throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Path escapes repository root.");
    }

    if (!options?.allowSymlinkEscape) {
      // Verify that the nearest existing ancestor's realpath stays inside repoRoot (blocks symlink escapes).
      let probe = dirname(absPath);
      for (;;) {
        try {
          const canonical = await realpath(probe);
          if (!isInsideRoot(repoRoot, canonical)) {
            throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Path escapes repository root.");
          }
          break;
        } catch (error) {
          if (error instanceof RpcError) throw error;
          const parent = dirname(probe);
          if (parent === probe || !isInsideRoot(repoRoot, parent)) break;
          probe = parent;
        }
      }
    }

    return { repoPath: rawPath, absPath };
  }

  private validateCommitSha(sha: string): string {
    if (!COMMIT_SHA_PATTERN.test(sha)) {
      throw new RpcError(WEB_GIT_ERROR_CODES.invalidRequest, "Invalid commit SHA.");
    }
    return sha;
  }

  private async validateBranchName(
    repoRoot: string,
    branch: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (
      !branch ||
      branch.startsWith("-") ||
      branch === "HEAD" ||
      branch === "@" ||
      branch.includes("@{") ||
      branch.includes("..") ||
      branch.startsWith("/") ||
      branch.endsWith("/") ||
      branch.endsWith(".lock") ||
      /\s/u.test(branch) ||
      CONTROL_CHAR_PATTERN.test(branch)
    ) {
      throw new RpcError(WEB_GIT_ERROR_CODES.invalidRequest, "Invalid branch name.");
    }
    const check = await this.execGit(repoRoot, ["check-ref-format", `refs/heads/${branch}`], {
      mode: "read",
      signal,
      allowNonZero: true,
    });
    if (check.exitCode !== 0) {
      throw new RpcError(WEB_GIT_ERROR_CODES.invalidRequest, "Invalid branch name.");
    }
    return branch;
  }

  private async hasHeadCommit(repoRoot: string, signal?: AbortSignal): Promise<boolean> {
    const check = await this.execGit(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"], {
      mode: "read",
      signal,
      allowNonZero: true,
    });
    return check.exitCode === 0;
  }

  private async readBoundedGitBlob(
    repoRoot: string,
    spec: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const result = await this.execGit(repoRoot, ["show", spec], {
      mode: "read",
      signal,
      maxBuffer: this.maxContentBytes + 1,
      allowNonZero: true,
      allowMaxBuffer: true,
    });
    if (result.exitCode !== 0 || result.maxBufferExceeded) return undefined;
    if (result.stdout.byteLength > this.maxContentBytes || isBinaryBuffer(result.stdout)) {
      return undefined;
    }
    const text = result.stdout.toString("utf8");
    if (countLines(text) > this.maxContentLines) return undefined;
    return text;
  }

  private async readBoundedWorktreeFile(absPath: string): Promise<string | undefined> {
    try {
      const fileStat = await lstat(absPath);
      let readTarget = absPath;
      let effectiveStat = fileStat;
      if (fileStat.isSymbolicLink()) {
        const target = await realpath(absPath);
        const targetStat = await stat(target);
        if (!targetStat.isFile()) return undefined;
        readTarget = target;
        effectiveStat = targetStat;
      } else if (!fileStat.isFile()) {
        return undefined;
      }
      if (effectiveStat.size > this.maxContentBytes) return undefined;
      const buf = await readFile(readTarget);
      if (buf.byteLength > this.maxContentBytes || isBinaryBuffer(buf)) return undefined;
      const text = buf.toString("utf8");
      if (countLines(text) > this.maxContentLines) return undefined;
      return text;
    } catch {
      return undefined;
    }
  }

  status(sessionId: string, signal?: AbortSignal, repoPath?: string): Promise<WebGitStatusResult> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    }
    const flightKey = `${sessionId}\0${repoPath ?? ""}`;
    const existing = this.statusInFlight.get(flightKey);
    if (existing) return existing;

    // Shared in-flight promise is registered synchronously before any async repo resolution and
    // decoupled from one caller's signal so concurrent calls deduplicate deterministically and
    // cancelling one request does not abort other callers for the same session & repository.
    const task = this.resolveAndComputeStatus(sessionId, repoPath).finally(() => {
      if (this.statusInFlight.get(flightKey) === task) {
        this.statusInFlight.delete(flightKey);
      }
    });
    this.statusInFlight.set(flightKey, task);
    return task;
  }

  private async resolveAndComputeStatus(
    sessionId: string,
    repoPath?: string,
  ): Promise<WebGitStatusResult> {
    const resolved = await this.resolveRepoRoot(sessionId, repoPath);
    if (resolved.kind === "remote") return emptyStatus("remote-unsupported");
    if (resolved.kind === "invalid-repo") {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.invalidPath,
        "Repository path is not registered in this workspace.",
      );
    }
    if (resolved.kind === "not-repo") return emptyStatus(resolved.reason);

    return this.computeStatus(resolved.repoRoot);
  }

  private async detectInProgressOperation(
    repoRoot: string,
    signal?: AbortSignal,
  ): Promise<GitInProgressOperation | undefined> {
    const probes: ReadonlyArray<readonly [string, GitInProgressOperation]> = [
      ["MERGE_HEAD", "merge"],
      ["rebase-merge", "rebase"],
      ["rebase-apply", "rebase"],
      ["CHERRY_PICK_HEAD", "cherry-pick"],
      ["REVERT_HEAD", "revert"],
    ];
    const gitPathsRaw = await this.execGit(
      repoRoot,
      ["rev-parse", ...probes.flatMap(([marker]) => ["--git-path", marker])],
      { mode: "read", signal, allowNonZero: true },
    );
    if (gitPathsRaw.exitCode !== 0) return undefined;
    const resolvedPaths = gitPathsRaw.stdout.toString("utf8").split(/\r?\n/u);
    for (let i = 0; i < probes.length; i += 1) {
      const rawPath = resolvedPaths[i]?.trim();
      if (!rawPath) continue;
      try {
        await lstat(resolve(repoRoot, rawPath));
        return probes[i]![1];
      } catch {
        // Marker does not exist.
      }
    }
    return undefined;
  }

  private async computeStatus(repoRoot: string): Promise<WebGitStatusResult> {
    const [porcelain, stagedNumstatRaw, unstagedNumstatRaw, inProgressOperation] =
      await Promise.all([
        this.execGit(repoRoot, ["status", "--porcelain=v2", "--branch", "-z", "-uall"], {
          mode: "read",
        }),
        this.execGit(
          repoRoot,
          ["diff", "--numstat", "--cached", "-z", "--no-ext-diff", "--no-textconv"],
          { mode: "read", allowNonZero: true },
        ),
        this.execGit(repoRoot, ["diff", "--numstat", "-z", "--no-ext-diff", "--no-textconv"], {
          mode: "read",
          allowNonZero: true,
        }),
        this.detectInProgressOperation(repoRoot),
      ]);

    const stagedNumstat =
      stagedNumstatRaw.exitCode === 0
        ? parseNumstat(stagedNumstatRaw.stdout.toString("utf8"))
        : new Map<string, GitNumstatEntry>();
    const unstagedNumstat =
      unstagedNumstatRaw.exitCode === 0
        ? parseNumstat(unstagedNumstatRaw.stdout.toString("utf8"))
        : new Map<string, GitNumstatEntry>();

    const status = parsePorcelainV2Status(
      porcelain.stdout.toString("utf8"),
      stagedNumstat,
      unstagedNumstat,
      repoRoot,
    );
    return inProgressOperation === undefined ? status : { ...status, inProgressOperation };
  }

  async diff(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
      readonly path: string;
      readonly scope: GitDiffScope;
      readonly commitSha?: string | undefined;
      readonly force?: boolean | undefined;
    },
    signal?: AbortSignal,
  ): Promise<WebGitDiffResult> {
    const repoRoot = await this.requireRepoRoot(params.sessionId, params.repoPath, signal);
    const { repoPath, absPath } = await this.validateRepoPath(repoRoot, params.path, {
      allowSymlinkEscape: true,
    });
    const force = params.force === true;

    if (params.scope === "commit") {
      if (!params.commitSha) {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.invalidRequest,
          "commitSha is required when scope is 'commit'.",
        );
      }
      const sha = this.validateCommitSha(params.commitSha);
      return this.computeCommitDiff(repoRoot, repoPath, sha, force, signal);
    }

    if (params.scope === "head") {
      return this.computeHeadDiff(repoRoot, repoPath, absPath, force, signal);
    }

    if (params.scope === "unstaged") {
      const untrackedCheck = await this.execGit(
        repoRoot,
        ["ls-files", "--others", "--exclude-standard", "-z", "--", repoPath],
        { mode: "read", signal },
      );
      const untrackedPaths = untrackedCheck.stdout.toString("utf8").split("\0").filter(Boolean);
      if (untrackedPaths.includes(repoPath)) {
        return this.computeUntrackedDiff(repoPath, absPath, force, "unstaged");
      }
      return this.computeWorkingTreeDiff(repoRoot, repoPath, absPath, force, signal);
    }

    return this.computeStagedDiff(repoRoot, repoPath, force, signal);
  }

  private async computeUntrackedDiff(
    repoPath: string,
    absPath: string,
    force: boolean,
    scope: "unstaged" | "head" = "unstaged",
  ): Promise<WebGitDiffResult> {
    let fileStat;
    try {
      fileStat = await lstat(absPath);
    } catch {
      return {
        path: repoPath,
        status: "untracked",
        scope,
        binary: false,
        tooLarge: false,
        totalLines: 0,
        additions: 0,
        deletions: 0,
        patch: "",
        oldContent: "",
        newContent: "",
      };
    }

    let readTarget = absPath;
    let effectiveStat = fileStat;
    if (fileStat.isSymbolicLink()) {
      const target = await realpath(absPath).catch(() => undefined);
      if (!target) {
        return {
          path: repoPath,
          status: "untracked",
          scope,
          binary: false,
          tooLarge: false,
          totalLines: 0,
          additions: 0,
          deletions: 0,
          patch: "",
          oldContent: "",
          newContent: "",
        };
      }
      const targetStat = await stat(target).catch(() => undefined);
      if (!targetStat?.isFile()) {
        throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Path is not a file.");
      }
      readTarget = target;
      effectiveStat = targetStat;
    } else if (!fileStat.isFile()) {
      throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Path is not a file.");
    }

    if (effectiveStat.size > this.maxForceDiffBytes) {
      return {
        path: repoPath,
        status: "untracked",
        scope,
        binary: false,
        tooLarge: true,
        totalLines: 0,
        additions: 0,
        deletions: 0,
        patch: "",
        truncatedReason: "File exceeds the maximum 4 MiB diff limit.",
      };
    }

    // Sniff first 8 KiB for binary bytes before reading large files into UTF-8 strings.
    const handle = await open(readTarget, "r");
    try {
      const probeSize = Math.min(effectiveStat.size, BINARY_SNIFF_BYTES);
      const probe = Buffer.alloc(probeSize);
      if (probeSize > 0) await handle.read(probe, 0, probeSize, 0);
      if (isBinaryBuffer(probe)) {
        return {
          path: repoPath,
          status: "untracked",
          scope,
          binary: true,
          tooLarge: false,
          totalLines: 0,
          additions: 0,
          deletions: 0,
          patch: "",
        };
      }
    } finally {
      await handle.close();
    }

    const buffer = await readFile(readTarget);
    if (isBinaryBuffer(buffer)) {
      return {
        path: repoPath,
        status: "untracked",
        scope,
        binary: true,
        tooLarge: false,
        totalLines: 0,
        additions: 0,
        deletions: 0,
        patch: "",
      };
    }

    const text = buffer.toString("utf8");
    const lineCount = countLines(text);

    if (!force && (buffer.byteLength > this.maxDiffBytes || lineCount > this.maxDiffLines)) {
      const reason =
        lineCount > this.maxDiffLines
          ? `Diff has ${lineCount} lines (limit ${this.maxDiffLines}).`
          : `File size ${buffer.byteLength} bytes exceeds ${this.maxDiffBytes} byte limit.`;
      return {
        path: repoPath,
        status: "untracked",
        scope,
        binary: false,
        tooLarge: true,
        totalLines: lineCount,
        additions: lineCount,
        deletions: 0,
        patch: "",
        truncatedReason: reason,
      };
    }

    const { patch } = buildUntrackedUnifiedDiff(repoPath, text);
    const patchBytes = Buffer.byteLength(patch, "utf8");
    const patchLines = countLines(patch);
    if (!force && (patchBytes > this.maxDiffBytes || patchLines > this.maxDiffLines)) {
      return {
        path: repoPath,
        status: "untracked",
        scope,
        binary: false,
        tooLarge: true,
        totalLines: patchLines,
        additions: lineCount,
        deletions: 0,
        patch: "",
        truncatedReason: `Diff exceeds preview limit (${patchLines} lines, ${patchBytes} bytes).`,
      };
    }
    if (patchBytes > this.maxForceDiffBytes) {
      return {
        path: repoPath,
        status: "untracked",
        scope,
        binary: false,
        tooLarge: true,
        totalLines: patchLines,
        additions: lineCount,
        deletions: 0,
        patch: "",
        truncatedReason: "Diff exceeds the maximum 4 MiB limit.",
      };
    }

    const includeNewContent =
      buffer.byteLength <= this.maxContentBytes && lineCount <= this.maxContentLines;

    return {
      path: repoPath,
      status: "untracked",
      scope,
      binary: false,
      tooLarge: false,
      totalLines: patchLines,
      additions: lineCount,
      deletions: 0,
      patch,
      oldContent: "",
      ...(includeNewContent ? { newContent: text } : {}),
    };
  }

  private async computeHeadDiff(
    repoRoot: string,
    repoPath: string,
    absPath: string,
    force: boolean,
    signal?: AbortSignal,
  ): Promise<WebGitDiffResult> {
    const [headExists, untrackedCheck] = await Promise.all([
      this.hasHeadCommit(repoRoot, signal),
      this.execGit(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z", "--", repoPath], {
        mode: "read",
        signal,
      }),
    ]);

    const untrackedPaths = untrackedCheck.stdout.toString("utf8").split("\0").filter(Boolean);
    if (untrackedPaths.includes(repoPath)) {
      let existsInHead = false;
      if (headExists) {
        const headCheck = await this.execGit(repoRoot, ["cat-file", "-e", `HEAD:${repoPath}`], {
          mode: "read",
          signal,
          allowNonZero: true,
        });
        existsInHead = headCheck.exitCode === 0;
      }
      if (!existsInHead) {
        return this.computeUntrackedDiff(repoPath, absPath, force, "head");
      }
    }

    const baseRef = headExists ? "HEAD" : EMPTY_TREE_SHA;
    const [nameStatusRaw, numstatRaw] = await Promise.all([
      this.execGit(
        repoRoot,
        ["diff", "--name-status", "-z", "-M", "--no-ext-diff", "--no-textconv", baseRef],
        { mode: "read", signal },
      ),
      this.execGit(
        repoRoot,
        ["diff", "--numstat", "-z", "-M", "--no-ext-diff", "--no-textconv", baseRef],
        { mode: "read", signal },
      ),
    ]);

    const entries = parseNameStatus(nameStatusRaw.stdout.toString("utf8"));
    const meta = entries.find((item) => item.path === repoPath);
    const numstatMap = parseNumstat(numstatRaw.stdout.toString("utf8"));
    const stats = numstatMap.get(repoPath);
    const status: GitFileStatus = meta?.status ?? "modified";
    const originalPath = meta?.originalPath;
    const additions = stats?.additions ?? 0;
    const deletions = stats?.deletions ?? 0;

    if (stats?.binary) {
      return {
        path: repoPath,
        ...(originalPath ? { originalPath } : {}),
        status,
        scope: "head",
        binary: true,
        tooLarge: false,
        totalLines: 0,
        additions: 0,
        deletions: 0,
        patch: "",
      };
    }

    const diffPaths = originalPath ? [originalPath, repoPath] : [repoPath];
    const patchResult = await this.execGit(
      repoRoot,
      ["diff", "-M", "--no-ext-diff", "--no-textconv", "-U3", baseRef, "--", ...diffPaths],
      {
        mode: "read",
        signal,
        maxBuffer: this.maxForceDiffBytes + 1,
        allowMaxBuffer: true,
      },
    );

    const finalized = this.finalizePatchResult({
      path: repoPath,
      ...(originalPath ? { originalPath } : {}),
      status,
      scope: "head",
      additions,
      deletions,
      force,
      patchResult,
    });
    if (finalized.binary || finalized.tooLarge) return finalized;

    const [oldContent, newContent, stageInfoRaw] = await Promise.all([
      !headExists || status === "added"
        ? Promise.resolve("")
        : this.readBoundedGitBlob(repoRoot, `HEAD:${originalPath ?? repoPath}`, signal),
      status === "deleted" ? Promise.resolve("") : this.readBoundedWorktreeFile(absPath),
      this.execGit(repoRoot, ["ls-files", "--stage", "-z", "--", repoPath], {
        mode: "read",
        signal,
      }),
    ]);

    const stageLines = stageInfoRaw.stdout.toString("utf8").split("\0").filter(Boolean);
    const hasStageZero = stageLines.some((line) => /\s0\t/u.test(line));
    const hasUnmergedStages = stageLines.some((line) => /\s[123]\t/u.test(line));

    let rawIndexContent: string | undefined;
    if (hasStageZero) {
      rawIndexContent = await this.readBoundedGitBlob(repoRoot, `:${repoPath}`, signal);
    } else if (!hasUnmergedStages && headExists && status !== "added") {
      // File exists in HEAD and was removed from the index (staged deletion).
      rawIndexContent = "";
    }

    const includeIndexContent =
      rawIndexContent !== undefined &&
      (oldContent === undefined ||
        newContent === undefined ||
        rawIndexContent !== oldContent ||
        rawIndexContent !== newContent);

    return {
      ...finalized,
      ...(oldContent === undefined ? {} : { oldContent }),
      ...(includeIndexContent ? { indexContent: rawIndexContent } : {}),
      ...(newContent === undefined ? {} : { newContent }),
    };
  }

  private async computeWorkingTreeDiff(
    repoRoot: string,
    repoPath: string,
    absPath: string,
    force: boolean,
    signal?: AbortSignal,
  ): Promise<WebGitDiffResult> {
    const [numstatRaw, nameStatusRaw] = await Promise.all([
      this.execGit(
        repoRoot,
        ["diff", "--numstat", "-z", "--no-ext-diff", "--no-textconv", "--", repoPath],
        {
          mode: "read",
          signal,
        },
      ),
      this.execGit(
        repoRoot,
        ["diff", "--name-status", "-z", "--no-ext-diff", "--no-textconv", "--", repoPath],
        { mode: "read", signal },
      ),
    ]);

    const numstatMap = parseNumstat(numstatRaw.stdout.toString("utf8"));
    const stats = numstatMap.get(repoPath);
    const meta = parseNameStatus(nameStatusRaw.stdout.toString("utf8"))[0];
    const status: GitFileStatus = meta?.status ?? "modified";
    const additions = stats?.additions ?? 0;
    const deletions = stats?.deletions ?? 0;

    if (stats?.binary) {
      return {
        path: repoPath,
        status,
        scope: "unstaged",
        binary: true,
        tooLarge: false,
        totalLines: 0,
        additions: 0,
        deletions: 0,
        patch: "",
      };
    }

    const patchResult = await this.execGit(
      repoRoot,
      ["diff", "--no-ext-diff", "--no-textconv", "-U3", "--", repoPath],
      {
        mode: "read",
        signal,
        maxBuffer: this.maxForceDiffBytes + 1,
        allowMaxBuffer: true,
      },
    );

    const finalized = this.finalizePatchResult({
      path: repoPath,
      status,
      scope: "unstaged",
      additions,
      deletions,
      force,
      patchResult,
    });
    if (finalized.binary || finalized.tooLarge) return finalized;

    const [oldContent, newContent] = await Promise.all([
      status === "added"
        ? Promise.resolve("")
        : this.readBoundedGitBlob(repoRoot, `:${repoPath}`, signal),
      status === "deleted" ? Promise.resolve("") : this.readBoundedWorktreeFile(absPath),
    ]);

    return {
      ...finalized,
      ...(oldContent === undefined ? {} : { oldContent }),
      ...(newContent === undefined ? {} : { newContent }),
    };
  }

  private async computeStagedDiff(
    repoRoot: string,
    repoPath: string,
    force: boolean,
    signal?: AbortSignal,
  ): Promise<WebGitDiffResult> {
    const [nameStatusRaw, numstatRaw] = await Promise.all([
      this.execGit(
        repoRoot,
        ["diff", "--cached", "--name-status", "-z", "-M", "--no-ext-diff", "--no-textconv"],
        { mode: "read", signal },
      ),
      this.execGit(
        repoRoot,
        ["diff", "--cached", "--numstat", "-z", "-M", "--no-ext-diff", "--no-textconv"],
        { mode: "read", signal },
      ),
    ]);

    const entries = parseNameStatus(nameStatusRaw.stdout.toString("utf8"));
    const meta = entries.find((item) => item.path === repoPath);
    const numstatMap = parseNumstat(numstatRaw.stdout.toString("utf8"));
    const stats = numstatMap.get(repoPath);
    const status: GitFileStatus = meta?.status ?? "modified";
    const originalPath = meta?.originalPath;
    const additions = stats?.additions ?? 0;
    const deletions = stats?.deletions ?? 0;

    if (stats?.binary) {
      return {
        path: repoPath,
        ...(originalPath ? { originalPath } : {}),
        status,
        scope: "staged",
        binary: true,
        tooLarge: false,
        totalLines: 0,
        additions: 0,
        deletions: 0,
        patch: "",
      };
    }

    const diffPaths = originalPath ? [originalPath, repoPath] : [repoPath];
    const patchResult = await this.execGit(
      repoRoot,
      ["diff", "--cached", "-M", "--no-ext-diff", "--no-textconv", "-U3", "--", ...diffPaths],
      {
        mode: "read",
        signal,
        maxBuffer: this.maxForceDiffBytes + 1,
        allowMaxBuffer: true,
      },
    );

    const finalized = this.finalizePatchResult({
      path: repoPath,
      ...(originalPath ? { originalPath } : {}),
      status,
      scope: "staged",
      additions,
      deletions,
      force,
      patchResult,
    });
    if (finalized.binary || finalized.tooLarge) return finalized;

    const headExists = await this.hasHeadCommit(repoRoot, signal);
    const [oldContent, newContent] = await Promise.all([
      status === "added" || !headExists
        ? Promise.resolve("")
        : this.readBoundedGitBlob(repoRoot, `HEAD:${originalPath ?? repoPath}`, signal),
      status === "deleted"
        ? Promise.resolve("")
        : this.readBoundedGitBlob(repoRoot, `:${repoPath}`, signal),
    ]);

    return {
      ...finalized,
      ...(oldContent === undefined ? {} : { oldContent }),
      ...(newContent === undefined ? {} : { newContent }),
    };
  }

  private async computeCommitDiff(
    repoRoot: string,
    repoPath: string,
    sha: string,
    force: boolean,
    signal?: AbortSignal,
  ): Promise<WebGitDiffResult> {
    const [nameStatusRaw, numstatRaw, parentsRaw] = await Promise.all([
      this.execGit(
        repoRoot,
        [
          "show",
          "--format=",
          "--name-status",
          "-z",
          "--root",
          "-m",
          "--first-parent",
          "-M",
          "--no-ext-diff",
          "--no-textconv",
          sha,
        ],
        { mode: "read", signal },
      ),
      this.execGit(
        repoRoot,
        [
          "show",
          "--format=",
          "--numstat",
          "-z",
          "--root",
          "-m",
          "--first-parent",
          "-M",
          "--no-ext-diff",
          "--no-textconv",
          sha,
        ],
        { mode: "read", signal },
      ),
      this.execGit(repoRoot, ["show", "--no-patch", "--format=%P", sha], {
        mode: "read",
        signal,
      }),
    ]);

    const entries = parseNameStatus(nameStatusRaw.stdout.toString("utf8"));
    const meta = entries.find((item) => item.path === repoPath);
    const parents = parentsRaw.stdout.toString("utf8").trim().split(/\s+/u).filter(Boolean);

    if (!meta && parents.length === 3) {
      const untrackedParent = await this.resolveStashUntrackedParent(repoRoot, parents, signal);
      if (untrackedParent) {
        return this.computeStashUntrackedCommitDiff(
          repoRoot,
          repoPath,
          sha,
          untrackedParent,
          force,
          signal,
        );
      }
    }

    const numstatMap = parseNumstat(numstatRaw.stdout.toString("utf8"));
    const stats = numstatMap.get(repoPath);
    const status: GitFileStatus = meta?.status ?? "modified";
    const originalPath = meta?.originalPath;
    const additions = stats?.additions ?? 0;
    const deletions = stats?.deletions ?? 0;

    if (stats?.binary) {
      return {
        path: repoPath,
        ...(originalPath ? { originalPath } : {}),
        status,
        scope: "commit",
        commitSha: sha,
        binary: true,
        tooLarge: false,
        totalLines: 0,
        additions: 0,
        deletions: 0,
        patch: "",
      };
    }

    const diffPaths = originalPath ? [originalPath, repoPath] : [repoPath];
    const patchResult = await this.execGit(
      repoRoot,
      [
        "show",
        "--format=",
        "--root",
        "-m",
        "--first-parent",
        "-M",
        "--no-ext-diff",
        "--no-textconv",
        "-U3",
        sha,
        "--",
        ...diffPaths,
      ],
      {
        mode: "read",
        signal,
        maxBuffer: this.maxForceDiffBytes + 1,
        allowMaxBuffer: true,
      },
    );

    const finalized = this.finalizePatchResult({
      path: repoPath,
      ...(originalPath ? { originalPath } : {}),
      status,
      scope: "commit",
      commitSha: sha,
      additions,
      deletions,
      force,
      patchResult,
    });
    if (finalized.binary || finalized.tooLarge) return finalized;

    const firstParent = parents[0];
    const [oldContent, newContent] = await Promise.all([
      status === "added" || !firstParent
        ? Promise.resolve("")
        : this.readBoundedGitBlob(repoRoot, `${firstParent}:${originalPath ?? repoPath}`, signal),
      status === "deleted"
        ? Promise.resolve("")
        : this.readBoundedGitBlob(repoRoot, `${sha}:${repoPath}`, signal),
    ]);

    return {
      ...finalized,
      ...(oldContent === undefined ? {} : { oldContent }),
      ...(newContent === undefined ? {} : { newContent }),
    };
  }

  private async resolveStashUntrackedParent(
    repoRoot: string,
    parents: readonly string[],
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (parents.length !== 3) return undefined;
    const thirdParent = parents[2];
    if (!thirdParent) return undefined;
    const meta = await this.execGit(
      repoRoot,
      ["show", "--no-patch", "--format=%P%x1f%s", thirdParent],
      { mode: "read", signal, allowNonZero: true },
    );
    if (meta.exitCode !== 0) return undefined;
    const [p3Parents = "", p3Subject = ""] = meta.stdout.toString("utf8").split(FIELD_SEPARATOR);
    if (p3Parents.trim() === "" && p3Subject.trim().startsWith("untracked files on ")) {
      return thirdParent;
    }
    return undefined;
  }

  private async computeStashUntrackedCommitDiff(
    repoRoot: string,
    repoPath: string,
    stashSha: string,
    untrackedParent: string,
    force: boolean,
    signal?: AbortSignal,
  ): Promise<WebGitDiffResult> {
    const [nameStatusRaw, numstatRaw] = await Promise.all([
      this.execGit(
        repoRoot,
        [
          "show",
          "--format=",
          "--name-status",
          "-z",
          "--root",
          "--no-ext-diff",
          "--no-textconv",
          untrackedParent,
          "--",
          repoPath,
        ],
        { mode: "read", signal },
      ),
      this.execGit(
        repoRoot,
        [
          "show",
          "--format=",
          "--numstat",
          "-z",
          "--root",
          "--no-ext-diff",
          "--no-textconv",
          untrackedParent,
          "--",
          repoPath,
        ],
        { mode: "read", signal },
      ),
    ]);

    const meta = parseNameStatus(nameStatusRaw.stdout.toString("utf8")).find(
      (item) => item.path === repoPath,
    );
    const stats = parseNumstat(numstatRaw.stdout.toString("utf8")).get(repoPath);
    const status: GitFileStatus = meta?.status ?? "added";
    const additions = stats?.additions ?? 0;
    const deletions = stats?.deletions ?? 0;

    if (stats?.binary) {
      return {
        path: repoPath,
        status,
        scope: "commit",
        commitSha: stashSha,
        binary: true,
        tooLarge: false,
        totalLines: 0,
        additions: 0,
        deletions: 0,
        patch: "",
      };
    }

    const patchResult = await this.execGit(
      repoRoot,
      [
        "show",
        "--format=",
        "--root",
        "--no-ext-diff",
        "--no-textconv",
        "-U3",
        untrackedParent,
        "--",
        repoPath,
      ],
      {
        mode: "read",
        signal,
        maxBuffer: this.maxForceDiffBytes + 1,
        allowMaxBuffer: true,
      },
    );

    const finalized = this.finalizePatchResult({
      path: repoPath,
      status,
      scope: "commit",
      commitSha: stashSha,
      additions,
      deletions,
      force,
      patchResult,
    });
    if (finalized.binary || finalized.tooLarge) return finalized;

    const newContent = await this.readBoundedGitBlob(
      repoRoot,
      `${untrackedParent}:${repoPath}`,
      signal,
    );

    return {
      ...finalized,
      oldContent: "",
      ...(newContent === undefined ? {} : { newContent }),
    };
  }

  private finalizePatchResult(input: {
    readonly path: string;
    readonly originalPath?: string;
    readonly status: GitFileStatus;
    readonly scope: GitDiffScope;
    readonly commitSha?: string;
    readonly additions: number;
    readonly deletions: number;
    readonly force: boolean;
    readonly patchResult: GitRunResult;
  }): WebGitDiffResult {
    const base = {
      path: input.path,
      ...(input.originalPath ? { originalPath: input.originalPath } : {}),
      status: input.status,
      scope: input.scope,
      ...(input.commitSha ? { commitSha: input.commitSha } : {}),
    };

    if (
      input.patchResult.maxBufferExceeded ||
      input.patchResult.stdout.byteLength > this.maxForceDiffBytes
    ) {
      return {
        ...base,
        binary: false,
        tooLarge: true,
        totalLines: input.additions + input.deletions,
        additions: input.additions,
        deletions: input.deletions,
        patch: "",
        truncatedReason: "Diff exceeds the maximum 4 MiB limit.",
      };
    }

    if (isBinaryBuffer(input.patchResult.stdout)) {
      return {
        ...base,
        binary: true,
        tooLarge: false,
        totalLines: 0,
        additions: 0,
        deletions: 0,
        patch: "",
      };
    }

    const patch = input.patchResult.stdout.toString("utf8").replace(/^\n+/u, "");
    if (/^Binary files .+ differ$/mu.test(patch) && !patch.includes("\n@@ ")) {
      return {
        ...base,
        binary: true,
        tooLarge: false,
        totalLines: 0,
        additions: 0,
        deletions: 0,
        patch: "",
      };
    }

    const patchBytes = Buffer.byteLength(patch, "utf8");
    const totalLines = countLines(patch);

    if (!input.force && (patchBytes > this.maxDiffBytes || totalLines > this.maxDiffLines)) {
      const reason =
        totalLines > this.maxDiffLines
          ? `Diff has ${totalLines} lines (limit ${this.maxDiffLines}).`
          : `Diff size ${patchBytes} bytes exceeds ${this.maxDiffBytes} byte limit.`;
      return {
        ...base,
        binary: false,
        tooLarge: true,
        totalLines,
        additions: input.additions,
        deletions: input.deletions,
        patch: "",
        truncatedReason: reason,
      };
    }

    return {
      ...base,
      binary: false,
      tooLarge: false,
      totalLines,
      additions: input.additions,
      deletions: input.deletions,
      patch,
    };
  }

  async log(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
      readonly limit?: number | undefined;
      readonly skip?: number | undefined;
      readonly all?: boolean | undefined;
    },
    signal?: AbortSignal,
  ): Promise<WebGitLogResult> {
    const repoRoot = await this.requireRepoRoot(params.sessionId, params.repoPath, signal);
    if (!(await this.hasHeadCommit(repoRoot, signal))) {
      return { commits: [], hasMore: false };
    }

    const limit = Math.min(Math.max(params.limit ?? 60, 1), 200);
    const skip = Math.max(params.skip ?? 0, 0);
    const all = params.all ?? true;

    const format = ["%x1e%H", "%h", "%P", "%s", "%b", "%an", "%ae", "%aI", "%D"].join("%x1f");

    const args = [
      "log",
      "--topo-order",
      ...(all ? ["--all"] : []),
      `--max-count=${limit + 1}`,
      `--skip=${skip}`,
      "--decorate=full",
      `--format=${format}`,
    ];

    const result = await this.execGit(repoRoot, args, { mode: "read", signal });
    const rawRecords = result.stdout.toString("utf8").split(RECORD_SEPARATOR).filter(Boolean);
    const commits: GitCommitNode[] = [];

    for (const record of rawRecords) {
      const fields = record.split(FIELD_SEPARATOR);
      const sha = fields[0]?.trim() ?? "";
      if (!sha) continue;
      const shortSha = fields[1]?.trim() ?? sha.slice(0, 7);
      const parentsRaw = fields[2]?.trim() ?? "";
      const subject = fields[3] ?? "";
      const bodyRaw = (fields[4] ?? "").trimEnd();
      const authorName = fields[5] ?? "";
      const authorEmail = fields[6]?.trim() ?? "";
      const authoredAt = fields[7]?.trim() ?? "";
      const refsRaw = fields[8]?.trim() ?? "";

      commits.push({
        sha,
        shortSha,
        parents: parentsRaw ? parentsRaw.split(/\s+/u).filter(Boolean) : [],
        subject,
        ...(bodyRaw ? { body: bodyRaw } : {}),
        authorName,
        ...(authorEmail ? { authorEmail } : {}),
        authoredAt,
        refs: parseCommitRefs(refsRaw),
      });
    }

    const hasMore = commits.length > limit;
    return {
      commits: hasMore ? commits.slice(0, limit) : commits,
      hasMore,
    };
  }

  async commitFiles(
    sessionId: string,
    rawSha: string,
    signal?: AbortSignal,
    repoPath?: string,
  ): Promise<WebGitCommitFilesResult> {
    const repoRoot = await this.requireRepoRoot(sessionId, repoPath, signal);
    const sha = this.validateCommitSha(rawSha);

    const [metaRaw, nameStatusRaw, numstatRaw] = await Promise.all([
      this.execGit(
        repoRoot,
        ["show", "--no-patch", "--format=%H%x1f%h%x1f%s%x1f%b%x1f%an%x1f%aI%x1f%P", sha],
        { mode: "read", signal },
      ),
      this.execGit(
        repoRoot,
        [
          "show",
          "--format=",
          "--name-status",
          "-z",
          "--root",
          "-m",
          "--first-parent",
          "-M",
          "--no-ext-diff",
          "--no-textconv",
          sha,
        ],
        { mode: "read", signal },
      ),
      this.execGit(
        repoRoot,
        [
          "show",
          "--format=",
          "--numstat",
          "-z",
          "--root",
          "-m",
          "--first-parent",
          "-M",
          "--no-ext-diff",
          "--no-textconv",
          sha,
        ],
        { mode: "read", signal },
      ),
    ]);

    const fields = metaRaw.stdout.toString("utf8").split(FIELD_SEPARATOR);
    const fullSha = fields[0]?.trim() ?? sha;
    const shortSha = fields[1]?.trim() ?? fullSha.slice(0, 7);
    const subject = fields[2] ?? "";
    const body = (fields[3] ?? "").trimEnd();
    const authorName = fields[4] ?? "";
    const authoredAt = fields[5]?.trim() ?? "";
    const parents = (fields[6] ?? "").trim().split(/\s+/u).filter(Boolean);

    const numstat = parseNumstat(numstatRaw.stdout.toString("utf8"));
    const files = parseNameStatus(nameStatusRaw.stdout.toString("utf8")).map((entry) =>
      applyNumstat(entry, numstat),
    );

    if (parents.length === 3) {
      const untrackedParent = await this.resolveStashUntrackedParent(repoRoot, parents, signal);
      if (untrackedParent) {
        const [untrackedNameStatusRaw, untrackedNumstatRaw] = await Promise.all([
          this.execGit(
            repoRoot,
            [
              "show",
              "--format=",
              "--name-status",
              "-z",
              "--root",
              "--no-ext-diff",
              "--no-textconv",
              untrackedParent,
            ],
            { mode: "read", signal },
          ),
          this.execGit(
            repoRoot,
            [
              "show",
              "--format=",
              "--numstat",
              "-z",
              "--root",
              "--no-ext-diff",
              "--no-textconv",
              untrackedParent,
            ],
            { mode: "read", signal },
          ),
        ]);
        const untrackedNumstat = parseNumstat(untrackedNumstatRaw.stdout.toString("utf8"));
        const existingPaths = new Set(files.map((item) => item.path));
        for (const entry of parseNameStatus(untrackedNameStatusRaw.stdout.toString("utf8"))) {
          if (!existingPaths.has(entry.path)) {
            files.push(applyNumstat(entry, untrackedNumstat));
          }
        }
      }
    }

    return {
      sha: fullSha,
      shortSha,
      subject,
      ...(body ? { body } : {}),
      authorName,
      authoredAt,
      files,
    };
  }

  async branches(
    sessionId: string,
    signal?: AbortSignal,
    repoPath?: string,
  ): Promise<WebGitBranchesResult> {
    const repoRoot = await this.requireRepoRoot(sessionId, repoPath, signal);

    const [symref, localRaw, remoteRaw] = await Promise.all([
      this.execGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
        mode: "read",
        signal,
        allowNonZero: true,
      }),
      this.execGit(
        repoRoot,
        [
          "for-each-ref",
          "--format=%(refname:short)%1f%(HEAD)%1f%(upstream:short)%1f%(upstream:track,nobracket)%1f%(objectname:short)",
          "refs/heads",
        ],
        { mode: "read", signal },
      ),
      this.execGit(
        repoRoot,
        [
          "for-each-ref",
          "--format=%(refname:short)%1f%(objectname:short)%1f%(symref)",
          "refs/remotes",
        ],
        { mode: "read", signal },
      ),
    ]);

    const local: GitBranchInfo[] = [];
    for (const line of localRaw.stdout.toString("utf8").split("\n")) {
      if (!line) continue;
      const [name, headMarker, upstream, track, lastCommitSha] = line.split(FIELD_SEPARATOR);
      if (!name) continue;
      const tracking = parseBranchTrack(track ?? "");
      local.push({
        name,
        current: headMarker === "*",
        ...(upstream ? { upstream } : {}),
        ...(tracking.ahead === undefined ? {} : { ahead: tracking.ahead }),
        ...(tracking.behind === undefined ? {} : { behind: tracking.behind }),
        ...(lastCommitSha ? { lastCommitSha } : {}),
      });
    }

    const remote: GitBranchInfo[] = [];
    for (const line of remoteRaw.stdout.toString("utf8").split("\n")) {
      if (!line) continue;
      const [name, lastCommitSha, sym] = line.split(FIELD_SEPARATOR);
      if (!name || sym || name.endsWith("/HEAD")) continue;
      remote.push({
        name,
        current: false,
        ...(lastCommitSha ? { lastCommitSha } : {}),
      });
    }

    const currentLocal = local.find((b) => b.current)?.name;
    const symName =
      symref.exitCode === 0 ? symref.stdout.toString("utf8").trim() || undefined : undefined;
    const current = currentLocal ?? symName;
    const detached = current === undefined;

    return {
      ...(current === undefined ? {} : { current }),
      detached,
      local,
      remote,
    };
  }

  async stage(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
      readonly paths?: readonly string[] | undefined;
      readonly all?: boolean | undefined;
    },
    signal?: AbortSignal,
  ): Promise<WebGitOkResult> {
    const repoRoot = await this.requireRepoRoot(params.sessionId, params.repoPath, signal);
    if (params.all) {
      await this.execGit(repoRoot, ["add", "-A"], { mode: "write", signal });
      return { ok: true };
    }
    if (!params.paths || params.paths.length === 0) {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.invalidRequest,
        "Either 'all: true' or non-empty 'paths' is required.",
      );
    }
    const validated = await Promise.all(
      params.paths.map((p) => this.validateRepoPath(repoRoot, p)),
    );
    await this.execGit(repoRoot, ["add", "--", ...validated.map((v) => v.repoPath)], {
      mode: "write",
      signal,
    });
    return { ok: true };
  }

  async unstage(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
      readonly paths?: readonly string[] | undefined;
      readonly all?: boolean | undefined;
    },
    signal?: AbortSignal,
  ): Promise<WebGitOkResult> {
    const repoRoot = await this.requireRepoRoot(params.sessionId, params.repoPath, signal);
    const hasHead = await this.hasHeadCommit(repoRoot, signal);

    if (params.all) {
      if (hasHead) {
        await this.execGit(repoRoot, ["reset", "HEAD", "--"], { mode: "write", signal });
      } else {
        await this.execGit(repoRoot, ["read-tree", "--empty"], { mode: "write", signal });
      }
      return { ok: true };
    }

    if (!params.paths || params.paths.length === 0) {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.invalidRequest,
        "Either 'all: true' or non-empty 'paths' is required.",
      );
    }
    const validated = await Promise.all(
      params.paths.map((p) => this.validateRepoPath(repoRoot, p)),
    );
    const paths = validated.map((v) => v.repoPath);
    if (hasHead) {
      await this.execGit(repoRoot, ["reset", "HEAD", "--", ...paths], { mode: "write", signal });
    } else {
      await this.execGit(repoRoot, ["rm", "--cached", "--", ...paths], { mode: "write", signal });
    }
    return { ok: true };
  }

  async discard(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
      readonly paths: readonly string[];
      readonly includeUntracked?: boolean | undefined;
    },
    signal?: AbortSignal,
  ): Promise<WebGitOkResult> {
    const repoRoot = await this.requireRepoRoot(params.sessionId, params.repoPath, signal);
    const validated = await Promise.all(
      params.paths.map((p) => this.validateRepoPath(repoRoot, p)),
    );
    const repoPaths = validated.map((v) => v.repoPath);

    const [trackedRaw, untrackedRaw] = await Promise.all([
      this.execGit(repoRoot, ["ls-files", "-z", "--", ...repoPaths], { mode: "read", signal }),
      this.execGit(
        repoRoot,
        ["ls-files", "--others", "--exclude-standard", "-z", "--", ...repoPaths],
        { mode: "read", signal },
      ),
    ]);

    const trackedSet = new Set(trackedRaw.stdout.toString("utf8").split("\0").filter(Boolean));
    const untrackedSet = new Set(untrackedRaw.stdout.toString("utf8").split("\0").filter(Boolean));

    const trackedPaths = repoPaths.filter((p) => trackedSet.has(p));
    if (trackedPaths.length > 0) {
      await this.execGit(repoRoot, ["checkout", "--", ...trackedPaths], {
        mode: "write",
        signal,
      });
    }

    if (params.includeUntracked) {
      for (const entry of validated) {
        if (!untrackedSet.has(entry.repoPath)) continue;
        // Double-check parent realpath stays within repoRoot before removing untracked files.
        const parentReal = await realpath(dirname(entry.absPath));
        if (!isInsideRoot(repoRoot, parentReal)) {
          throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Path escapes repository root.");
        }
        await rm(entry.absPath, { force: true, recursive: true });
      }
    }

    return { ok: true };
  }

  async commit(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
      readonly message: string;
      readonly amend?: boolean | undefined;
    },
    signal?: AbortSignal,
  ): Promise<WebGitCommitResult> {
    const repoRoot = await this.requireRepoRoot(params.sessionId, params.repoPath, signal);
    if (params.message.trim().length === 0) {
      throw new RpcError(WEB_GIT_ERROR_CODES.invalidRequest, "Commit message cannot be empty.");
    }
    const args = ["commit", ...(params.amend ? ["--amend"] : []), "-F", "-"];
    await this.execGit(repoRoot, args, {
      mode: "write",
      stdin: params.message,
      signal,
    });

    const head = await this.execGit(
      repoRoot,
      ["show", "--no-patch", "--format=%H%x1f%h%x1f%s", "HEAD"],
      { mode: "read", signal },
    );
    const [sha = "", shortSha = "", subject = ""] = head.stdout
      .toString("utf8")
      .trimEnd()
      .split(FIELD_SEPARATOR);
    return { sha, shortSha, subject };
  }

  async push(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
      readonly setUpstream?: boolean | undefined;
    },
    signal?: AbortSignal,
  ): Promise<WebGitSyncResult> {
    const repoRoot = await this.requireRepoRoot(params.sessionId, params.repoPath, signal);
    const args = ["push"];

    if (params.setUpstream) {
      const sym = await this.execGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
        mode: "read",
        signal,
        allowNonZero: true,
      });
      const branch = sym.exitCode === 0 ? sym.stdout.toString("utf8").trim() : "";
      if (!branch) {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.commandFailed,
          "Cannot set upstream while HEAD is detached.",
        );
      }
      await this.validateBranchName(repoRoot, branch, signal);
      const remoteCfg = await this.execGit(
        repoRoot,
        ["config", "--get", `branch.${branch}.remote`],
        { mode: "read", signal, allowNonZero: true },
      );
      let remote = remoteCfg.exitCode === 0 ? remoteCfg.stdout.toString("utf8").trim() : "";
      if (!remote) {
        const remotes = await this.execGit(repoRoot, ["remote"], { mode: "read", signal });
        remote = remotes.stdout.toString("utf8").trim().split(/\r?\n/u)[0] || "origin";
      }
      if (remote.startsWith("-")) {
        throw new RpcError(WEB_GIT_ERROR_CODES.invalidRequest, "Invalid Git remote name.");
      }
      args.push("-u", remote, `refs/heads/${branch}`);
    }

    const result = await this.execGit(repoRoot, args, {
      mode: "write",
      timeoutMs: this.networkTimeoutMs,
      signal,
    });
    const combined = [result.stdout.toString("utf8"), result.stderr]
      .map((part) => sanitizeGitOutput(part, 4_000))
      .filter(Boolean)
      .join("\n");
    return { output: combined };
  }

  async pull(
    sessionId: string,
    signal?: AbortSignal,
    repoPath?: string,
  ): Promise<WebGitSyncResult> {
    const repoRoot = await this.requireRepoRoot(sessionId, repoPath, signal);
    const result = await this.execGit(repoRoot, ["pull"], {
      mode: "write",
      timeoutMs: this.networkTimeoutMs,
      signal,
    });
    const combined = [result.stdout.toString("utf8"), result.stderr]
      .map((part) => sanitizeGitOutput(part, 4_000))
      .filter(Boolean)
      .join("\n");
    return { output: combined };
  }

  async checkout(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
      readonly branch: string;
      readonly create?: boolean | undefined;
    },
    signal?: AbortSignal,
  ): Promise<WebGitCheckoutResult> {
    const repoRoot = await this.requireRepoRoot(params.sessionId, params.repoPath, signal);
    const branch = await this.validateBranchName(repoRoot, params.branch, signal);

    if (params.create) {
      await this.execGit(repoRoot, ["checkout", "-b", branch], { mode: "write", signal });
      return { branch };
    }

    const [hasLocal, hasRemote] = await Promise.all([
      this.execGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
        mode: "read",
        signal,
        allowNonZero: true,
      }),
      this.execGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/remotes/${branch}`], {
        mode: "read",
        signal,
        allowNonZero: true,
      }),
    ]);

    if (hasLocal.exitCode !== 0 && hasRemote.exitCode === 0) {
      await this.execGit(repoRoot, ["checkout", "--track", branch], { mode: "write", signal });
    } else {
      await this.execGit(repoRoot, ["checkout", branch], { mode: "write", signal });
    }

    const current = await this.execGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      mode: "read",
      signal,
      allowNonZero: true,
    });
    const resolvedBranch =
      current.exitCode === 0 ? current.stdout.toString("utf8").trim() || branch : branch;
    return { branch: resolvedBranch };
  }

  async applyPatch(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
      readonly patch: string;
      readonly mode: GitApplyPatchMode;
    },
    signal?: AbortSignal,
  ): Promise<WebGitOkResult> {
    const repoRoot = await this.requireRepoRoot(params.sessionId, params.repoPath, signal);

    if (params.patch.trim().length === 0 || params.patch.includes("\0")) {
      throw new RpcError(WEB_GIT_ERROR_CODES.invalidRequest, "Patch cannot be empty.");
    }
    if (Buffer.byteLength(params.patch, "utf8") > MAX_APPLY_PATCH_BYTES) {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.invalidRequest,
        "Patch exceeds the maximum 1 MiB size limit.",
      );
    }

    const headerPaths = extractPatchHeaderPaths(params.patch);
    await Promise.all(headerPaths.map((p) => this.validateRepoPath(repoRoot, p)));

    const applyArgs =
      params.mode === "stage"
        ? ["apply", "--cached", "--unidiff-zero", "--recount"]
        : params.mode === "unstage"
          ? ["apply", "--cached", "--reverse", "--unidiff-zero", "--recount"]
          : ["apply", "--reverse", "--unidiff-zero", "--recount"];

    const normalizedPatch = params.patch.endsWith("\n") ? params.patch : `${params.patch}\n`;
    await this.execGit(repoRoot, applyArgs, {
      mode: "write",
      stdin: normalizedPatch,
      signal,
    });
    return { ok: true };
  }

  async stashList(
    sessionId: string,
    signal?: AbortSignal,
    repoPath?: string,
  ): Promise<WebGitStashListResult> {
    const repoRoot = await this.requireRepoRoot(sessionId, repoPath, signal);
    const result = await this.execGit(
      repoRoot,
      ["stash", "list", "--format=%x1e%gd%x1f%H%x1f%h%x1f%gs%x1f%aI"],
      { mode: "read", signal },
    );
    return { entries: parseStashListOutput(result.stdout.toString("utf8")) };
  }

  async stashPush(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
      readonly message?: string | undefined;
      readonly paths?: readonly string[] | undefined;
      readonly includeUntracked?: boolean | undefined;
      readonly keepIndex?: boolean | undefined;
    },
    signal?: AbortSignal,
  ): Promise<WebGitOkResult> {
    const repoRoot = await this.requireRepoRoot(params.sessionId, params.repoPath, signal);
    const args = ["stash", "push"];
    if (params.includeUntracked) args.push("--include-untracked");
    if (params.keepIndex) args.push("--keep-index");
    if (params.message !== undefined) {
      if (params.message.includes("\0")) {
        throw new RpcError(WEB_GIT_ERROR_CODES.invalidRequest, "Invalid stash message.");
      }
      if (params.message.trim().length > 0) {
        args.push(`--message=${params.message}`);
      }
    }
    if (params.paths && params.paths.length > 0) {
      const validated = await Promise.all(
        params.paths.map((p) => this.validateRepoPath(repoRoot, p)),
      );
      args.push("--", ...validated.map((v) => v.repoPath));
    }
    await this.execGit(repoRoot, args, { mode: "write", signal });
    return { ok: true };
  }

  private validateStashRef(ref: string): string {
    if (!STASH_REF_PATTERN.test(ref)) {
      throw new RpcError(WEB_GIT_ERROR_CODES.invalidRequest, "Invalid stash reference.");
    }
    return ref;
  }

  async stashApply(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
      readonly ref: string;
    },
    signal?: AbortSignal,
  ): Promise<WebGitOkResult> {
    const repoRoot = await this.requireRepoRoot(params.sessionId, params.repoPath, signal);
    const ref = this.validateStashRef(params.ref);
    await this.execGit(repoRoot, ["stash", "apply", ref], { mode: "write", signal });
    return { ok: true };
  }

  async stashPop(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
      readonly ref: string;
    },
    signal?: AbortSignal,
  ): Promise<WebGitOkResult> {
    const repoRoot = await this.requireRepoRoot(params.sessionId, params.repoPath, signal);
    const ref = this.validateStashRef(params.ref);
    await this.execGit(repoRoot, ["stash", "pop", ref], { mode: "write", signal });
    return { ok: true };
  }

  async stashDrop(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
      readonly ref: string;
    },
    signal?: AbortSignal,
  ): Promise<WebGitOkResult> {
    const repoRoot = await this.requireRepoRoot(params.sessionId, params.repoPath, signal);
    const ref = this.validateStashRef(params.ref);
    await this.execGit(repoRoot, ["stash", "drop", ref], { mode: "write", signal });
    return { ok: true };
  }

  async abortOperation(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<WebGitOkResult> {
    const repoRoot = await this.requireRepoRoot(params.sessionId, params.repoPath, signal);
    const operation = await this.detectInProgressOperation(repoRoot, signal);
    if (!operation) {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.commandFailed,
        "No merge, rebase, cherry-pick, or revert in progress.",
      );
    }
    await this.execGit(repoRoot, [operation, "--abort"], { mode: "write", signal });
    return { ok: true };
  }
}
