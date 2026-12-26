import { createHash } from "node:crypto";
import { constants, realpathSync, type Stats } from "node:fs";
import { access, lstat, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import type {
  HarnessUsageEntry,
  HarnessUsageSource,
  HarnessUsageStatisticsCapability,
} from "@codexhost/harness-adapter";
import {
  HarnessUsageSourceChangedError,
  jsonlRecords,
  nativeTimeMs,
  usageSessionTitle,
  withUsageSession,
} from "@codexhost/harness-adapter/usage-statistics";

import { hasImplicitZeroCacheWrite, normalizeAntigravityUsageModel } from "./acp-usage.js";
import { nativeBrainRoot, nativeConversationSummariesDbPath } from "./fork.js";
import {
  DEFAULT_ANTIGRAVITY_APP_DATA_DIR,
  DESKTOP_ANTIGRAVITY_APP_DATA_DIR,
  type AntigravityAppDataDir,
} from "./native-app-data.js";
import { readNativeDbFingerprint } from "./native-db-fingerprint.js";

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** The home agy resolves `~/.gemini` against: `USERPROFILE` on Windows, `HOME` elsewhere. */
export function antigravityHome(environment: NodeJS.ProcessEnv): string {
  return (
    (process.platform === "win32" ? environment.USERPROFILE : environment.HOME) || os.homedir()
  );
}

/**
 * The transcript holding every step of one Conversation. `transcript_full.jsonl` and the files
 * under `chunks/` repeat the same steps, so only this one is read.
 */
function transcriptPath(brainRoot: string, conversationId: string): string {
  return path.join(brainRoot, conversationId, ".system_generated", "logs", "transcript.jsonl");
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function isPermissionDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EACCES" || code === "EPERM";
}

/** A missing path is null; any other failure must not hide usage, so it propagates. */
async function lstatIfPresent(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** A transcript's identity, size and modification time, or null when it has nothing to read. */
async function transcriptFingerprint(file: string): Promise<string | null> {
  const logs = path.dirname(file);
  // A link below the Conversation could point the read outside agy's store.
  for (const directory of [path.dirname(logs), logs]) {
    if (!(await lstatIfPresent(directory))?.isDirectory()) return null;
  }
  const info = await lstatIfPresent(file);
  if (!info?.isFile() || info.size <= 0) return null;
  await access(file, constants.R_OK);
  return `${info.ino}:${info.size}:${info.mtimeMs}`;
}

const LIST_CONCURRENCY = 32;
const WINDOWS_DRIVE_URI_PATH = /^\/[A-Za-z](?::|%3[Aa])(?:\/|$)/u;
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/u;
const POSIX_TEMP_DIR_PREFIXES = [
  "/tmp/",
  "/private/tmp/",
  "/var/tmp/",
  "/private/var/tmp/",
  "/var/folders/",
  "/private/var/folders/",
];
const WINDOWS_TEMP_DIR_PATTERNS = [
  /^[a-z]:\/users\/[^/]+\/appdata\/local\/temp\//u,
  /^[a-z]:\/windows\/temp\//u,
];

function normalizeForFilter(target: string): string {
  const slashed = target.replaceAll("\\", "/");
  return slashed.endsWith("/") ? slashed : `${slashed}/`;
}

function isFilesystemRoot(target: string): boolean {
  return target === "/" || /^[A-Za-z]:\\$/u.test(target);
}

function runtimeTempPrefixes(environment: NodeJS.ProcessEnv): string[] {
  const prefixes = new Set<string>();
  const add = (directory: string | undefined): void => {
    if (!directory) return;
    const trimmed = directory.trim();
    if (!trimmed) return;
    const normalized = normalizeForFilter(trimmed).toLowerCase();
    if (normalized === "/" || /^[a-z]:\/$/u.test(normalized)) return;
    prefixes.add(normalized);
  };
  const candidates = [os.tmpdir(), environment.TMPDIR, environment.TEMP, environment.TMP];
  for (const candidate of candidates) {
    if (!candidate) continue;
    add(candidate);
    try {
      add(realpathSync(candidate));
    } catch {
      // Ignore when tmpdir cannot be resolved on disk.
    }
  }
  return [...prefixes];
}

function decodeWorkspaceUri(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.includes("\0")) return null;
  let candidate = raw.trim();
  if (!candidate) return null;
  if (/^file:/iu.test(candidate)) {
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      return null;
    }
    if (url.protocol !== "file:") return null;
    if (url.hostname && url.hostname.toLowerCase() !== "localhost") return null;
    try {
      const windows = WINDOWS_DRIVE_URI_PATH.test(url.pathname);
      candidate = fileURLToPath(url, { windows });
    } catch {
      return null;
    }
  }
  if (candidate.includes("\0")) return null;
  if (WINDOWS_DRIVE_PATH.test(candidate)) {
    return path.win32.resolve(candidate);
  }
  if (candidate.startsWith("/")) {
    return path.posix.resolve(candidate);
  }
  return null;
}

function isIgnoredWorkspacePath(cwd: string, tempPrefixes: readonly string[]): boolean {
  const lower = normalizeForFilter(cwd).toLowerCase();
  if (lower.includes("/antigravity-history/hooks/")) return true;
  if (POSIX_TEMP_DIR_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
  if (WINDOWS_TEMP_DIR_PATTERNS.some((pattern) => pattern.test(lower))) return true;
  return tempPrefixes.some((prefix) => lower.startsWith(prefix));
}

function selectWorkspaceCwd(raw: unknown, tempPrefixes: readonly string[]): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  let uris: unknown;
  try {
    uris = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(uris)) return undefined;
  let rootFallback: string | undefined;
  for (const uri of uris) {
    const cwd = decodeWorkspaceUri(uri);
    if (!cwd || isIgnoredWorkspacePath(cwd, tempPrefixes)) continue;
    if (!isFilesystemRoot(cwd)) return cwd;
    rootFallback ??= cwd;
  }
  return rootFallback;
}

interface ConversationSummaryMetadata {
  cwd?: string;
  title?: string;
}

interface SummaryMetadataResult {
  summaries: Map<string, ConversationSummaryMetadata>;
  cacheable: boolean;
}

/**
 * Best-effort read-only batch read of persisted conversation metadata (`workspace_uris`, `title`)
 * from `conversation_summaries.db`. Missing, locked, schema-mismatched, or unreadable databases
 * degrade to an empty map without failing usage statistics.
 */
async function readSummaryMetadata(
  dbPath: string,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<SummaryMetadataResult> {
  signal.throwIfAborted();
  let info: Stats | null;
  try {
    info = await lstatIfPresent(dbPath);
  } catch {
    return { summaries: new Map(), cacheable: false };
  }
  if (!info?.isFile()) return { summaries: new Map(), cacheable: true };
  let db: DatabaseSync | undefined;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    signal.throwIfAborted();
    db = new DatabaseSync(dbPath, { readOnly: true });
    const columns = new Set<string>();
    for (const column of db.prepare("PRAGMA table_info(conversation_summaries)").iterate()) {
      if (typeof column.name === "string") columns.add(column.name.toLowerCase());
    }
    const hasWorkspaceUris = columns.has("workspace_uris");
    const hasTitle = columns.has("title");
    if (!columns.has("conversation_id") || (!hasWorkspaceUris && !hasTitle)) {
      return { summaries: new Map(), cacheable: false };
    }
    const selectedColumns = ["conversation_id AS conversation_id"];
    if (hasWorkspaceUris) selectedColumns.push("workspace_uris AS workspace_uris");
    if (hasTitle) selectedColumns.push("title AS title");
    const tempPrefixes = hasWorkspaceUris ? runtimeTempPrefixes(environment) : [];
    const summaries = new Map<string, ConversationSummaryMetadata>();
    for (const row of db
      .prepare(`SELECT ${selectedColumns.join(", ")} FROM conversation_summaries`)
      .iterate()) {
      if (typeof row.conversation_id !== "string" || row.conversation_id.length === 0) continue;
      const cwd = hasWorkspaceUris
        ? selectWorkspaceCwd(row.workspace_uris, tempPrefixes)
        : undefined;
      const title = hasTitle ? usageSessionTitle(row.title) : undefined;
      if (cwd !== undefined || title !== undefined) {
        summaries.set(row.conversation_id, {
          ...(cwd !== undefined ? { cwd } : {}),
          ...(title !== undefined ? { title } : {}),
        });
      }
    }
    return { summaries, cacheable: true };
  } catch {
    signal.throwIfAborted();
    return { summaries: new Map(), cacheable: false };
  } finally {
    db?.close();
  }
}

function combineFingerprint(
  fileFingerprint: string,
  cwd: string | undefined,
  title: string | undefined,
): string {
  let fingerprint = fileFingerprint;
  if (cwd !== undefined) {
    fingerprint += `:cwd:${createHash("sha256").update(cwd).digest("hex")}`;
  }
  if (title !== undefined) {
    fingerprint += `:title:${createHash("sha256").update(title).digest("hex")}`;
  }
  return fingerprint;
}

function conversationIdFromTranscript(file: string): string {
  return path.basename(path.resolve(file, "..", "..", ".."));
}

interface ListedTranscript {
  id: string;
  conversationId: string;
  fileFingerprint: string;
}

async function listTranscripts(
  brainRoot: string,
  signal: AbortSignal,
): Promise<{ transcripts: ListedTranscript[]; complete: boolean }> {
  signal.throwIfAborted();
  const entries = await readdir(brainRoot, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (!entries) return { transcripts: [], complete: true };
  const directories = entries.filter((entry) => entry.isDirectory());
  const sources: ListedTranscript[] = [];
  let complete = true;
  for (let offset = 0; offset < directories.length; offset += LIST_CONCURRENCY) {
    signal.throwIfAborted();
    const batch = directories.slice(offset, offset + LIST_CONCURRENCY);
    const inspected = await Promise.all(
      batch.map(async (entry) => {
        const file = transcriptPath(brainRoot, entry.name);
        try {
          const fileFingerprint = await transcriptFingerprint(file);
          return fileFingerprint ? { id: file, conversationId: entry.name, fileFingerprint } : null;
        } catch (error) {
          // Permission failures make the source listing unreliable. Preserve the
          // error so the Host can surface it instead of presenting an empty list.
          if (isPermissionDenied(error)) throw error;
          // Keep healthy Conversations visible, while preventing the Host from
          // deleting a cached source that could not be inspected this round.
          complete = false;
          return null;
        }
      }),
    );
    for (const source of inspected) {
      if (source) sources.push(source);
    }
  }
  signal.throwIfAborted();
  return { transcripts: sources, complete };
}

export interface ReadAntigravityUsageOptions {
  cwd?: string;
  title?: string;
}

/**
 * Every model request in one Conversation's `transcript.jsonl`: agy writes one `PLANNER_RESPONSE`
 * step per request with its `input_tokens`, `cache_read_tokens`, `output_tokens` and UTC
 * `created_at`. `input_tokens` excludes cache reads, so input is recombined to include them.
 * CLI 1.5.9 also records the model; older transcripts leave it unknown. Cache writes and thinking
 * tokens stay unknown; the working directory and session title come from `conversation_summaries.db`
 * when available. The entry ID leaves out the Conversation, so a copy of a request in a derived
 * Conversation deduplicates with the original.
 */
export async function readAntigravityUsage(
  file: string,
  signal: AbortSignal,
  options?: ReadAntigravityUsageOptions,
): Promise<HarnessUsageEntry[]> {
  const sessionId = conversationIdFromTranscript(file);
  const cwd = options?.cwd;
  const title = options?.title;
  // A step written again replaces its earlier record rather than counting twice.
  const requests = new Map<number, HarnessUsageEntry>();
  for await (const record of jsonlRecords(file, '"input_tokens"', signal)) {
    if (record.type !== "PLANNER_RESPONSE") continue;
    const step = count(record.step_index);
    const input = count(record.input_tokens);
    const output = count(record.output_tokens);
    const cached = count(record.cache_read_tokens);
    const at = nativeTimeMs(record.created_at);
    if (step === null || input === null || output === null || at === null) continue;
    const identity = normalizeAntigravityUsageModel(record.model);
    requests.set(
      step,
      withUsageSession(
        {
          id: `${String(record.created_at)}:${step}:${input}:${cached ?? "-"}:${output}`,
          occurredAtMs: at,
          ...identity,
          inputTokens: input + (cached ?? 0),
          ...(cached !== null
            ? {
                cachedInputTokens: cached,
                ...(hasImplicitZeroCacheWrite(identity) ? { cacheWriteInputTokens: 0 } : {}),
              }
            : {}),
          outputTokens: output,
        },
        { sessionId, cwd, title },
      ),
    );
  }
  return [...requests.values()];
}

interface ListedSourceState {
  fileFingerprint: string;
  cwd: string | undefined;
  title: string | undefined;
  summaryDbPath: string;
}

/** Read-only access to agy's own transcripts; never starts agy or calls its Language Server. */
export function createAntigravityUsageStatistics(
  environment: NodeJS.ProcessEnv,
): HarnessUsageStatisticsCapability {
  const home = antigravityHome(environment);
  const stores = [DEFAULT_ANTIGRAVITY_APP_DATA_DIR, DESKTOP_ANTIGRAVITY_APP_DATA_DIR].map(
    (appDataDir: AntigravityAppDataDir) => ({
      appDataDir,
      brainRoot: nativeBrainRoot(home, appDataDir),
      summaryDbPath: nativeConversationSummariesDbPath(home, appDataDir),
    }),
  );
  /** Fingerprints and resolved conversation metadata of the latest listing. */
  let listed = new Map<string, ListedSourceState>();
  let lastListingComplete = true;
  const summaryCaches = new Map<
    string,
    {
      dbFingerprint: string;
      summaries: Map<string, ConversationSummaryMetadata>;
    }
  >();
  const summaryLoadings = new Map<
    string,
    {
      dbFingerprint: string;
      signal: AbortSignal;
      promise: Promise<Map<string, ConversationSummaryMetadata>>;
    }
  >();

  async function loadSummaries(
    summaryDbPath: string,
    signal: AbortSignal,
  ): Promise<Map<string, ConversationSummaryMetadata>> {
    signal.throwIfAborted();
    const dbFingerprint = await readNativeDbFingerprint(summaryDbPath);
    signal.throwIfAborted();
    if (
      dbFingerprint !== null &&
      summaryCaches.get(summaryDbPath)?.dbFingerprint === dbFingerprint
    ) {
      return summaryCaches.get(summaryDbPath)?.summaries ?? new Map();
    }
    const loading = summaryLoadings.get(summaryDbPath);
    if (
      dbFingerprint !== null &&
      loading?.dbFingerprint === dbFingerprint &&
      loading.signal === signal
    ) {
      return loading.promise;
    }
    const promise = readSummaryMetadata(summaryDbPath, environment, signal).then((result) => {
      if (result.cacheable && dbFingerprint !== null) {
        summaryCaches.set(summaryDbPath, { dbFingerprint, summaries: result.summaries });
      } else {
        summaryCaches.delete(summaryDbPath);
      }
      return result.summaries;
    });
    if (dbFingerprint === null) return promise;
    const entry = { dbFingerprint, signal, promise };
    summaryLoadings.set(summaryDbPath, entry);
    try {
      return await promise;
    } finally {
      if (summaryLoadings.get(summaryDbPath) === entry) summaryLoadings.delete(summaryDbPath);
    }
  }

  return Object.freeze({
    listSourcesComplete(): boolean {
      return lastListingComplete;
    },
    async listSources(signal: AbortSignal): Promise<HarnessUsageSource[]> {
      const listedStores = await Promise.allSettled(
        stores.map(async (store) => ({
          store,
          listing: await listTranscripts(store.brainRoot, signal),
        })),
      );
      signal.throwIfAborted();
      const nextListed = new Map<string, ListedSourceState>();
      const sources: HarnessUsageSource[] = [];
      const seenSourceIds = new Set<string>();
      let firstStoreError: unknown;
      const failedStores: Array<{ store: (typeof stores)[number] }> = [];
      for (const [index, result] of listedStores.entries()) {
        if (result.status === "rejected") {
          firstStoreError ??= result.reason;
          const failedStore = stores[index];
          if (failedStore) failedStores.push({ store: failedStore });
          continue;
        }
        const { store, listing } = result.value;
        const { transcripts } = listing;
        if (!listing.complete) {
          failedStores.push({ store });
        }
        const summaries =
          transcripts.length > 0
            ? await loadSummaries(store.summaryDbPath, signal)
            : new Map<string, ConversationSummaryMetadata>();
        for (const { id, conversationId, fileFingerprint } of transcripts) {
          if (seenSourceIds.has(id)) continue;
          seenSourceIds.add(id);
          const summary = summaries.get(conversationId);
          const cwd = summary?.cwd;
          const title = summary?.title;
          nextListed.set(id, { fileFingerprint, cwd, title, summaryDbPath: store.summaryDbPath });
          sources.push({ id, fingerprint: combineFingerprint(fileFingerprint, cwd, title) });
        }
      }
      // Preserve a previously listed source after a transient store failure. Current
      // successful stores have already won duplicate UUIDs at this point.
      for (const { store } of failedStores) {
        for (const [id, state] of listed) {
          if (!id.startsWith(`${store.brainRoot}${path.sep}`)) continue;
          if (seenSourceIds.has(id)) continue;
          seenSourceIds.add(id);
          nextListed.set(id, state);
          sources.push({
            id,
            fingerprint: combineFingerprint(state.fileFingerprint, state.cwd, state.title),
          });
        }
      }
      if (sources.length === 0 && firstStoreError) {
        throw firstStoreError;
      }
      listed = nextListed;
      lastListingComplete = failedStores.length === 0;
      return sources;
    },
    async readSource(id: string, signal: AbortSignal) {
      const expected = listed.get(id);
      const sessionId = conversationIdFromTranscript(id);
      let cwd: string | undefined;
      let title: string | undefined;
      if (expected !== undefined) {
        cwd = expected.cwd;
        title = expected.title;
      } else {
        const store = stores.find(({ brainRoot }) => id.startsWith(`${brainRoot}${path.sep}`));
        const summary = store
          ? (await loadSummaries(store.summaryDbPath, signal)).get(sessionId)
          : undefined;
        cwd = summary?.cwd;
        title = summary?.title;
      }
      let entries: HarnessUsageEntry[];
      try {
        const options: ReadAntigravityUsageOptions | undefined =
          cwd !== undefined || title !== undefined
            ? {
                ...(cwd !== undefined ? { cwd } : {}),
                ...(title !== undefined ? { title } : {}),
              }
            : undefined;
        entries = await readAntigravityUsage(id, signal, options);
      } catch (error) {
        // A listed transcript removed before it was opened is a changed source, not a failure.
        if (expected !== undefined && isMissing(error)) {
          throw new HarnessUsageSourceChangedError(
            "Antigravity transcript disappeared before reading; refresh to retry",
          );
        }
        throw error;
      }
      // agy appends steps while a Turn runs. A read the listing no longer describes is not
      // returned, so the Host lists again and retries instead of caching it under that listing.
      if (expected !== undefined) {
        if ((await transcriptFingerprint(id)) !== expected.fileFingerprint) {
          throw new HarnessUsageSourceChangedError(
            "Antigravity transcript changed while reading; refresh to retry",
          );
        }
        const currentSummary = (await loadSummaries(expected.summaryDbPath, signal)).get(sessionId);
        if (currentSummary?.cwd !== expected.cwd || currentSummary?.title !== expected.title) {
          throw new HarnessUsageSourceChangedError(
            "Antigravity conversation metadata changed while reading; refresh to retry",
          );
        }
      }
      return entries;
    },
  });
}
