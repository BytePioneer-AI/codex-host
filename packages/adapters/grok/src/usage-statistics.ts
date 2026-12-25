import os from "node:os";
import path from "node:path";
import { lstat, readdir, readFile } from "node:fs/promises";

import type {
  HarnessUsageEntry,
  HarnessUsageSource,
  HarnessUsageStatisticsCapability,
} from "@codexhost/harness-adapter";
import {
  jsonlPrefixStringField,
  jsonlRecords,
  jsonlUsageSources,
  nativeTimeMs,
  usageSessionTitle,
  withUsageSession,
} from "@codexhost/harness-adapter/usage-statistics";

import {
  grokLegacySessionsRoot,
  grokUnifiedSessionsRoot,
  readUnifiedSessionMeta,
  readUnifiedSessionUsage,
} from "./native-storage.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const USD_TICKS = 10_000_000_000;

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Grok Build's folder: `$GROK_HOME`, else `~/.grok`. */
export function grokHome(environment: NodeJS.ProcessEnv): string {
  return (
    environment.GROK_HOME?.trim() ||
    path.join(environment.HOME?.trim() || environment.USERPROFILE?.trim() || os.homedir(), ".grok")
  );
}

/** When a legacy forked or restored session was made; its earlier turns are copies of its source's. */
async function grokSummary(
  directory: string,
): Promise<{ forkedAt: number | null; title?: string }> {
  try {
    const summary: unknown = JSON.parse(
      await readFile(path.join(directory, "summary.json"), "utf8"),
    );
    if (!isRecord(summary)) return { forkedAt: null };
    const title =
      usageSessionTitle(summary.generated_title) ?? usageSessionTitle(summary.session_summary);
    return {
      forkedAt:
        typeof summary.parent_session_id === "string" ? nativeTimeMs(summary.created_at) : null,
      ...(title ? { title } : {}),
    };
  } catch {
    return { forkedAt: null };
  }
}

/** The legacy session folder names the session; its parent folder is the URL-encoded working directory. */
function grokSession(file: string): { sessionId: string; cwd: string | undefined } {
  const directory = path.dirname(file);
  let cwd: string | undefined;
  try {
    cwd = decodeURIComponent(path.basename(path.dirname(directory)));
  } catch {
    cwd = undefined;
  }
  return { sessionId: path.basename(directory), cwd };
}

function usageEntriesFromModelMap(
  turnId: string,
  at: number,
  modelUsage: Record<string, unknown>,
  usageIsIncomplete: boolean,
  session: { sessionId: string; cwd: string | undefined; title?: string },
): HarnessUsageEntry[] {
  const entries: HarnessUsageEntry[] = [];
  for (const [model, value] of Object.entries(modelUsage)) {
    if (!isRecord(value)) continue;
    const input = count(value.inputTokens);
    const output = count(value.outputTokens);
    const cached = count(value.cachedReadTokens);
    const written = count(value.cacheCreationTokens ?? 0);
    const reasoning = count(value.reasoningTokens);
    // What Grok recorded the turn cost, in xAI's ticks of 1e-10 USD.
    const ticks = count(value.costUsdTicks);
    if (input === null || output === null || value.totalTokens !== input + output) continue;
    const cacheKnown = cached !== null && cached <= input && written === 0;
    entries.push(
      withUsageSession(
        {
          id: `${turnId}:${model}`,
          occurredAtMs: at,
          model,
          inputTokens: input,
          ...(cacheKnown ? { cachedInputTokens: cached, cacheWriteInputTokens: 0 } : {}),
          outputTokens: output,
          ...(reasoning !== null && reasoning <= output
            ? { reasoningOutputTokens: reasoning }
            : {}),
          // A turn Grok marks incomplete has no cost of its own; it counts as free rather
          // than as a model without a price.
          ...(ticks !== null
            ? { costUsd: ticks / USD_TICKS }
            : usageIsIncomplete
              ? { costUsd: 0 }
              : {}),
        },
        session,
      ),
    );
  }
  return entries;
}

async function readUnifiedForkedAtMs(
  directory: string,
  metaCreatedAtMs: number | undefined,
  signal: AbortSignal,
): Promise<number | null> {
  const parentId = await readFile(path.join(directory, "grok-fork"), {
    encoding: "utf8",
    signal,
  }).catch(() => null);
  if (!parentId || parentId.trim().length === 0) return null;
  const forkCreatedAt = await readFile(path.join(directory, "grok-fork-created-at"), {
    encoding: "utf8",
    signal,
  }).catch(() => null);
  return nativeTimeMs(forkCreatedAt?.trim()) ?? nativeTimeMs(metaCreatedAtMs);
}

function unifiedUsageEntries(
  turns: readonly unknown[],
  forkedAt: number | null,
  session: { sessionId: string; cwd: string | undefined; title?: string },
  signal: AbortSignal,
): HarnessUsageEntry[] {
  const entries: HarnessUsageEntry[] = [];
  for (const turn of turns) {
    signal.throwIfAborted();
    if (!isRecord(turn) || typeof turn.turnId !== "string" || turn.turnId.length === 0) continue;
    const at = nativeTimeMs(turn.endedAt);
    if (at === null || (forkedAt !== null && at <= forkedAt)) continue;
    const modelUsage = isRecord(turn.modelUsage)
      ? turn.modelUsage
      : typeof turn.primaryModelId === "string" && turn.primaryModelId.length > 0
        ? { [turn.primaryModelId]: turn }
        : null;
    if (!modelUsage) continue;
    entries.push(
      ...usageEntriesFromModelMap(
        turn.turnId,
        at,
        modelUsage,
        turn.usageIsIncomplete === true,
        session,
      ),
    );
  }
  return entries;
}

async function readUnifiedGrokUsage(
  file: string,
  signal: AbortSignal,
): Promise<HarnessUsageEntry[]> {
  const directory = path.dirname(file);
  const sessionId = path.basename(directory);
  const [usageFile, meta] = await Promise.all([
    readUnifiedSessionUsage(directory, signal),
    readUnifiedSessionMeta(directory, sessionId, signal).catch(() => null),
  ]);
  if (!usageFile || !Array.isArray(usageFile.turns)) return [];
  const forkedAt = await readUnifiedForkedAtMs(directory, meta?.createdAtMs, signal);
  const title = usageSessionTitle(meta?.title);
  const session = {
    sessionId:
      typeof usageFile.sessionId === "string" && usageFile.sessionId.length > 0
        ? usageFile.sessionId
        : sessionId,
    cwd: meta?.cwd,
    ...(title ? { title } : {}),
  };
  return unifiedUsageEntries(usageFile.turns, forkedAt, session, signal);
}

async function unifiedSourceHasUsage(sourceId: string, signal: AbortSignal): Promise<boolean> {
  const directory = path.dirname(sourceId);
  const sessionId = path.basename(directory);
  try {
    const usageFile = await readUnifiedSessionUsage(directory, signal);
    if (!usageFile || !Array.isArray(usageFile.turns)) return false;
    return (
      unifiedUsageEntries(usageFile.turns, null, { sessionId, cwd: undefined }, signal).length > 0
    );
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    // Unreadable usage.json will be surfaced when readSource reads it; do not double-count legacy.
    return true;
  }
}

async function unifiedUsageSources(
  grokHomeDirectory: string,
  signal: AbortSignal,
): Promise<HarnessUsageSource[]> {
  const root = grokUnifiedSessionsRoot(grokHomeDirectory);
  const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (!entries) return [];
  const sources: HarnessUsageSource[] = [];
  for (const entry of entries) {
    signal.throwIfAborted();
    if (!entry.isDirectory()) continue;
    const file = path.join(root, entry.name, "usage.json");
    const info = await lstat(file).catch(() => null);
    if (info?.isFile() && info.size > 0) {
      sources.push({
        id: file,
        fingerprint: `${info.ino}:${info.size}:${info.mtimeMs}`,
      });
    }
  }
  return sources;
}

/**
 * Every Turn's usage in one Grok session: either a 1.0.x `updates.jsonl` (`turn_completed`
 * `usage.modelUsage`) or a 2.0.x unified `usage.json` (`turns[].modelUsage`).
 * Input includes cache reads (as the live cache rate reads it), output includes reasoning,
 * and `totalTokens` is their sum. Cache writes were always 0; a nonzero one has unverified
 * semantics, so its cache counts are left unknown. A fork starts with copies of its source's
 * turns: those up to its creation are left out, and the Host's dedup catches the rest.
 */
const GROK_SESSION_UPDATE_PATH = ["params", "update", "sessionUpdate"] as const;

export async function readGrokUsage(
  file: string,
  signal: AbortSignal,
): Promise<HarnessUsageEntry[]> {
  if (path.basename(file) === "usage.json") {
    return readUnifiedGrokUsage(file, signal);
  }
  const summary = await grokSummary(path.dirname(file));
  const forkedAt = summary.forkedAt;
  let title = summary.title;
  const session = grokSession(file);
  const entries: HarnessUsageEntry[] = [];
  const matchGrokPrefix = (prefix: Buffer): boolean | null => {
    const updateType = jsonlPrefixStringField(prefix, GROK_SESSION_UPDATE_PATH);
    if (updateType === "turn_completed") return true;
    if (updateType === "user_message_chunk") return !title;
    return updateType === null ? null : false;
  };
  const filter = {
    matchPrefix: matchGrokPrefix,
    match: (rawLine: Buffer): boolean => matchGrokPrefix(rawLine) !== false,
  };
  for await (const line of jsonlRecords(file, filter, signal)) {
    const params = isRecord(line.params) ? line.params : {};
    const update = isRecord(params.update) ? params.update : {};
    if (!title && update.sessionUpdate === "user_message_chunk") {
      title = usageSessionTitle(isRecord(update.content) ? update.content.text : undefined);
      continue;
    }
    const usage = isRecord(update.usage) ? update.usage : {};
    if (update.sessionUpdate !== "turn_completed" || typeof update.prompt_id !== "string") continue;
    const meta = isRecord(params._meta) ? params._meta : {};
    const at =
      nativeTimeMs(meta.agentTimestampMs) ??
      (typeof line.timestamp === "number" ? nativeTimeMs(line.timestamp * 1000) : null);
    if (at === null || (forkedAt !== null && at <= forkedAt)) continue;
    if (!isRecord(usage.modelUsage)) continue;
    entries.push(
      ...usageEntriesFromModelMap(
        update.prompt_id,
        at,
        usage.modelUsage,
        usage.usageIsIncomplete === true,
        { ...session, ...(title ? { title } : {}) },
      ),
    );
  }
  return entries;
}

export function createGrokUsageStatistics(
  environment: NodeJS.ProcessEnv,
): HarnessUsageStatisticsCapability {
  return Object.freeze({
    // 1.0.x: sessions/<url-encoded cwd>/<session>/updates.jsonl
    // 2.0.x unified: agent-host/sessions/<session>/usage.json
    listSources: async (signal: AbortSignal) => {
      const home = grokHome(environment);
      const [legacy, unified] = await Promise.all([
        jsonlUsageSources(grokLegacySessionsRoot(home), 2, signal),
        unifiedUsageSources(home, signal),
      ]);
      const unifiedBySessionId = new Map<string, string>();
      for (const source of unified) {
        unifiedBySessionId.set(path.basename(path.dirname(source.id)), source.id);
      }
      const legacyUpdates = legacy.filter((source) => path.basename(source.id) === "updates.jsonl");
      const deduplicatedLegacy: HarnessUsageSource[] = [];
      for (const source of legacyUpdates) {
        const sessionId = path.basename(path.dirname(source.id));
        const unifiedSourceId = unifiedBySessionId.get(sessionId);
        if (unifiedSourceId && (await unifiedSourceHasUsage(unifiedSourceId, signal))) {
          continue;
        }
        deduplicatedLegacy.push(source);
      }
      return [...deduplicatedLegacy, ...unified];
    },
    readSource: (id: string, signal: AbortSignal) => readGrokUsage(id, signal),
  });
}
