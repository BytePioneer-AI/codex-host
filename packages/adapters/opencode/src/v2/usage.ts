import { parseHostUsageRequest, type HostUsageRequest } from "@codexhost/harness-adapter";
import type { SessionMessageInfo } from "@opencode/client";
import type { V2ModelCatalog } from "./state.js";

export interface V2OutputTiming {
  firstOutputAtMs: number;
  reasoningObserved: boolean;
}

/**
 * One OpenCode v2 assistant message is one model step. OpenCode reports input without cache
 * and output without reasoning; the request adds both back. A step without Tokens never
 * finished, so it has no usage. Title and compaction usage is not a message and has no Model,
 * so it is not metered.
 */
export function v2UsageRequest(
  message: SessionMessageInfo,
  historical: boolean,
  timing?: V2OutputTiming,
): HostUsageRequest | null {
  if (message.type !== "assistant" || !message.tokens) return null;
  const { input, output, reasoning, cache } = message.tokens;
  const { streamed } = message.time;
  const firstOutputAtMs = timing?.firstOutputAtMs;
  return parseHostUsageRequest({
    requestId: message.id,
    ...(historical ? { historical: true } : {}),
    model: message.model.id,
    // Built-in OpenCode providers use models.dev IDs. A custom provider ID matches no price
    // entry, so Host falls back to the exact model ID.
    provider: message.model.providerID,
    inputTokens: input + cache.read + cache.write,
    cachedInputTokens: cache.read,
    cacheWriteInputTokens: cache.write,
    outputTokens: output + reasoning,
    reasoningOutputTokens: reasoning,
    // End at stream completion, not step completion, which can include tool execution.
    // Without a stream end or a boundary covering reasoning, retain usage without timing.
    ...(!historical &&
    (reasoning === 0 || timing?.reasoningObserved) &&
    firstOutputAtMs !== undefined &&
    streamed !== undefined &&
    streamed >= firstOutputAtMs
      ? { startedAtMs: firstOutputAtMs, completedAtMs: streamed }
      : {}),
  });
}

/** OpenCode counts the last step including cache and reasoning, already folded into the request. */
export function v2ContextUsage(request: HostUsageRequest | undefined, models: V2ModelCatalog) {
  if (!request?.provider || !request.model) return;
  const contextWindowTokens = models.contextWindow(request.provider, request.model);
  const contextUsedTokens = request.inputTokens + request.outputTokens;
  if (!contextWindowTokens || !Number.isSafeInteger(contextUsedTokens) || contextUsedTokens <= 0)
    return;
  return { contextUsedTokens, contextWindowTokens };
}
