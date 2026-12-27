import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseHostUsageRequest, type HostUsage } from "@codexhost/harness-adapter";
import type {
  HarnessSessionSubagentHistory,
  HarnessSessionUsageCapability,
} from "@codexhost/harness-adapter/plugin";
import { createCodexSessionHistoryReader } from "./session-history.js";
import { observeSessionUsage } from "./session-observation.js";
import { CodexResponseTiming } from "./response-timing.js";
import { object } from "./counters.js";
import {
  collectCodexDescendantsWithStatus,
  createCodexSubagentEdgeReader,
} from "./subagent-edges.js";

/** Uses the same request reconciliation as global statistics, but never scans other threads' content. */
export function createCodexSessionUsage(
  environment: NodeJS.ProcessEnv,
  closed: AbortSignal,
): HarnessSessionUsageCapability {
  const timing = new CodexResponseTiming();
  const rawCompleted = "rawResponse/completed";
  let hideRawCompleted = false;
  const live = new Map<string, HostUsage>();
  const reader = createCodexSessionHistoryReader(environment);
  const subagentEdges = createCodexSubagentEdgeReader(environment);
  const home = resolve(
    environment.CODEX_HOME ||
      join(environment.HOME || environment.USERPROFILE || homedir(), ".codex"),
  );
  let canonicalHome = home;
  try {
    canonicalHome = realpathSync(home);
  } catch {
    /* A missing home has no history yet. */
  }
  return {
    measurementScope: `codex-usage:${canonicalHome}`,
    requestOptions({ method, params, initializeParams }) {
      if (closed.aborted) return null;
      if (method === "initialize") {
        const capabilities = object(params.capabilities);
        const excluded = capabilities?.optOutNotificationMethods;
        hideRawCompleted = false;
        if (capabilities?.experimentalApi !== true || !Array.isArray(excluded)) return null;
        if (!excluded.includes(rawCompleted)) return null;
        hideRawCompleted = true;
        // Desktop excludes raw completions by default. Subscribe for internal metering,
        // while preserving Desktop's exclusion at the downstream forwarding boundary.
        return {
          capabilities: {
            ...capabilities,
            optOutNotificationMethods: excluded.filter((method) => method !== rawCompleted),
          },
        };
      }
      const capabilities = object(initializeParams?.capabilities);
      const excluded = capabilities?.optOutNotificationMethods;
      // Desktop's false is a fixed default, not a user preference. This changes only
      // telemetry on new Threads; resume has no such option. Never force experimental API.
      return method === "thread/start" &&
        capabilities?.experimentalApi === true &&
        !(Array.isArray(excluded) && excluded.includes(rawCompleted)) &&
        (params.experimentalRawEvents === undefined || params.experimentalRawEvents === false)
        ? { experimentalRawEvents: true }
        : null;
    },
    shouldForwardNotification(message) {
      return closed.aborted || !hideRawCompleted || object(message)?.method !== rawCompleted;
    },
    reset() {
      timing.reset();
    },
    observe(message, observedAtMs = Date.now()) {
      if (closed.aborted) return null;
      const observation = observeSessionUsage(message);
      const measured = timing.observe(message, observedAtMs);
      if (observation?.usage) live.set(observation.sessionId, observation.usage);
      return measured ? { ...observation, ...measured } : observation;
    },
    async read(sessionId, signal) {
      signal = AbortSignal.any([signal, closed]);
      signal.throwIfAborted();
      for (let attempt = 0; ; attempt++) {
        const history = await reader.read(sessionId, signal);
        if (!history) return null;
        const requests = history.entries.map((entry) =>
          parseHostUsageRequest({
            requestId: entry.id,
            historical: true,
            ...(entry.model ? { model: entry.model } : {}),
            inputTokens: entry.inputTokens,
            outputTokens: entry.outputTokens,
            ...(entry.cachedInputTokens !== undefined
              ? { cachedInputTokens: entry.cachedInputTokens }
              : {}),
            cacheWriteInputTokens: entry.cacheWriteInputTokens ?? 0,
            ...(entry.reasoningOutputTokens !== undefined
              ? { reasoningOutputTokens: entry.reasoningOutputTokens }
              : {}),
          }),
        );
        const result = {
          usage:
            history.usage && requests.length > 0
              ? {
                  ...history.usage,
                  cacheWriteInputTokens: requests.reduce(
                    (sum, request) => sum + (request.cacheWriteInputTokens ?? 0),
                    0,
                  ),
                }
              : history.usage,
          requests,
          complete: history.complete && requests.length > 0,
          retainedTurnIds: history.retainedTurnIds,
          ...(history.lastTurnTiming ? { lastTurnTiming: history.lastTurnTiming } : {}),
        };
        const latest = live.get(sessionId);
        // Native notifications can precede disk flush. Never present a stale partial cost as total.
        const caughtUp =
          !latest ||
          ((latest.inputTokens ?? 0) <= (result.usage?.inputTokens ?? 0) &&
            (latest.outputTokens ?? 0) <= (result.usage?.outputTokens ?? 0));
        if (!caughtUp && attempt < 2) {
          // A bounded flush retry, not a background poller. Never delays native frame forwarding.
          await delay(50 * (attempt + 1), undefined, { signal });
          continue;
        }
        return { ...result, complete: result.complete && caughtUp };
      }
    },
    ancestorSessionIds(sessionId) {
      return subagentEdges.cachedAncestors(sessionId);
    },
    async readSubagents(sessionId, signal): Promise<readonly HarnessSessionSubagentHistory[]> {
      signal = AbortSignal.any([signal, closed]);
      signal.throwIfAborted();
      const edges = await subagentEdges.read(signal, { scanRolloutsWhenNoDb: true });
      const { descendants, truncated } = collectCodexDescendantsWithStatus(edges, sessionId);
      if (descendants.length === 0) return [];
      const results: HarnessSessionSubagentHistory[] = [];
      for (const descendant of descendants) {
        signal.throwIfAborted();
        let history: Awaited<ReturnType<typeof reader.readOwn>> | null = null;
        let readFailed = false;
        let caughtUp = true;
        for (let attempt = 0; ; attempt++) {
          try {
            history = await reader.readOwn(descendant.sessionId, signal);
          } catch (error) {
            if (signal.aborted) throw error;
            readFailed = true;
            break;
          }
          if (!history) break;
          const latest = live.get(descendant.sessionId);
          caughtUp =
            !latest ||
            ((latest.inputTokens ?? 0) <= (history.usage?.inputTokens ?? 0) &&
              (latest.outputTokens ?? 0) <= (history.usage?.outputTokens ?? 0));
          if (!caughtUp && attempt < 2) {
            await delay(50 * (attempt + 1), undefined, { signal });
            continue;
          }
          break;
        }
        if (!history || readFailed) {
          results.push({
            sessionId: descendant.sessionId,
            parentSessionId: descendant.parentSessionId,
            depth: descendant.depth,
            ...(descendant.title ? { title: descendant.title } : {}),
            requests: [],
            complete: false,
          });
          continue;
        }
        const requests = history.entries.map((entry) =>
          parseHostUsageRequest({
            requestId: entry.id,
            historical: true,
            ...(entry.model ? { model: entry.model } : {}),
            inputTokens: entry.inputTokens,
            outputTokens: entry.outputTokens,
            ...(entry.cachedInputTokens !== undefined
              ? { cachedInputTokens: entry.cachedInputTokens }
              : {}),
            cacheWriteInputTokens: entry.cacheWriteInputTokens ?? 0,
            ...(entry.reasoningOutputTokens !== undefined
              ? { reasoningOutputTokens: entry.reasoningOutputTokens }
              : {}),
          }),
        );
        const hasUnparsedSnapshot =
          requests.length === 0 &&
          ((history.usage?.inputTokens ?? 0) > 0 || (history.usage?.outputTokens ?? 0) > 0);
        const resolvedTitle =
          descendant.title ?? history.entries.find((entry) => entry.sessionTitle)?.sessionTitle;
        results.push({
          sessionId: descendant.sessionId,
          parentSessionId: descendant.parentSessionId,
          depth: descendant.depth,
          ...(resolvedTitle ? { title: resolvedTitle } : {}),
          requests,
          complete: history.complete && caughtUp && !hasUnparsedSnapshot,
        });
      }
      if (truncated && results.length > 0) {
        results[results.length - 1]!.truncated = true;
      }
      return results;
    },
  };
}
