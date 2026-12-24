import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

import type {
  HarnessUsageEntry,
  HarnessUsageSource,
  HarnessUsageStatisticsCapability,
  HarnessUsageSubagentEdge,
} from "@codexhost/harness-adapter";
import {
  HarnessUsageSourceChangedError,
  jsonlRecords,
  nativeTimeMs,
  parseHarnessUsageEntry,
  usageSessionTitle,
  withUsageSession,
} from "@codexhost/harness-adapter/usage-statistics";
import { CodexCounters, object, usage } from "./counters.js";
import { copyRelation, rolloutLines } from "./rollout-io.js";
import {
  createCodexSubagentEdgeReader,
  extractCodexSpawnEdgeFromSessionMeta,
} from "./subagent-edges.js";

const ROLLOUT =
  /^rollout-.*?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:[_-][0-9a-f-]+)?\.jsonl(?:\.zst)?$/iu;
interface SourceFile {
  file: string;
  fingerprint: string;
}
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const ROW_KINDS = new Set([
  "session_meta",
  "turn_context",
  "token_usage_record",
  "compacted",
  "event_msg",
  "response_item",
]);
const HEAD_TYPE = /"type"\s*:\s*"([^"]+)"/u;
const TAIL_TYPE = /"type"\s*:\s*"([^"]+)"\s*\}\s*$/u;
const USER_ROLE = /"role"\s*:\s*"user"/u;
const EVENT_OF_INTEREST =
  /"type"\s*:\s*"(?:token_count|task_started|task_complete|thread_settings_applied|user_message)"/u;

/**
 * Cheap top-level row type guess, confirmed by JSON.parse later. Most rows lead with `type`,
 * but Codex also writes `session_meta` with sorted keys (`ordinal`, `payload`, `timestamp`,
 * `type`); its head then holds nested types such as `base_instructions.provenance.type`.
 */
function rowKindFromEdges(headSlice: string, tailSlice: string): string | undefined {
  const head = HEAD_TYPE.exec(headSlice);
  // A leading row type stays authoritative even if the writer stopped inside the payload.
  const payload = headSlice.indexOf('"payload"');
  if (head && (payload < 0 || head.index < payload)) return head[1];
  // A sorted row may stop just after a nested message. An unknown suffix alone
  // cannot establish that the outer record is complete, even if the head has no type.
  const tail = TAIL_TYPE.exec(tailSlice)?.[1];
  if (payload >= 0 && tail && !ROW_KINDS.has(tail)) return undefined;
  return tail ?? head?.[1];
}

function rowKind(line: string): string | undefined {
  return rowKindFromEdges(line.slice(0, 1024), line.slice(-1024));
}

/** Whether a marker sits in the head, or at the tail once the row kind is already known. */
function markerInEdges(pattern: RegExp, headSlice: string, tailSlice: string): boolean {
  return pattern.test(headSlice) || pattern.test(tailSlice);
}

function markerIn(pattern: RegExp, line: string): boolean {
  return markerInEdges(pattern, line.slice(0, 1024), line.slice(-1024));
}

function shouldDecodeUnboundedLine(headSlice: string, tailSlice: string): boolean {
  const kind = rowKindFromEdges(headSlice, tailSlice);
  // Keep ambiguous lines for JSON validation, including truncated replacement history.
  if (!kind) return true;
  if (!ROW_KINDS.has(kind)) return false;
  if (kind === "response_item") return markerInEdges(USER_ROLE, headSlice, tailSlice);
  if (kind === "event_msg") return markerInEdges(EVENT_OF_INTEREST, headSlice, tailSlice);
  return true;
}
async function stamp(file: string): Promise<string> {
  const s = await lstat(file, { bigint: true });
  if (!s.isFile()) throw new Error("Codex rollout is not a regular file");
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}
async function dirStamp(directory: string): Promise<string> {
  try {
    const s = await lstat(directory, { bigint: true });
    if (!s.isDirectory()) return "NOTDIR";
    return `${s.dev}:${s.ino}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "ENOENT";
    throw error;
  }
}
function fingerprint(files: readonly SourceFile[], extra = ""): string {
  // Rebuild cached Codex totals that could have skipped padded compaction records.
  return createHash("sha256")
    .update("codex-rollout-v2:")
    .update(JSON.stringify(files))
    .update(extra)
    .digest("hex");
}

const DATE_BUCKET_DIR = /^\d{2,4}$/u;

export interface CodexSourceDirectoryWatch {
  readonly dir: string;
  stamp: string;
  readonly knownDateSubdirs: Set<string>;
}

function codexHome(environment: NodeJS.ProcessEnv): string {
  return path.resolve(
    environment.CODEX_HOME ||
      path.join(environment.HOME || environment.USERPROFILE || os.homedir(), ".codex"),
  );
}

/**
 * Snapshot shallow directory state for the known rollout paths plus `sessions/` and
 * `archived_sessions/` so cache-hit checks can detect newly added rollout or archive shards
 * for the same Thread without recursively scanning unrelated sibling directories.
 */
export async function captureCodexSourceDirectories(
  environment: NodeJS.ProcessEnv,
  files: readonly string[],
  signal: AbortSignal,
): Promise<CodexSourceDirectoryWatch[]> {
  const home = codexHome(environment);
  const roots = [path.join(home, "sessions"), path.join(home, "archived_sessions")];
  const dirs = new Set<string>(roots);
  for (const file of files) {
    let current = path.dirname(path.resolve(file));
    for (let depth = 0; depth <= 4; depth++) {
      dirs.add(current);
      if (roots.includes(current)) break;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  const watches: CodexSourceDirectoryWatch[] = [];
  for (const dir of [...dirs].sort((a, b) => a.localeCompare(b))) {
    signal.throwIfAborted();
    const currentStamp = await dirStamp(dir);
    const knownDateSubdirs = new Set<string>();
    if (currentStamp !== "ENOENT" && currentStamp !== "NOTDIR") {
      const entries = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EACCES" || code === "EPERM") return [];
        throw error;
      });
      for (const entry of entries) {
        if (entry.isDirectory() && DATE_BUCKET_DIR.test(entry.name)) {
          knownDateSubdirs.add(entry.name);
        }
      }
    }
    watches.push({ dir, stamp: currentStamp, knownDateSubdirs });
  }
  return watches;
}

/**
 * Check watched directories for new rollout shards belonging to `sessionId` (or new
 * date-bucket subdirectories that could hold shards). Only changed directories are read,
 * and only shallowly—never descending into unrelated sibling directories.
 */
export async function codexSourceDirectoriesChangedForSession(
  sessionId: string,
  knownFiles: readonly string[],
  watches: readonly CodexSourceDirectoryWatch[],
  signal: AbortSignal,
): Promise<boolean> {
  const known = new Set(knownFiles.map((file) => path.resolve(file)));
  for (const watch of watches) {
    signal.throwIfAborted();
    let currentStamp: string;
    try {
      currentStamp = await dirStamp(watch.dir);
    } catch (error) {
      if (signal.aborted) throw error;
      return true;
    }
    if (currentStamp === watch.stamp) continue;
    if (currentStamp === "ENOENT" || currentStamp === "NOTDIR") {
      // Directory vanished or became non-directory; fall back to full discovery if any file lived under it.
      if (watch.stamp !== "ENOENT") return true;
      continue;
    }
    let entries;
    try {
      entries = await readdir(watch.dir, { withFileTypes: true });
    } catch (error) {
      if (signal.aborted) throw error;
      return true;
    }
    for (const entry of entries) {
      if (entry.isFile()) {
        const thread = ROLLOUT.exec(entry.name)?.[1];
        if (thread === sessionId && !known.has(path.resolve(watch.dir, entry.name))) {
          return true;
        }
      } else if (
        entry.isDirectory() &&
        DATE_BUCKET_DIR.test(entry.name) &&
        !watch.knownDateSubdirs.has(entry.name)
      ) {
        return true;
      }
    }
    watch.stamp = currentStamp;
  }
  return false;
}

/**
 * Recompute a source fingerprint directly from known rollout file paths via `lstat`,
 * avoiding recursive `~/.codex/sessions` directory walks on cache-hit validation.
 * Returns `undefined` when any file vanished or ceased to be a regular file so callers
 * fall back to full directory discovery.
 */
export async function fingerprintCodexSourceFiles(
  files: readonly string[],
  signal: AbortSignal,
): Promise<string | undefined> {
  if (files.length === 0) return undefined;
  try {
    const stamped = await Promise.all(
      files.map(async (file) => {
        signal.throwIfAborted();
        return { file, fingerprint: await stamp(file) };
      }),
    );
    signal.throwIfAborted();
    return fingerprint(stamped, "");
  } catch (error) {
    if (signal.aborted) throw error;
    return undefined;
  }
}

export interface CodexUsageStatisticsReader extends HarnessUsageStatisticsCapability {
  sourceFiles(id: string): readonly string[] | undefined;
}

/** Words the user typed, skipping Codex's own environment / AGENTS.md / instruction dumps. */
function typedPrompt(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.startsWith("<") || text.startsWith("# AGENTS.md") || text.startsWith("<!--")) {
    return undefined;
  }
  return usageSessionTitle(text);
}

function userItemPrompt(payload: Record<string, unknown> | null): string | undefined {
  if (!payload || payload.type !== "message" || payload.role !== "user") return undefined;
  if (!Array.isArray(payload.content)) return typedPrompt(payload.content);
  for (const part of payload.content) {
    if (typeof part !== "object" || part === null) continue;
    const block = part as Record<string, unknown>;
    if (block.type === "input_text" || block.type === "text") {
      const prompt = typedPrompt(block.text);
      if (prompt) return prompt;
    }
  }
  return undefined;
}

async function readThreadNames(home: string, signal: AbortSignal): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  try {
    for await (const line of jsonlRecords(
      path.join(home, "session_index.jsonl"),
      '"thread_name"',
      signal,
    )) {
      const id = text(line.id);
      const name = usageSessionTitle(line.thread_name);
      if (id && name) names.set(id, name);
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return names;
}

export interface SessionReadOptions {
  sessionId?: string;
  onTokenCount?: (info: unknown) => void;
  onIncomplete?: () => void;
  /** Native fork prefixes use exclusive per-Thread ordinals. */
  endOrdinalExclusive?: number;
  onInheritedHistory?: (metadata: Record<string, unknown>) => void;
  onSubagentEdge?: (edge: HarnessUsageSubagentEdge) => void;
  onTurnId?: (id: string) => void;
  onTurnTiming?: (turnId: string, latencyMs: number, at: number) => void;
}

/** Shared by the plugin and fixture tests; a thread can continue across several rollout files. */
export async function readCodexRollouts(
  files: readonly string[],
  thread: string,
  signal: AbortSignal,
  options: SessionReadOptions = {},
): Promise<HarnessUsageEntry[]> {
  const counters = new CodexCounters();
  let model = "",
    cwd = "",
    // Codex writes a turn_context before every turn's model calls. Usage seen before the first one
    // is history a spawned subagent replays from its parent at creation, stamped with that time.
    ownFrom: number | null = null,
    firstMeta = false,
    forkAt = 0,
    seen = 0,
    firstPrompt: string | undefined;
  let lastOrdinal = -1;
  let yieldedAt = performance.now();
  const filterEdges =
    options.endOrdinalExclusive === undefined ? shouldDecodeUnboundedLine : undefined;
  reading: for (const file of files) {
    for await (const line of rolloutLines(file, signal, filterEdges)) {
      signal.throwIfAborted();
      if ((++seen & 511) === 0 && performance.now() - yieldedAt >= 12) {
        await yieldToEventLoop(undefined, { signal });
        yieldedAt = performance.now();
      }
      if (options.endOrdinalExclusive !== undefined) {
        if (lastOrdinal >= options.endOrdinalExclusive - 1) break reading;
        const ordinal = object(JSON.parse(line))?.ordinal;
        if (typeof ordinal !== "number" || !Number.isSafeInteger(ordinal) || ordinal < 0)
          throw new Error("Codex inherited history has no trustworthy ordinal boundary");
        lastOrdinal = Math.max(lastOrdinal, ordinal);
        if (ordinal >= options.endOrdinalExclusive) break reading;
      }
      const preview = line.trimEnd();
      if (!preview) continue;
      const kind = rowKind(preview);
      if (kind && !ROW_KINDS.has(kind)) continue;
      // Avoid decoding large tool outputs or conversation bodies which cannot contain usage.
      // The row kind is already known, so a marker pushed past 1 KiB can still match the tail.
      if (kind === "response_item" && !markerIn(USER_ROLE, preview)) continue;
      if (kind === "event_msg" && !markerIn(EVENT_OF_INTEREST, preview)) continue;
      let row: Record<string, unknown> | null;
      try {
        row = object(JSON.parse(line));
      } catch {
        options.onIncomplete?.();
        continue;
      } // a writer may leave a partial tail
      if (!kind) {
        const actual = text(row?.type);
        if (!actual) options.onIncomplete?.();
        if (!ROW_KINDS.has(actual)) continue;
      }
      const p = object(row?.payload);
      const at = nativeTimeMs(row?.timestamp);
      if (!row || !p || at === null) {
        options.onIncomplete?.();
        continue;
      }
      switch (row.type) {
        case "session_meta": {
          if (!firstMeta) {
            if (text(p.id) !== thread)
              throw new Error("Codex rollout identity does not match its source");
            const spawnEdge = extractCodexSpawnEdgeFromSessionMeta(thread, p);
            if (spawnEdge) options.onSubagentEdge?.(spawnEdge);
            if (
              p.forked_from_id ||
              p.parent_thread_id ||
              p.subagent_history_start_ordinal ||
              object(p.history_base)
            ) {
              forkAt = nativeTimeMs(p.timestamp) ?? at;
              // Global attribution excludes inherited requests. Until a complete session-view
              // replay exists, do not advertise these own-only records as the whole session.
              if (options.onInheritedHistory) options.onInheritedHistory(p);
              else options.onIncomplete?.();
            }
            cwd = text(p.cwd);
            firstMeta = true;
          }
          counters.context(text(p.session_id) || text(p.id), "", "");
          counters.snapshot(at, text(p.id), p);
          break;
        }
        case "turn_context":
          if (text(p.turn_id)) options.onTurnId?.(text(p.turn_id));
          ownFrom ??= counters.entries.length;
          model = text(p.model) || model;
          counters.context("", text(p.turn_id), model);
          break;
        case "token_usage_record":
          if (!usage(p.usage) || !text(p.response_id)) options.onIncomplete?.();
          counters.record(at, model, p);
          break;
        case "compacted": {
          const record = object(p.latest_token_usage_record);
          if (
            record &&
            p.compaction_response_id &&
            record.response_id === p.compaction_response_id
          ) {
            if (!usage(record.usage)) options.onIncomplete?.();
            counters.record(at, model, record, true);
          }
          break;
        }
        case "response_item":
          // Nested content can contain `"role":"user"` without this row being a user message.
          // Clearing the pending pair on those rows drops the following token count.
          if (p.type === "message" && p.role === "user") {
            counters.boundary();
            firstPrompt ??= userItemPrompt(p);
          }
          break;
        case "event_msg":
          if (p.type === "task_started") {
            if (text(p.turn_id)) options.onTurnId?.(text(p.turn_id));
            counters.context("", text(p.turn_id), "");
            counters.boundary();
          }
          if (p.type === "task_complete" && text(p.turn_id)) {
            options.onTurnId?.(text(p.turn_id));
            const latency = p.time_to_first_token_ms;
            if (typeof latency === "number" && Number.isSafeInteger(latency) && latency >= 0)
              options.onTurnTiming?.(text(p.turn_id), latency, at);
          }
          if (p.type === "user_message") {
            counters.boundary();
            firstPrompt ??= typedPrompt(p.message);
          }
          if (p.type === "thread_settings_applied") {
            model = text(object(p.thread_settings)?.model) || model;
            counters.context("", "", model);
          }
          if (p.type === "token_count") {
            const info = object(p.info);
            options.onTokenCount?.(info);
            if (info && !usage(info.total_token_usage)) options.onIncomplete?.();
            if (info)
              counters.count(
                at,
                model,
                usage(info.total_token_usage),
                usage(info.last_token_usage),
              );
          }
          break;
      }
    }
  }
  if (options.endOrdinalExclusive !== undefined && lastOrdinal < options.endOrdinalExclusive - 1)
    options.onIncomplete?.();
  if (!firstMeta) throw new Error("Codex rollout has no valid session metadata");
  return counters.entries.flatMap((v, index) => {
    // Replayed history still feeds the counters above, so later deltas stay right; it is not
    // a request of this thread. A rollout without any turn_context (older formats) keeps all.
    if (ownFrom !== null && index < ownFrom) return [];
    // Explicit ownership survives copied histories. Legacy copies keep times before fork creation.
    if ((v.thread && v.thread !== thread) || (!v.thread && forkAt && v.at < forkAt)) return [];
    const [input, output, cached, written, reasoning] = v.usage.values;
    const id = v.response
      ? `${v.session}:${v.response}`
      : `legacy:${createHash("sha256")
          .update(
            JSON.stringify([v.session, v.turn, v.epoch, v.at, v.total?.values, v.usage.values]),
          )
          .digest("hex")}`;
    const entry = parseHarnessUsageEntry({
      id,
      occurredAtMs: v.at,
      ...(v.model ? { model: v.model } : {}),
      inputTokens: input,
      outputTokens: output,
      ...(v.usage.known & 4 ? { cachedInputTokens: cached } : {}),
      ...(v.usage.known & 8 ? { cacheWriteInputTokens: written } : {}),
      ...(v.usage.known & 16 ? { reasoningOutputTokens: reasoning } : {}),
    });
    return entry ? [withUsageSession(entry, { sessionId: thread, cwd, title: firstPrompt })] : [];
  });
}

export function createCodexUsageStatistics(
  environment: NodeJS.ProcessEnv,
  options: SessionReadOptions = {},
): CodexUsageStatisticsReader {
  const home = path.resolve(
    environment.CODEX_HOME ||
      path.join(environment.HOME || environment.USERPROFILE || os.homedir(), ".codex"),
  );
  const subagentEdges = createCodexSubagentEdgeReader(environment);
  const groups = new Map<
    string,
    { thread: string; files: SourceFile[]; named: string | undefined }
  >();
  let names = new Map<string, string>();
  let namesStamp = "";
  let namesLoading: {
    stamp: string;
    signal: AbortSignal;
    promise: Promise<Map<string, string>>;
  } | null = null;
  async function threadNames(signal: AbortSignal): Promise<Map<string, string>> {
    const current = await stamp(path.join(home, "session_index.jsonl")).catch(() => "-");
    if (namesStamp === current) return names;
    if (namesLoading?.stamp === current && namesLoading.signal === signal) {
      return namesLoading.promise;
    }
    const promise = readThreadNames(home, signal).then((loaded) => {
      if (namesLoading?.promise === promise) {
        names = loaded;
        namesStamp = current;
      }
      return loaded;
    });
    const entry = { stamp: current, signal, promise };
    namesLoading = entry;
    try {
      return await promise;
    } finally {
      if (namesLoading === entry) namesLoading = null;
    }
  }
  return {
    async readSubagentEdges(signal): Promise<readonly HarnessUsageSubagentEdge[]> {
      return subagentEdges.read(signal, { scanRolloutsWhenNoDb: true });
    },
    async listSources(signal): Promise<HarnessUsageSource[]> {
      const found = new Map<string, SourceFile[]>();
      async function visit(directory: string, depth: number): Promise<void> {
        signal.throwIfAborted();
        const entries = await readdir(directory, { withFileTypes: true }).catch(
          (error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
            throw error;
          },
        );
        entries.sort((a, b) => a.name.localeCompare(b.name));
        const subdirectories: string[] = [];
        const candidates: Array<{ thread: string; file: string }> = [];
        for (const entry of entries) {
          const file = path.join(directory, entry.name);
          if (entry.isDirectory() && depth < 4) subdirectories.push(file);
          if (!entry.isFile()) continue;
          const thread = ROLLOUT.exec(entry.name)?.[1];
          if (!thread || (options.sessionId && thread !== options.sessionId)) continue;
          candidates.push({ thread, file });
        }
        const stamped = await Promise.all(
          candidates.map(async ({ thread, file }) => ({
            thread,
            file,
            fingerprint: await stamp(file),
          })),
        );
        signal.throwIfAborted();
        for (const { thread, file, fingerprint: fileStamp } of stamped) {
          const list = found.get(thread) ?? [];
          list.push({ file, fingerprint: fileStamp });
          found.set(thread, list);
        }
        for (const subdirectory of subdirectories) await visit(subdirectory, depth + 1);
      }
      await visit(path.join(home, "sessions"), 0);
      await visit(path.join(home, "archived_sessions"), 0);
      if (!options.sessionId) {
        subagentEdges.pruneObservedSessions(new Set(found.keys()));
      }
      const indexNames = options.sessionId ? undefined : await threadNames(signal);
      const result: HarnessUsageSource[] = [];
      groups.clear();
      for (const [thread, files] of found) {
        files.sort(
          (a, b) =>
            path.basename(a.file).localeCompare(path.basename(b.file)) ||
            a.file.localeCompare(b.file),
        );
        const named = indexNames?.get(thread);
        const id = path.join(home, `usage-thread-${thread}`);
        groups.set(id, { thread, files, named });
        result.push({ id, fingerprint: fingerprint(files, named ?? "") });
      }
      return result;
    },
    sourceFiles(id: string): readonly string[] | undefined {
      return groups.get(id)?.files.map((entry) => entry.file);
    },
    async readSource(id, signal): Promise<HarnessUsageEntry[]> {
      signal.throwIfAborted();
      const group = groups.get(id);
      if (!group) throw new Error("Unknown Codex usage source; list sources before reading");
      const kept: SourceFile[] = [];
      for (const candidate of group.files) {
        const name = path.basename(candidate.file).replace(/\.zst$/u, "");
        let duplicate = false;
        for (let i = 0; i < kept.length; i++) {
          const previous = kept[i];
          if (!previous) continue;
          if (path.basename(previous.file).replace(/\.zst$/u, "") !== name) continue;
          const relation = await copyRelation(previous.file, candidate.file, signal);
          if (relation === "equal" || relation === "b-prefix") {
            duplicate = true;
            break;
          }
          if (relation === "a-prefix") {
            kept.splice(i--, 1);
          }
        }
        if (!duplicate) kept.push(candidate);
      }
      const entries = await readCodexRollouts(
        kept.map(({ file }) => file),
        group.thread,
        signal,
        {
          ...options,
          onSubagentEdge: (edge) => {
            subagentEdges.recordRolloutEdge(edge);
            options.onSubagentEdge?.(edge);
          },
        },
      );
      // Do not cache a parse or prefix proof spanning an append/replacement.
      const currentStamps = await Promise.all(group.files.map(({ file }) => stamp(file)));
      for (let i = 0; i < group.files.length; i++) {
        if (currentStamps[i] !== group.files[i]?.fingerprint) {
          throw new HarnessUsageSourceChangedError(
            "Codex rollout changed while reading; refresh to retry",
          );
        }
      }
      const named = options.sessionId ? undefined : (await threadNames(signal)).get(group.thread);
      if (!options.sessionId && named !== group.named) {
        throw new HarnessUsageSourceChangedError(
          "Codex session index changed while reading; refresh to retry",
        );
      }
      return named
        ? entries.map((entry) =>
            withUsageSession(entry, {
              sessionId: entry.sessionId,
              cwd: entry.cwd,
              title: named,
            }),
          )
        : entries;
    },
  };
}
