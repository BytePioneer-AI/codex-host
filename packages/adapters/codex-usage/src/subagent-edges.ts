import { lstat, open, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type * as NodeSqlite from "node:sqlite";
import type { DatabaseSync } from "node:sqlite";

import type { HarnessUsageSubagentEdge } from "@codexhost/harness-adapter";
import { usageSessionTitle } from "@codexhost/harness-adapter/usage-statistics";
import {
  agentPathLeaf,
  resolveSubagentIdentityTitle,
  resolveThreadDisplayName,
} from "@codexhost/shared-contracts";
import { object } from "./counters.js";
import { rolloutLines } from "./rollout-io.js";

const STATE_DB_PATTERN = /^state_(\d+)\.sqlite$/u;
const ROLLOUT_PATTERN =
  /^rollout-.*?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:[_-][0-9a-f-]+)?\.jsonl(?:\.zst)?$/iu;
const SQLITE_HEADER = "SQLite format 3\0";
const SQLITE_BUSY_TIMEOUT_MS = 2_000;
const MAX_ROLLOUT_HEADER_LINES = 4;
const MAX_DESCENDANT_DEPTH = 16;
const MAX_DESCENDANTS = 200;

const requireNodeBuiltin = createRequire(import.meta.url);
let databaseSyncConstructor: typeof DatabaseSync | undefined;

function loadDatabaseSync(): typeof DatabaseSync {
  if (databaseSyncConstructor) return databaseSyncConstructor;
  const sqlite = requireNodeBuiltin("node:sqlite") as typeof NodeSqlite;
  databaseSyncConstructor = sqlite.DatabaseSync;
  return databaseSyncConstructor;
}

function codexHome(environment: NodeJS.ProcessEnv): string {
  return path.resolve(
    environment.CODEX_HOME ||
      path.join(environment.HOME || environment.USERPROFILE || os.homedir(), ".codex"),
  );
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeTimestampMs(updatedAtMs: unknown, updatedAtSec: unknown): number | undefined {
  if (typeof updatedAtMs === "number" && Number.isSafeInteger(updatedAtMs) && updatedAtMs > 0) {
    return updatedAtMs;
  }
  if (typeof updatedAtSec === "number" && Number.isFinite(updatedAtSec) && updatedAtSec > 0) {
    return Math.floor(updatedAtSec * 1_000);
  }
  return undefined;
}

/**
 * Extracts a confirmed Codex native `thread_spawn` source object from either
 * SQLite/rollout lowercase `source.subagent.thread_spawn` or RPC camelCase
 * `source.subAgent.thread_spawn`. Ordinary forks and non-spawn internal subagents
 * (review, compact, guardian) return null.
 */
function extractThreadSpawnSource(source: unknown): Record<string, unknown> | null {
  let parsed = source;
  if (typeof parsed === "string") {
    const trimmed = parsed.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const sourceObj = object(parsed);
  if (!sourceObj) return null;
  const subagent = object(sourceObj.subagent) ?? object(sourceObj.subAgent);
  if (!subagent) return null;
  return object(subagent.thread_spawn);
}

/**
 * Extracts a confirmed subagent spawn edge from a rollout `session_meta.payload` object.
 * Never treats `forked_from_id`, `history_base`, or non-spawn internal sources as subagents.
 */
export function extractCodexSpawnEdgeFromSessionMeta(
  threadId: string,
  payload: Record<string, unknown>,
): HarnessUsageSubagentEdge | null {
  const spawn = extractThreadSpawnSource(payload.source);
  if (!spawn) return null;
  const parentSessionId = nonEmptyString(spawn.parent_thread_id);
  if (!parentSessionId || parentSessionId === threadId) return null;
  const nickname = nonEmptyString(spawn.agent_nickname);
  const rawRole = nonEmptyString(spawn.agent_role);
  const role = rawRole && rawRole.toLowerCase() !== "default" ? rawRole : undefined;
  const pathLabel = agentPathLeaf(spawn.agent_path);
  const childTitle = usageSessionTitle(resolveSubagentIdentityTitle(nickname, pathLabel, role));
  return {
    parentSessionId,
    childSessionId: threadId,
    ...(childTitle ? { childTitle } : {}),
  };
}

interface StateDbFile {
  readonly filePath: string;
  readonly fingerprint: string;
}

async function fileStamp(filePath: string): Promise<string | null> {
  try {
    const info = await lstat(filePath, { bigint: true });
    if (!info.isFile()) return null;
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return null;
  }
}

async function hasSqliteHeader(filePath: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const buffer = Buffer.alloc(SQLITE_HEADER.length);
    const { bytesRead } = await handle.read(buffer, 0, SQLITE_HEADER.length, 0);
    return bytesRead === SQLITE_HEADER.length && buffer.toString("latin1") === SQLITE_HEADER;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function locateLatestStateDb(home: string, signal: AbortSignal): Promise<StateDbFile | null> {
  signal.throwIfAborted();
  const entries = await readdir(home, { withFileTypes: true }).catch(() => []);
  const candidates: Array<{ version: number; filePath: string }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = STATE_DB_PATTERN.exec(entry.name);
    if (!match) continue;
    candidates.push({
      version: Number(match[1]),
      filePath: path.join(home, entry.name),
    });
  }
  candidates.sort((left, right) => right.version - left.version);
  for (const candidate of candidates) {
    signal.throwIfAborted();
    const mainStamp = await fileStamp(candidate.filePath);
    if (!mainStamp) continue;
    if (!(await hasSqliteHeader(candidate.filePath))) continue;
    const walStamp = (await fileStamp(`${candidate.filePath}-wal`)) ?? "-";
    return {
      filePath: candidate.filePath,
      fingerprint: `${candidate.filePath}|${mainStamp}|${walStamp}`,
    };
  }
  return null;
}

interface ThreadMetaRow {
  title?: string;
  cwd?: string;
  updatedAtMs?: number;
  spawnParentId?: string;
}

function readThreadMetaFromDb(db: DatabaseSync): Map<string, ThreadMetaRow> {
  const meta = new Map<string, ThreadMetaRow>();
  const hasThreads = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'threads'")
    .get();
  if (!hasThreads) return meta;
  const cols = new Set(
    (db.prepare("PRAGMA table_info(threads)").all() as Array<{ name?: unknown }>)
      .map((row) => (typeof row.name === "string" ? row.name : ""))
      .filter(Boolean),
  );
  if (!cols.has("id")) return meta;
  const wanted = [
    "id",
    "title",
    "name",
    "agent_nickname",
    "agent_role",
    "agent_path",
    "cwd",
    "source",
    "updated_at",
    "updated_at_ms",
  ].filter((col) => cols.has(col));
  const rows = db.prepare(`SELECT ${wanted.join(", ")} FROM threads`).all() as Array<
    Record<string, unknown>
  >;
  for (const row of rows) {
    const id = nonEmptyString(row.id);
    if (!id) continue;
    const spawn = extractThreadSpawnSource(row.source);
    const spawnParentId = nonEmptyString(spawn?.parent_thread_id);
    const nickname = nonEmptyString(row.agent_nickname) ?? nonEmptyString(spawn?.agent_nickname);
    const rawRole = nonEmptyString(row.agent_role) ?? nonEmptyString(spawn?.agent_role);
    const role = rawRole && rawRole.toLowerCase() !== "default" ? rawRole : undefined;
    const pathLabel = agentPathLeaf(row.agent_path) ?? agentPathLeaf(spawn?.agent_path);
    const resolvedName =
      resolveThreadDisplayName(
        { name: nonEmptyString(row.name) },
        {
          ...(nickname ? { nickname } : {}),
          ...(role ? { role } : {}),
          ...(pathLabel ? { pathLabel } : {}),
        },
      ) || nonEmptyString(row.title);
    const title = usageSessionTitle(resolvedName);
    const cwd = nonEmptyString(row.cwd);
    const updatedAtMs = normalizeTimestampMs(row.updated_at_ms, row.updated_at);
    meta.set(id, {
      ...(title ? { title } : {}),
      ...(cwd ? { cwd } : {}),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
      ...(spawnParentId && spawnParentId !== id ? { spawnParentId } : {}),
    });
  }
  return meta;
}

function readEdgesFromStateDb(filePath: string): {
  ok: boolean;
  edges: HarnessUsageSubagentEdge[];
  hasSpawnTable: boolean;
} {
  let db: DatabaseSync | null = null;
  try {
    const DatabaseSyncCtor = loadDatabaseSync();
    db = new DatabaseSyncCtor(filePath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
    const threadMeta = readThreadMetaFromDb(db);
    const hasSpawnTable = Boolean(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_spawn_edges'")
        .get(),
    );
    const byChild = new Map<string, HarnessUsageSubagentEdge>();
    const addEdge = (parentId: string, childId: string): void => {
      if (!parentId || !childId || parentId === childId || byChild.has(childId)) return;
      const parentInfo = threadMeta.get(parentId);
      const childInfo = threadMeta.get(childId);
      byChild.set(childId, {
        parentSessionId: parentId,
        childSessionId: childId,
        ...(childInfo?.title ? { childTitle: childInfo.title } : {}),
        ...(parentInfo?.title ? { parentTitle: parentInfo.title } : {}),
        ...(parentInfo?.cwd ? { parentCwd: parentInfo.cwd } : {}),
        ...(childInfo?.updatedAtMs !== undefined
          ? { childUpdatedAtMs: childInfo.updatedAtMs }
          : {}),
      });
    };
    if (hasSpawnTable) {
      const edgeRows = db
        .prepare("SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges")
        .all() as Array<{ parent_thread_id?: unknown; child_thread_id?: unknown }>;
      for (const row of edgeRows) {
        const parentId = nonEmptyString(row.parent_thread_id);
        const childId = nonEmptyString(row.child_thread_id);
        if (parentId && childId) addEdge(parentId, childId);
      }
    }
    // Supplement from confirmed `threads.source.subagent.thread_spawn` when absent from the edges table.
    for (const [childId, info] of threadMeta) {
      if (info.spawnParentId) addEdge(info.spawnParentId, childId);
    }
    return { ok: true, edges: [...byChild.values()], hasSpawnTable };
  } catch {
    return { ok: false, edges: [], hasSpawnTable: false };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failures on read-only handles.
    }
  }
}

export interface DiscoveredDescendant {
  readonly sessionId: string;
  readonly parentSessionId: string;
  readonly depth: number;
  readonly title?: string;
}

/** Cycle-safe recursive DFS traversal of confirmed descendants with truncation status. */
export function collectCodexDescendantsWithStatus(
  edges: readonly HarnessUsageSubagentEdge[],
  rootSessionId: string,
  maxDepth = MAX_DESCENDANT_DEPTH,
  maxNodes = MAX_DESCENDANTS,
): { readonly descendants: DiscoveredDescendant[]; readonly truncated: boolean } {
  const childrenByParent = new Map<string, HarnessUsageSubagentEdge[]>();
  const seenChild = new Set<string>();
  for (const edge of edges) {
    if (
      !edge.parentSessionId ||
      !edge.childSessionId ||
      edge.parentSessionId === edge.childSessionId ||
      seenChild.has(edge.childSessionId)
    ) {
      continue;
    }
    seenChild.add(edge.childSessionId);
    let list = childrenByParent.get(edge.parentSessionId);
    if (!list) {
      list = [];
      childrenByParent.set(edge.parentSessionId, list);
    }
    list.push(edge);
  }
  for (const list of childrenByParent.values()) {
    list.sort((left, right) => left.childSessionId.localeCompare(right.childSessionId));
  }
  const visited = new Set<string>([rootSessionId]);
  const result: DiscoveredDescendant[] = [];
  let truncated = false;
  const visit = (parentId: string, depth: number): void => {
    const children = childrenByParent.get(parentId);
    if (!children || children.length === 0) return;
    if (depth > maxDepth) {
      if (children.some((edge) => !visited.has(edge.childSessionId))) truncated = true;
      return;
    }
    for (const edge of children) {
      if (visited.has(edge.childSessionId)) continue;
      if (result.length >= maxNodes) {
        truncated = true;
        return;
      }
      visited.add(edge.childSessionId);
      result.push({
        sessionId: edge.childSessionId,
        parentSessionId: parentId,
        depth,
        ...(edge.childTitle ? { title: edge.childTitle } : {}),
      });
      visit(edge.childSessionId, depth + 1);
    }
  };
  visit(rootSessionId, 1);
  return { descendants: result, truncated };
}

/** Cycle-safe recursive DFS traversal of confirmed descendants. */
export function collectCodexDescendants(
  edges: readonly HarnessUsageSubagentEdge[],
  rootSessionId: string,
  maxDepth = MAX_DESCENDANT_DEPTH,
  maxNodes = MAX_DESCENDANTS,
): DiscoveredDescendant[] {
  return collectCodexDescendantsWithStatus(edges, rootSessionId, maxDepth, maxNodes).descendants;
}

/** Cycle-safe upward walk of confirmed parent session IDs (closest parent first). */
export function collectCodexAncestors(
  edges: readonly HarnessUsageSubagentEdge[],
  sessionId: string,
  maxDepth = MAX_DESCENDANT_DEPTH,
): string[] {
  const parentOf = new Map<string, string>();
  for (const edge of edges) {
    if (
      !edge.parentSessionId ||
      !edge.childSessionId ||
      edge.parentSessionId === edge.childSessionId ||
      parentOf.has(edge.childSessionId)
    ) {
      continue;
    }
    parentOf.set(edge.childSessionId, edge.parentSessionId);
  }
  const visited = new Set<string>([sessionId]);
  const ancestors: string[] = [];
  let current = sessionId;
  while (ancestors.length < maxDepth) {
    const parent = parentOf.get(current);
    if (!parent || visited.has(parent)) break;
    visited.add(parent);
    ancestors.push(parent);
    current = parent;
  }
  return ancestors;
}

async function readRolloutSpawnEdge(
  filePath: string,
  threadId: string,
  signal: AbortSignal,
): Promise<{ readonly ok: boolean; readonly edge: HarnessUsageSubagentEdge | null }> {
  let lineCount = 0;
  try {
    for await (const line of rolloutLines(filePath, signal)) {
      signal.throwIfAborted();
      if (++lineCount > MAX_ROLLOUT_HEADER_LINES) break;
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = object(JSON.parse(line));
      } catch {
        continue;
      }
      if (parsed?.type !== "session_meta") continue;
      const payload = object(parsed.payload);
      if (!payload) return { ok: true, edge: null };
      return { ok: true, edge: extractCodexSpawnEdgeFromSessionMeta(threadId, payload) };
    }
  } catch (error) {
    if (signal.aborted) throw error;
    return { ok: false, edge: null };
  }
  return { ok: true, edge: null };
}

export interface CodexSubagentEdgeReader {
  read(
    signal: AbortSignal,
    options?: { readonly scanRolloutsWhenNoDb?: boolean },
  ): Promise<readonly HarnessUsageSubagentEdge[]>;
  recordRolloutEdge(edge: HarnessUsageSubagentEdge): void;
  pruneObservedSessions(presentSessionIds: ReadonlySet<string>): void;
  cachedAncestors(sessionId: string): readonly string[];
}

export function createCodexSubagentEdgeReader(
  environment: NodeJS.ProcessEnv,
): CodexSubagentEdgeReader {
  const home = codexHome(environment);
  let dbFingerprint = "";
  let dbEdges: readonly HarnessUsageSubagentEdge[] = [];
  const rolloutHeaderCache = new Map<
    string,
    { fingerprint: string; edge: HarnessUsageSubagentEdge | null }
  >();
  const observedRolloutEdges = new Map<string, HarnessUsageSubagentEdge>();
  let scannedRolloutEdges = new Map<string, HarnessUsageSubagentEdge>();
  let lastMerged: readonly HarnessUsageSubagentEdge[] = [];

  const currentExtraEdges = (): Iterable<HarnessUsageSubagentEdge> => {
    if (scannedRolloutEdges.size === 0) return observedRolloutEdges.values();
    if (observedRolloutEdges.size === 0) return scannedRolloutEdges.values();
    return [...observedRolloutEdges.values(), ...scannedRolloutEdges.values()];
  };

  const mergeEdges = (
    primary: readonly HarnessUsageSubagentEdge[],
    secondary: Iterable<HarnessUsageSubagentEdge>,
  ): HarnessUsageSubagentEdge[] => {
    const byChild = new Map<string, HarnessUsageSubagentEdge>();
    for (const edge of primary) {
      if (edge.parentSessionId !== edge.childSessionId && !byChild.has(edge.childSessionId)) {
        byChild.set(edge.childSessionId, edge);
      }
    }
    for (const edge of secondary) {
      if (edge.parentSessionId !== edge.childSessionId && !byChild.has(edge.childSessionId)) {
        byChild.set(edge.childSessionId, edge);
      }
    }
    return [...byChild.values()];
  };

  const scanRollouts = async (
    signal: AbortSignal,
  ): Promise<{
    readonly edges: HarnessUsageSubagentEdge[];
    readonly presentSessionIds: Set<string>;
    readonly complete: boolean;
  }> => {
    const found: Array<{ filePath: string; threadId: string }> = [];
    let complete = true;
    const visit = async (directory: string, depth: number): Promise<void> => {
      signal.throwIfAborted();
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") complete = false;
        return;
      }
      for (const entry of entries) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory() && depth < 4) {
          await visit(full, depth + 1);
        } else if (entry.isFile()) {
          const threadId = ROLLOUT_PATTERN.exec(entry.name)?.[1];
          if (threadId) found.push({ filePath: full, threadId });
        }
      }
    };
    await visit(path.join(home, "sessions"), 0);
    await visit(path.join(home, "archived_sessions"), 0);
    const presentFiles = new Set(found.map((item) => item.filePath));
    const presentSessionIds = new Set(found.map((item) => item.threadId));
    if (complete) {
      for (const key of rolloutHeaderCache.keys()) {
        if (!presentFiles.has(key)) rolloutHeaderCache.delete(key);
      }
    }
    const edges: HarnessUsageSubagentEdge[] = [];
    for (const item of found) {
      signal.throwIfAborted();
      const stamp = await fileStamp(item.filePath);
      if (!stamp) {
        complete = false;
        continue;
      }
      const cached = rolloutHeaderCache.get(item.filePath);
      if (cached && cached.fingerprint === stamp) {
        if (cached.edge) edges.push(cached.edge);
        continue;
      }
      const readResult = await readRolloutSpawnEdge(item.filePath, item.threadId, signal);
      if (readResult.ok) {
        rolloutHeaderCache.set(item.filePath, { fingerprint: stamp, edge: readResult.edge });
        if (readResult.edge) edges.push(readResult.edge);
      } else {
        complete = false;
        if (cached?.edge) edges.push(cached.edge);
      }
    }
    return { edges, presentSessionIds, complete };
  };

  return {
    recordRolloutEdge(edge) {
      if (
        edge.parentSessionId &&
        edge.childSessionId &&
        edge.parentSessionId !== edge.childSessionId
      ) {
        observedRolloutEdges.set(edge.childSessionId, edge);
        lastMerged = mergeEdges(dbEdges, observedRolloutEdges.values());
      }
    },
    pruneObservedSessions(presentSessionIds) {
      let changed = false;
      for (const childId of observedRolloutEdges.keys()) {
        if (!presentSessionIds.has(childId)) {
          observedRolloutEdges.delete(childId);
          changed = true;
        }
      }
      if (changed) {
        lastMerged = mergeEdges(dbEdges, currentExtraEdges());
      }
    },
    cachedAncestors(sessionId) {
      if (lastMerged.length === 0) return [];
      return collectCodexAncestors(lastMerged, sessionId);
    },
    async read(signal, options = {}) {
      signal.throwIfAborted();
      const stateDb = await locateLatestStateDb(home, signal);
      let hasDb = false;
      let dbReady = false;
      if (stateDb) {
        hasDb = true;
        if (stateDb.fingerprint !== dbFingerprint) {
          const loaded = readEdgesFromStateDb(stateDb.filePath);
          if (loaded.ok) {
            dbEdges = loaded.edges;
            dbFingerprint = stateDb.fingerprint;
            dbReady = true;
          }
        } else {
          dbReady = true;
        }
      } else {
        dbFingerprint = "";
        dbEdges = [];
      }
      if (hasDb && dbReady) {
        scannedRolloutEdges.clear();
      } else if (
        options.scanRolloutsWhenNoDb === true &&
        (!hasDb || (!dbReady && dbEdges.length === 0))
      ) {
        const scanned = await scanRollouts(signal);
        const nextScanned = new Map<string, HarnessUsageSubagentEdge>();
        for (const edge of scanned.edges) nextScanned.set(edge.childSessionId, edge);
        if (scanned.complete) {
          scannedRolloutEdges = nextScanned;
          for (const childId of observedRolloutEdges.keys()) {
            if (!scanned.presentSessionIds.has(childId)) {
              observedRolloutEdges.delete(childId);
            }
          }
        } else {
          for (const [childId, edge] of nextScanned) {
            scannedRolloutEdges.set(childId, edge);
          }
        }
      }
      lastMerged = mergeEdges(dbEdges, currentExtraEdges());
      return lastMerged;
    },
  };
}
