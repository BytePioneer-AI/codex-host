/**
 * Managed Git worktree classification, porcelain parsing, and cleanup helpers for `WebGit`.
 */

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import {
  WEB_GIT_ERROR_CODES,
  WORKTREE_STORAGE_CLEAN_METHOD,
  WORKTREE_STORAGE_SETTINGS_GET_METHOD,
  worktreeStorageCleanResultSchema,
  worktreeStorageSettingsSchema,
  type GitRepoDescriptor,
  type WebGitReposResult,
} from "@codexhost/shared-contracts";
import { invalidateSessionWorktreeCache } from "./ch-worktree.ts";
import { RpcError } from "./transport.ts";

export interface WebGitWorktreeStorageClient {
  request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
}

export interface HostManagedRootsCache {
  readonly expiresAt: number;
  readonly roots: readonly string[];
}

export interface ParsedWorktreeEntry {
  readonly path: string;
  readonly headSha?: string;
  readonly branch?: string;
  readonly detached: boolean;
  readonly bare: boolean;
  readonly prunable: boolean;
  readonly isMainWorktree: boolean;
}

export const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

const WORKTREE_CLEAN_TIMEOUT_MS = 120_000;
const WORKTREE_SETTINGS_TIMEOUT_MS = 5_000;
const HOST_MANAGED_ROOTS_TTL_MS = 5_000;
const WORKTREE_STORAGE_SETTINGS_FILE = "worktree-storage-v1.json";
const MAX_WORKTREE_SETTINGS_BYTES = 4_096;

const WORKTREE_DIRTY_MESSAGE =
  "Worktree has uncommitted, untracked, or detached-HEAD commit changes. Confirm force removal: uncommitted and untracked files are discarded, and detached commits are archived.";
const WORKTREE_SUBMODULE_MESSAGE =
  "Worktree contains initialized submodules. Confirm force removal: uncommitted changes and initialized submodule contents may be discarded.";

export function sanitizeGitOutput(raw: string, maxLength = 1_200): string {
  const cleaned = raw
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/gu, "")
    .replace(/\u0000/gu, "")
    .replace(/(https?:\/\/)([^/\s@:]+:[^/\s@]+@)/giu, "$1***@")
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength)}...`;
}

export function isInsideRoot(root: string, candidate: string): boolean {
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

export function parseWorktreeListPorcelain(output: string): ParsedWorktreeEntry[] {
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

export async function readHostManagedWorktreeRoots(
  worktreeStorage: WebGitWorktreeStorageClient | undefined,
  cache: HostManagedRootsCache | undefined,
): Promise<{
  readonly roots: readonly string[];
  readonly cache: HostManagedRootsCache | undefined;
}> {
  if (!worktreeStorage) return { roots: [], cache };
  const now = Date.now();
  if (cache && cache.expiresAt > now) {
    return { roots: cache.roots, cache };
  }
  try {
    const raw = await worktreeStorage.request(
      WORKTREE_STORAGE_SETTINGS_GET_METHOD,
      {},
      WORKTREE_SETTINGS_TIMEOUT_MS,
    );
    const parsed = worktreeStorageSettingsSchema.safeParse(raw);
    if (!parsed.success) return { roots: [], cache };
    const candidates = [
      parsed.data.envOverrideDir,
      parsed.data.configuredDir,
      parsed.data.effectiveDir,
      parsed.data.defaultDir,
      parsed.data.legacyDir,
    ].filter((value): value is string => typeof value === "string" && isAbsolute(value));
    const roots = [...new Set(candidates)];
    return {
      roots,
      cache: { expiresAt: Date.now() + HOST_MANAGED_ROOTS_TTL_MS, roots },
    };
  } catch {
    return { roots: [], cache };
  }
}

export interface RemoveManagedWorktreeDeps {
  readonly worktreeStorage: WebGitWorktreeStorageClient | undefined;
  readonly resolveWorkspace: () => Promise<
    | { readonly kind: "workspace"; readonly workspaceRoot: string }
    | { readonly kind: "remote" }
    | { readonly kind: "no-workspace" }
  >;
  readonly discoverReposRaw: () => Promise<{ readonly repos: readonly GitRepoDescriptor[] }>;
  readonly onRemoved: (workspaceRoot: string) => Promise<WebGitReposResult>;
}

export async function removeManagedWorktree(
  deps: RemoveManagedWorktreeDeps,
  params: {
    readonly repoPath: string;
    readonly force?: boolean | undefined;
  },
): Promise<WebGitReposResult> {
  const ws = await deps.resolveWorkspace();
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

  const discovered = await deps.discoverReposRaw();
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

  if (!deps.worktreeStorage) {
    throw new RpcError(
      WEB_GIT_ERROR_CODES.commandFailed,
      "Managed worktree cleanup requires an active CodexHost runtime.",
    );
  }

  let rawCleanResult: unknown;
  try {
    rawCleanResult = await deps.worktreeStorage.request(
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
      throw new RpcError(WEB_GIT_ERROR_CODES.worktreeDirty, WORKTREE_DIRTY_MESSAGE);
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
  const targetItem = cleanResult.items.find((item) => normalizePathKey(item.path) === targetKey);
  if (!targetItem) {
    throw new RpcError(
      WEB_GIT_ERROR_CODES.commandFailed,
      "Host did not report a cleanup result for the requested Git worktree.",
    );
  }
  if (targetItem.status === "skipped") {
    if (targetItem.reason === "active") {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.invalidRequest,
        "Worktree is currently active in another session and cannot be removed.",
      );
    }
    if (targetItem.reason === "dirty" && !params.force) {
      throw new RpcError(WEB_GIT_ERROR_CODES.worktreeDirty, WORKTREE_DIRTY_MESSAGE);
    }
    throw new RpcError(
      WEB_GIT_ERROR_CODES.commandFailed,
      targetItem.reason
        ? `Worktree cleanup skipped: ${sanitizeGitOutput(targetItem.reason, 400)}`
        : "Worktree cleanup was skipped.",
    );
  }
  if (targetItem.status === "failed" || cleanResult.removedCount === 0) {
    const reason = sanitizeGitOutput(targetItem.reason ?? "", 800);
    if (
      !params.force &&
      /contains modified or untracked files|--force|use -f|submodules/iu.test(reason)
    ) {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.worktreeDirty,
        /submodules/iu.test(reason) ? WORKTREE_SUBMODULE_MESSAGE : WORKTREE_DIRTY_MESSAGE,
      );
    }
    throw new RpcError(
      WEB_GIT_ERROR_CODES.commandFailed,
      reason || "Failed to remove Git worktree.",
    );
  }

  invalidateSessionWorktreeCache(targetCanonical);
  return deps.onRemoved(ws.workspaceRoot);
}
