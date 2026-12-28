import { setTimeout as delay } from "node:timers/promises";
import { parseHostUsage, type HostUsage, type HarnessUsageEntry } from "@codexhost/harness-adapter";
import { HarnessUsageSourceChangedError } from "@codexhost/harness-adapter/usage-statistics";
import {
  captureCodexSourceDirectories,
  codexSourceDirectoriesChangedForSession,
  createCodexUsageStatistics,
  fingerprintCodexSourceFiles,
  type CodexSourceDirectoryWatch,
} from "./usage-statistics.js";
import { object } from "./counters.js";
import { rolloutTokenSnapshot } from "./session-observation.js";

interface Dependency {
  sessionId: string;
  files: readonly string[];
  directories: readonly CodexSourceDirectoryWatch[];
  fingerprint: string;
}
export interface CodexSessionHistory {
  entries: readonly HarnessUsageEntry[];
  usage: HostUsage | null;
  complete: boolean;
  retainedTurnIds: string[];
  lastTurnTiming?: { turnId: string; timeToFirstOutputMs: number; at: number };
  dependencies: Dependency[];
}

/** Session totals include a native fork's inherited prefix; global billing attribution does not. */
export function createCodexSessionHistoryReader(environment: NodeJS.ProcessEnv) {
  const cache = new Map<string, CodexSessionHistory>();
  const dependencyMatches = async (
    dependency: Dependency,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const fast = await fingerprintCodexSourceFiles(dependency.files, signal);
    if (fast !== dependency.fingerprint) return false;
    const dirsChanged = await codexSourceDirectoriesChangedForSession(
      dependency.sessionId,
      dependency.files,
      dependency.directories,
      signal,
    );
    return !dirsChanged;
  };
  /** An active Turn can append while its rollout is read; retry a bounded number of times. */
  const read = async (
    ...args: Parameters<typeof readOnce>
  ): Promise<CodexSessionHistory | null> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await readOnce(...args);
      } catch (error) {
        if (attempt >= 2 || !HarnessUsageSourceChangedError.is(error)) throw error;
      }
      await delay(50 * (attempt + 1), undefined, { signal: args[1] });
    }
  };
  const readOnce = async (
    sessionId: string,
    signal: AbortSignal,
    limit?: number,
    ancestors: string[] = [],
    includeInherited = true,
  ): Promise<CodexSessionHistory | null> => {
    if (ancestors.includes(sessionId) || ancestors.length >= 16)
      throw new Error("Invalid Codex history ancestry");
    const key = JSON.stringify([sessionId, limit, includeInherited]);
    const cached = cache.get(key);
    if (cached) {
      const matches = await Promise.all(
        cached.dependencies.map((d) => dependencyMatches(d, signal)),
      );
      if (matches.every(Boolean)) return cached;
    }
    let complete = true;
    let snapshot: HostUsage | null = null;
    let inherited: Record<string, unknown> | undefined;
    let lastTurnTiming: CodexSessionHistory["lastTurnTiming"];
    const turns = new Set<string>();
    const reader = createCodexUsageStatistics(environment, {
      sessionId,
      ...(limit === undefined ? {} : { endOrdinalExclusive: limit }),
      onIncomplete: () => {
        complete = false;
      },
      onInheritedHistory: (metadata) => {
        if (includeInherited) inherited = metadata;
      },
      onTokenCount: (info) => {
        snapshot = rolloutTokenSnapshot(info) ?? snapshot;
      },
      onTurnId: (id) => {
        turns.add(id);
      },
      onTurnTiming: (turnId, timeToFirstOutputMs, at) => {
        if (!lastTurnTiming || at >= lastTurnTiming.at)
          lastTurnTiming = { turnId, timeToFirstOutputMs, at };
      },
    });
    const source = (await reader.listSources(signal))[0];
    if (!source) return null;
    const sourceFiles = reader.sourceFiles(source.id) ?? [];
    const sourceDirectories = await captureCodexSourceDirectories(environment, sourceFiles, signal);
    let entries = await reader.readSource(source.id, signal);
    const selfDependency: Dependency = {
      sessionId,
      files: sourceFiles,
      directories: sourceDirectories,
      fingerprint: source.fingerprint,
    };
    const dependencies: Dependency[] = [selfDependency];
    if (includeInherited && inherited) {
      const base = object(inherited.history_base);
      const parentId = base?.thread_id;
      const end = base?.end_ordinal_exclusive;
      if (
        typeof parentId !== "string" ||
        !parentId ||
        typeof end !== "number" ||
        !Number.isSafeInteger(end) ||
        end < 1 ||
        (inherited.forked_from_id && inherited.forked_from_id !== parentId)
      )
        complete = false;
      else {
        try {
          const parent = await read(parentId, signal, end, [...ancestors, sessionId], true);
          if (!parent) complete = false;
          else {
            complete &&= parent.complete;
            dependencies.push(...parent.dependencies);
            const merged = new Map<string, HarnessUsageEntry>();
            for (const entry of [...parent.entries, ...entries]) {
              const previous = merged.get(entry.id);
              if (
                previous &&
                [
                  "model",
                  "inputTokens",
                  "outputTokens",
                  "cachedInputTokens",
                  "cacheWriteInputTokens",
                ].some(
                  (field) =>
                    previous[field as keyof HarnessUsageEntry] !==
                    entry[field as keyof HarnessUsageEntry],
                )
              )
                complete = false;
              merged.set(entry.id, entry);
            }
            entries = [...merged.values()];
          }
        } catch {
          signal.throwIfAborted();
          complete = false;
        }
      }
    }
    // An inherited read may overlap a live append or new shard for the child; never cache a mixed generation.
    if (!(await dependencyMatches(selfDependency, signal)))
      throw new HarnessUsageSourceChangedError("Codex rollout changed while restoring history");
    const inputTokens = entries.reduce((sum, r) => sum + r.inputTokens, 0);
    const outputTokens = entries.reduce((sum, r) => sum + r.outputTokens, 0);
    const cachedInputTokens = entries.every((r) => r.cachedInputTokens !== undefined)
      ? entries.reduce((sum, r) => sum + (r.cachedInputTokens ?? 0), 0)
      : undefined;
    const last = entries.at(-1);
    const usage = entries.length
      ? parseHostUsage({
          ...(snapshot ?? {}),
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
          ...(complete && cachedInputTokens !== undefined
            ? { sessionCacheUsage: { inputTokens, cachedInputTokens } }
            : {}),
          ...(last?.inputTokens && last.cachedInputTokens !== undefined
            ? { cacheHitRatePercent: (last.cachedInputTokens / last.inputTokens) * 100 }
            : {}),
        })
      : snapshot;
    const result: CodexSessionHistory = {
      entries,
      usage,
      complete,
      retainedTurnIds: [...turns],
      dependencies,
      ...(lastTurnTiming ? { lastTurnTiming } : {}),
    };
    // Missing ancestry may reappear without changing the child file.
    if (complete) cache.set(key, result);
    else cache.delete(key);
    return result;
  };
  return {
    read: (sessionId: string, signal: AbortSignal) => read(sessionId, signal, undefined, [], true),
    /** Own requests of this session only, excluding inherited parent history for subagent rollup. */
    readOwn: (sessionId: string, signal: AbortSignal) =>
      read(sessionId, signal, undefined, [], false),
  };
}
