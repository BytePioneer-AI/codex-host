/**
 * Host-workspace discovery for `@file` completion. The index contains paths
 * only: selected values remain ordinary prompt text and file contents stay
 * behind the model-facing `read` tool.
 *
 * Adapted from DSH file-reference-local (MIT); see apps/web-ui/LICENSE.
 */

import { readdir, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { FileReferenceCandidate } from "@deepseek-ai/dsh-file-reference/types";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

export type { FileReferenceCandidate } from "@deepseek-ai/dsh-file-reference/types";
export { activeAtToken, formatFileMention } from "@deepseek-ai/dsh-file-reference/grammar";

/** Default maximum file and directory candidates rendered for one query. */
export const DEFAULT_FILE_SEARCH_MAX_RESULTS = 20;
/** Default maximum entries retained in one workspace search index. */
export const DEFAULT_FILE_SEARCH_MAX_ENTRIES = 50_000;
/**
 * Directory basenames omitted from traversal unless the deployment overrides
 * them: version-control and dependency stores plus build-output names that no
 * ecosystem also uses for sources. Generated files carry the basenames of the
 * sources that produced them, so an unfiltered tree both spends the entry
 * budget twice and ranks `dist/x.js` beside `src/x.ts` for every query.
 *
 * `lib` is deliberately absent: Ruby gems and many npm packages keep their
 * sources there, and excluding it would make `@` miss those sources entirely
 * and silently. A workspace that builds into `lib` adds it through
 * `excludedDirectories`.
 */
export const DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES = [
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  ".next",
  ".nuxt",
  ".turbo",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".gradle",
] as const;

/** Resolved limits and exclusions for one workspace index. */
export interface FileSearchConfig {
  /** Maximum ranked candidates returned for one query. */
  maxResults: number;
  /** Maximum indexed files and directories. */
  maxEntries: number;
  /** Directory basenames never traversed or offered. */
  excludedDirectories: readonly string[];
}

type IndexedPath = FileReferenceCandidate;

interface RankedPath {
  candidate: FileReferenceCandidate;
  score: number;
}

interface IndexGeneration {
  controller: AbortController;
  promise: Promise<IndexedPath[]>;
}

/** A completed traversal and the invalidation counter it observed at its start. */
interface SettledIndex {
  entries: IndexedPath[];
  startedAt: number;
}

/**
 * Cancellable, reusable fuzzy index rooted at one agent working directory.
 * Directory-scoped queries list live state; bare fuzzy queries share one
 * bounded traversal. Only the first query of a workspace waits for that
 * traversal — an invalidated index keeps answering while its replacement
 * builds behind the caret.
 */
export class WorkspaceFileSearch {
  private readonly excludedDirectories: ReadonlySet<string>;
  private settled: SettledIndex | undefined;
  private generation: IndexGeneration | undefined;
  /** Monotonic invalidation counter; a settled index below it is stale. */
  private invalidations = 0;
  private disposed = false;

  constructor(
    private readonly root: string,
    private readonly config: FileSearchConfig,
  ) {
    if (!Number.isSafeInteger(config.maxResults) || config.maxResults <= 0) {
      throw new Error("file search maxResults must be a positive safe integer");
    }
    if (!Number.isSafeInteger(config.maxEntries) || config.maxEntries <= 0) {
      throw new Error("file search maxEntries must be a positive safe integer");
    }
    if (
      config.excludedDirectories.some(
        (name) => name.length === 0 || name.includes("/") || name.includes("\\"),
      )
    ) {
      throw new Error(
        "file search excludedDirectories entries must be non-empty directory basenames",
      );
    }
    this.excludedDirectories = new Set(config.excludedDirectories);
  }

  /**
   * Return ranked path candidates for the current token.
   * @param rawQuery - path text following `@` or `@"`.
   * @param signal - cancels this caller's wait without killing an index shared by a newer query.
   * @returns at most `maxResults` deterministic candidates.
   */
  async list(rawQuery: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    signal.throwIfAborted();
    if (this.disposed) return [];
    if (CONTROL_CHAR_PATTERN.test(rawQuery)) return [];
    const query = rawQuery.replaceAll("\\", "/");
    const slash = query.lastIndexOf("/");
    if (query === "" || slash >= 0) {
      const directory = slash < 0 ? "" : query.slice(0, slash + 1);
      const fragment = slash < 0 ? "" : query.slice(slash + 1);
      return this.listDirectory(directory, fragment, signal);
    }
    const indexed = await this.indexFor(signal);
    return rankCandidates(
      indexed.filter((candidate) => visibleForGlobalQuery(candidate.path, query)),
      query,
      this.config.maxResults,
    );
  }

  /**
   * Mark the index stale so a later bare query observes a fresh tree.
   *
   * The stale entries are kept and keep answering: a rebuild costs one
   * traversal of the whole workspace, and putting that in front of the caret
   * is what a caller invalidating on every tool result would otherwise pay.
   */
  invalidate(): void {
    this.invalidations += 1;
  }

  /** Abort traversal and make later queries return no candidates. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation?.controller.abort(new Error("file search index disposed"));
    this.generation = undefined;
    this.settled = undefined;
  }

  /**
   * The entries a bare fuzzy query ranks. Only the first query of a workspace
   * waits for a traversal; afterwards a stale index answers immediately and
   * its replacement builds in the background.
   * @param signal - cancels this caller's wait without killing a shared traversal.
   * @returns indexed paths, at most one invalidation behind the tree.
   */
  private async indexFor(signal: AbortSignal): Promise<readonly IndexedPath[]> {
    const settled = this.settled;
    if (settled === undefined) return waitForPromise(this.ensureIndex(), signal);
    if (settled.startedAt < this.invalidations) {
      void this.ensureIndex().catch(() => {
        // A background refresh failure is not this caller's error: the stale
        // entries still answer and `settled.startedAt` stays behind, so the
        // next bare query starts a fresh attempt.
      });
    }
    return settled.entries;
  }

  private ensureIndex(): Promise<IndexedPath[]> {
    if (this.generation !== undefined) return this.generation.promise;
    const controller = new AbortController();
    const startedAt = this.invalidations;
    const generation = {
      controller,
      promise: Promise.resolve([] as IndexedPath[]),
    } satisfies IndexGeneration;
    generation.promise = this.scanWorkspace(controller.signal).then(
      (entries) => {
        /* v8 ignore next -- disposal aborts this traversal, so it reaches the
         * rejection handler instead; the guard only covers a scan that finished
         * its last directory in the instant before the abort landed, and must
         * not hand a disposed index its entries back. */
        if (this.disposed) return entries;
        this.generation = undefined;
        this.settled = { entries, startedAt };
        return entries;
      },
      (error: unknown) => {
        /* v8 ignore next -- dispose clears `generation` synchronously; this only protects an unexpected scan failure */
        if (this.generation === generation) this.generation = undefined;
        throw error;
      },
    );
    this.generation = generation;
    return generation.promise;
  }

  private async scanWorkspace(signal: AbortSignal): Promise<IndexedPath[]> {
    const indexed: IndexedPath[] = [];
    const resolvedRoot = resolve(this.root);
    const rootReal = await realpath(resolvedRoot).catch((error: unknown) => {
      if (signal.aborted) throw error;
      return resolvedRoot;
    });
    const visitedRealpaths = new Set<string>([rootReal]);
    const realDirectories: { absolute: string; relative: string; realPath: string }[] = [
      { absolute: resolvedRoot, relative: "", realPath: rootReal },
    ];
    const symlinkDirectories: { absolute: string; relative: string; realPath: string }[] = [];
    let realCursor = 0;
    let symlinkCursor = 0;
    let isRoot = true;

    while (
      (realCursor < realDirectories.length || symlinkCursor < symlinkDirectories.length) &&
      indexed.length < this.config.maxEntries
    ) {
      signal.throwIfAborted();
      const fromSymlink = realCursor >= realDirectories.length;
      const directory = fromSymlink
        ? symlinkDirectories[symlinkCursor++]
        : realDirectories[realCursor++];
      /* v8 ignore next 3 -- cursors are bounded by their queue lengths. */
      if (directory === undefined) {
        throw new Error("file search selected a missing directory");
      }
      if (fromSymlink) {
        if (visitedRealpaths.has(directory.realPath)) continue;
        visitedRealpaths.add(directory.realPath);
      }
      // The root is not a subtree: an unreadable branch costs its own
      // candidates, but an unreadable root means the traversal learned
      // nothing. Letting that settle would publish an empty index over
      // entries that are still good and leave no invalidation to retry from.
      const entries = isRoot
        ? await readWorkspaceRoot(directory.absolute, signal)
        : await readDirectory(directory.absolute, signal);
      isRoot = false;
      for (const entry of entries) {
        signal.throwIfAborted();
        const path = directory.relative === "" ? entry.name : `${directory.relative}/${entry.name}`;
        const entryAbsolute = join(directory.absolute, entry.name);
        if (entry.isDirectory()) {
          if (this.excludedDirectories.has(entry.name)) continue;
          indexed.push({ path, kind: "directory" });
          const entryRealPath = join(directory.realPath, entry.name);
          if (!visitedRealpaths.has(entryRealPath)) {
            if (fromSymlink) {
              symlinkDirectories.push({
                absolute: entryAbsolute,
                relative: path,
                realPath: entryRealPath,
              });
            } else {
              visitedRealpaths.add(entryRealPath);
              realDirectories.push({
                absolute: entryAbsolute,
                relative: path,
                realPath: entryRealPath,
              });
            }
          }
        } else if (entry.isFile()) {
          indexed.push({ path, kind: "file" });
        } else if (entry.isSymbolicLink()) {
          const resolvedLink = await resolveSymlinkEntry(entryAbsolute, signal);
          if (resolvedLink === undefined) continue;
          if (resolvedLink.kind === "directory") {
            if (this.excludedDirectories.has(entry.name)) continue;
            indexed.push({ path, kind: "directory" });
            if (!visitedRealpaths.has(resolvedLink.realPath)) {
              symlinkDirectories.push({
                absolute: entryAbsolute,
                relative: path,
                realPath: resolvedLink.realPath,
              });
            }
          } else {
            indexed.push({ path, kind: "file" });
          }
        }
        if (indexed.length >= this.config.maxEntries) break;
      }
    }
    return indexed;
  }

  private async listDirectory(
    displayDirectory: string,
    fragment: string,
    signal: AbortSignal,
  ): Promise<FileReferenceCandidate[]> {
    const absolute = await resolveDisplayDirectory(this.root, displayDirectory, signal);
    if (absolute === undefined) return [];
    const inExcludedDirectory = displayDirectory
      .split("/")
      .some((segment) => this.excludedDirectories.has(segment));
    const entries = await readDirectory(absolute, signal);
    const candidates: FileReferenceCandidate[] = [];
    for (const entry of entries) {
      signal.throwIfAborted();
      if (entry.name.startsWith(".") && !fragment.startsWith(".")) continue;
      let kind: FileReferenceCandidate["kind"] | undefined;
      if (entry.isDirectory()) {
        kind = "directory";
      } else if (entry.isFile()) {
        kind = "file";
      } else if (entry.isSymbolicLink()) {
        const resolvedLink = await resolveSymlinkEntry(join(absolute, entry.name), signal);
        kind = resolvedLink?.kind;
      }
      if (kind === undefined) continue;
      if (
        kind === "directory" &&
        this.excludedDirectories.has(entry.name) &&
        !inExcludedDirectory &&
        entry.name.toLowerCase() !== fragment.toLowerCase()
      ) {
        continue;
      }
      candidates.push({ path: `${displayDirectory}${entry.name}`, kind });
    }
    return rankCandidates(candidates, fragment, this.config.maxResults);
  }
}

async function resolveSymlinkEntry(
  entryAbsolute: string,
  signal: AbortSignal,
): Promise<
  { readonly kind: FileReferenceCandidate["kind"]; readonly realPath: string } | undefined
> {
  signal.throwIfAborted();
  try {
    const targetReal = await realpath(entryAbsolute);
    signal.throwIfAborted();
    const targetStat = await stat(targetReal);
    signal.throwIfAborted();
    if (targetStat.isDirectory()) return { kind: "directory", realPath: targetReal };
    if (targetStat.isFile()) return { kind: "file", realPath: targetReal };
    return undefined;
  } catch (error) {
    if (signal.aborted) throw error;
    return undefined;
  }
}

async function resolveDisplayDirectory(
  root: string,
  displayDirectory: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (
    root.trim() === "" ||
    CONTROL_CHAR_PATTERN.test(displayDirectory) ||
    displayDirectory.startsWith("//")
  ) {
    return undefined;
  }
  const resolvedRoot = resolve(root);
  const absolute = resolve(resolvedRoot, displayDirectory === "" ? "." : displayDirectory);
  signal.throwIfAborted();
  try {
    const info = await stat(absolute);
    signal.throwIfAborted();
    return info.isDirectory() ? absolute : undefined;
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

async function readWorkspaceRoot(absolute: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const entries = await readdir(absolute, { withFileTypes: true });
  signal.throwIfAborted();
  return entries.sort((left, right) => compareText(left.name, right.name));
}

async function readDirectory(absolute: string, signal: AbortSignal) {
  signal.throwIfAborted();
  try {
    const entries = await readdir(absolute, { withFileTypes: true });
    signal.throwIfAborted();
    return entries.sort((left, right) => compareText(left.name, right.name));
  } catch {
    /* v8 ignore start -- Windows chmod cannot make the unreadable-directory fixture fail readdir; POSIX behavior covers this fallback. */
    signal.throwIfAborted();
    // An unreadable/missing subtree contributes no candidates; other readable
    // branches remain useful and autocomplete is advisory.
    return [];
    /* v8 ignore stop */
  }
}

function visibleForGlobalQuery(path: string, query: string): boolean {
  if (query.startsWith(".") || query.includes("/.")) return true;
  return !path.split("/").some((segment) => segment.startsWith("."));
}

function rankCandidates(
  candidates: readonly FileReferenceCandidate[],
  query: string,
  limit: number,
): FileReferenceCandidate[] {
  const ranked: RankedPath[] = [];
  for (const candidate of candidates) {
    const score = scoreCandidate(candidate, query);
    if (score !== undefined) ranked.push({ candidate, score });
  }
  ranked.sort(
    (left, right) =>
      right.score - left.score ||
      kindRank(left.candidate.kind) - kindRank(right.candidate.kind) ||
      (query === "" ? 0 : left.candidate.path.length - right.candidate.path.length) ||
      compareText(left.candidate.path, right.candidate.path),
  );
  return ranked.slice(0, limit).map((entry) => entry.candidate);
}

function scoreCandidate(candidate: FileReferenceCandidate, query: string): number | undefined {
  if (query === "") return 0;
  const path = candidate.path.toLowerCase();
  const name = path.slice(path.lastIndexOf("/") + 1);
  const needle = query.toLowerCase();
  const directoryBonus = candidate.kind === "directory" ? 25 : 0;
  if (name === needle) return 1_000 + directoryBonus;
  if (name.startsWith(needle)) return 900 + directoryBonus;
  if (name.includes(needle)) return 700 + directoryBonus;
  if (path.includes(needle)) return 500 + directoryBonus;
  const subsequence = subsequenceScore(path, needle);
  return subsequence === undefined ? undefined : 300 + subsequence + directoryBonus;
}

function subsequenceScore(target: string, query: string): number | undefined {
  let targetIndex = 0;
  let gap = 0;
  for (const character of query) {
    const found = target.indexOf(character, targetIndex);
    if (found < 0) return undefined;
    gap += found - targetIndex;
    targetIndex = found + 1;
  }
  return Math.max(0, 100 - gap);
}

function kindRank(kind: FileReferenceCandidate["kind"]): number {
  return kind === "directory" ? 0 : 1;
}

function compareText(left: string, right: string): number {
  /* v8 ignore next -- entries and candidates are unique; host enumeration
   * order determines which comparison direction sort requests. */
  return left < right ? -1 : left > right ? 1 : 0;
}

function waitForPromise<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  /* v8 ignore next -- `list()` checks this signal immediately before its synchronous call into this helper */
  if (signal.aborted) return Promise.reject(errorReason(signal.reason, "file search aborted"));
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => {
      rejectPromise(errorReason(signal.reason, "file search aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(errorReason(error, "file search index failed"));
      },
    );
  });
}

function errorReason(reason: unknown, fallback: string): Error {
  return reason instanceof Error ? reason : new Error(fallback, { cause: reason });
}

export interface WorkspaceFileSearchCacheOptions {
  readonly maxRoots?: number;
  readonly refreshIntervalMs?: number;
  readonly idleTtlMs?: number;
  readonly config?: FileSearchConfig;
}

const DEFAULT_CACHE_MAX_ROOTS = 8;
const DEFAULT_CACHE_REFRESH_INTERVAL_MS = 2_000;
const DEFAULT_CACHE_IDLE_TTL_MS = 10 * 60_000;
const DEFAULT_CACHE_SWEEP_INTERVAL_MS = 60_000;

/** Bounded LRU cache of per-root `WorkspaceFileSearch` indexes shared across local and Peer queries. */
export class WorkspaceFileSearchCache {
  private readonly searches = new Map<
    string,
    { search: WorkspaceFileSearch; refreshedAt: number; lastAccessedAt: number; inFlight: number }
  >();
  private readonly maxRoots: number;
  private readonly refreshIntervalMs: number;
  private readonly idleTtlMs: number;
  private readonly config: FileSearchConfig;
  private sweepTimer: NodeJS.Timeout | undefined;
  private disposed = false;

  constructor(options: WorkspaceFileSearchCacheOptions = {}) {
    this.maxRoots = options.maxRoots ?? DEFAULT_CACHE_MAX_ROOTS;
    this.refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_CACHE_REFRESH_INTERVAL_MS;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_CACHE_IDLE_TTL_MS;
    this.config = options.config ?? {
      maxResults: DEFAULT_FILE_SEARCH_MAX_RESULTS,
      maxEntries: DEFAULT_FILE_SEARCH_MAX_ENTRIES,
      excludedDirectories: DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES,
    };
  }

  private ensureSweepTimer(): void {
    if (this.sweepTimer || this.disposed || this.idleTtlMs <= 0) return;
    const intervalMs = Math.min(DEFAULT_CACHE_SWEEP_INTERVAL_MS, Math.max(1_000, this.idleTtlMs));
    this.sweepTimer = setInterval(() => {
      this.sweepIdle(Date.now());
    }, intervalMs);
    this.sweepTimer.unref();
  }

  private stopSweepTimer(): void {
    if (!this.sweepTimer) return;
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  private sweepIdle(now: number): void {
    if (this.idleTtlMs <= 0) return;
    for (const [root, entry] of this.searches) {
      if (entry.inFlight === 0 && now - entry.lastAccessedAt >= this.idleTtlMs) {
        entry.search.dispose();
        this.searches.delete(root);
      }
    }
    if (this.searches.size === 0) this.stopSweepTimer();
  }

  private evictOverflow(): void {
    for (const [candidateRoot, candidate] of this.searches) {
      if (this.searches.size <= this.maxRoots) break;
      if (candidate.inFlight > 0) continue;
      candidate.search.dispose();
      this.searches.delete(candidateRoot);
    }
  }

  async list(root: string, query: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    signal.throwIfAborted();
    if (this.disposed) return [];
    const now = Date.now();
    this.sweepIdle(now);
    let entry = this.searches.get(root);
    if (!entry) {
      entry = {
        search: new WorkspaceFileSearch(root, this.config),
        refreshedAt: now,
        lastAccessedAt: now,
        inFlight: 0,
      };
    } else if (now - entry.refreshedAt >= this.refreshIntervalMs) {
      // Keep serving the settled index while the background scan refreshes it.
      entry.search.invalidate();
      entry.refreshedAt = now;
      entry.lastAccessedAt = now;
    } else {
      entry.lastAccessedAt = now;
    }
    this.searches.delete(root);
    this.searches.set(root, entry);
    entry.inFlight += 1;
    this.evictOverflow();
    this.ensureSweepTimer();
    try {
      return await entry.search.list(query, signal);
    } finally {
      entry.inFlight -= 1;
      entry.lastAccessedAt = Date.now();
      if (this.searches.size > this.maxRoots) this.evictOverflow();
    }
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopSweepTimer();
    for (const { search } of this.searches.values()) search.dispose();
    this.searches.clear();
  }
}
