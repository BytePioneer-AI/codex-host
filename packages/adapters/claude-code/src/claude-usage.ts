import { parseHostUsageRequest, type HostUsageRequest } from "@codexhost/harness-adapter";

import {
  claudePromptCacheFromMessages,
  claudePromptCacheTtlSeconds,
  type ClaudePromptCacheTtlSeconds,
} from "./claude-prompt-cache.js";
import type { ClaudeLastRequestUsage } from "./transport.js";

/**
 * Host usage metering for Claude Code. One Anthropic Messages API response (one native
 * `message.id`) is one model request. Anthropic reports `input_tokens` without cache reads and
 * writes, and `output_tokens` including thinking; the request adds the cache back into input.
 *
 * Shapes verified against Claude Code 2.1.289:
 * - live stream: `stream_event` `message_start` carries `message.{id, model, usage}` with input
 *   and cache counts but `output_tokens: 1`; `message_delta.usage` carries the final counts,
 *   including `output_tokens_details.thinking_tokens`. The per-block `assistant` messages repeat
 *   the start usage, so they are not a usage source.
 * - transcript: every `assistant` entry repeats its message's final usage, with
 *   `cache_creation.ephemeral_{5m,1h}_input_tokens` splitting the cache writes.
 */

/** Claude Code's placeholder model for locally synthesized messages such as API errors. */
const SYNTHETIC_MODEL = "<synthetic>";

export type ClaudeUsageRecord =
  { kind: "request"; request: HostUsageRequest } | { kind: "missing" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Whether a native message model names a real model rather than a local placeholder. */
export function isClaudeModelRequest(model: unknown): model is string {
  return typeof model === "string" && model.length > 0 && model !== SYNTHETIC_MODEL;
}

/** Converts one Anthropic usage object of a completed message into a request record. */
export function claudeUsageRecord(
  requestId: string,
  model: string,
  usage: unknown,
  extra: { historical?: boolean; startedAtMs?: number | null; completedAtMs?: number } = {},
): ClaudeUsageRecord {
  if (!isRecord(usage)) return { kind: "missing" };
  const input = count(usage.input_tokens);
  const output = count(usage.output_tokens);
  const cacheRead = count(usage.cache_read_input_tokens ?? 0);
  const cacheWrite = count(usage.cache_creation_input_tokens ?? 0);
  if (input === null || output === null || cacheRead === null || cacheWrite === null) {
    return { kind: "missing" };
  }
  const split = isRecord(usage.cache_creation) ? usage.cache_creation : null;
  const oneHour = split ? count(split.ephemeral_1h_input_tokens) : null;
  const details = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : null;
  const thinking = details ? count(details.thinking_tokens) : null;
  const timed =
    extra.startedAtMs !== undefined &&
    extra.startedAtMs !== null &&
    extra.completedAtMs !== undefined;
  try {
    return {
      kind: "request",
      request: parseHostUsageRequest({
        requestId,
        ...(extra.historical ? { historical: true } : {}),
        model,
        // Claude Code's providers (first-party, Bedrock, Vertex, gateways) differ in model IDs,
        // not in list prices; the model ID alone resolves the price.
        inputTokens: input + cacheRead + cacheWrite,
        cachedInputTokens: cacheRead,
        cacheWriteInputTokens: cacheWrite,
        // Mirrors Claude Code's own pricing: one-hour writes are capped by the total writes.
        ...(oneHour !== null ? { cacheWrite1hInputTokens: Math.min(oneHour, cacheWrite) } : {}),
        outputTokens: output,
        ...(thinking !== null && thinking <= output ? { reasoningOutputTokens: thinking } : {}),
        ...(timed ? { startedAtMs: extra.startedAtMs, completedAtMs: extra.completedAtMs } : {}),
      }),
    };
  } catch {
    return { kind: "missing" };
  }
}

/**
 * Every main-session request in a Claude Code transcript, one per native message ID. Subagent
 * transcripts live in separate files and are not included. Synthetic messages are not requests.
 */
export function claudeUsageHistory(entries: readonly unknown[]): {
  requests: HostUsageRequest[];
  complete: boolean;
} {
  const usages = new Map<string, { model: string; usage: unknown }>();
  let complete = true;
  for (const entry of entries) {
    if (!isRecord(entry) || entry.type !== "assistant" || entry.isSidechain === true) continue;
    const message = entry.message;
    if (!isRecord(message) || !isClaudeModelRequest(message.model)) continue;
    if (typeof message.id !== "string" || message.id.length === 0) {
      complete = false;
      continue;
    }
    usages.set(message.id, { model: message.model, usage: message.usage });
  }
  const requests: HostUsageRequest[] = [];
  for (const [id, { model, usage }] of usages) {
    const record = claudeUsageRecord(id, model, usage, { historical: true });
    if (record.kind === "request") requests.push(record.request);
    else complete = false;
  }
  return { requests, complete };
}

function safeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function transcriptRequestUsage(
  messages: readonly unknown[],
  messageId: string,
): ClaudeLastRequestUsage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index];
    if (
      !isRecord(entry) ||
      entry.type !== "assistant" ||
      (entry.parent_tool_use_id !== null && entry.parent_tool_use_id !== undefined) ||
      !isRecord(entry.message) ||
      entry.message.id !== messageId ||
      !isRecord(entry.message.usage)
    ) {
      continue;
    }
    const inputTokens = entry.message.usage.input_tokens;
    const outputTokens = entry.message.usage.output_tokens;
    const cacheCreationInputTokens = entry.message.usage.cache_creation_input_tokens;
    const cacheReadInputTokens = entry.message.usage.cache_read_input_tokens;
    if (
      safeNonNegativeInteger(inputTokens) &&
      safeNonNegativeInteger(outputTokens) &&
      safeNonNegativeInteger(cacheCreationInputTokens) &&
      safeNonNegativeInteger(cacheReadInputTokens)
    ) {
      const promptCacheTtlSeconds = claudePromptCacheTtlSeconds(entry.message.usage);
      return {
        requestId:
          typeof entry.request_id === "string" && entry.request_id.length > 0
            ? entry.request_id
            : messageId,
        ...(typeof entry.message.model === "string" && entry.message.model.length > 0
          ? { model: entry.message.model }
          : {}),
        ...(typeof entry.provider === "string" && entry.provider.length > 0
          ? { provider: entry.provider }
          : typeof entry.message.provider === "string" && entry.message.provider.length > 0
            ? { provider: entry.message.provider }
            : {}),
        inputTokens,
        outputTokens,
        cacheCreationInputTokens,
        cacheReadInputTokens,
        ...(promptCacheTtlSeconds !== undefined ? { promptCacheTtlSeconds } : {}),
      };
    }
  }
  return undefined;
}

/**
 * Every request already in the native transcript, for Host usage metering. A new Session has
 * none; an unreadable transcript is an incomplete history rather than an empty one.
 */
export async function readClaudeSessionUsageHistory(
  readSessionMessages: (input: { cwd: string; sessionId: string }) => Promise<unknown[] | null>,
  cwd: string,
  sessionId: string,
  openMode: "create" | "resume",
): Promise<{
  requests: HostUsageRequest[];
  complete: boolean;
  lastResponseAtUnix?: number;
  promptCacheTtlSeconds?: ClaudePromptCacheTtlSeconds;
}> {
  if (openMode === "create") return { requests: [], complete: true };
  try {
    const messages = await readSessionMessages({ cwd, sessionId });
    if (messages === null) return { requests: [], complete: false };
    const promptCache = claudePromptCacheFromMessages(messages);
    return {
      ...claudeUsageHistory(messages),
      ...(promptCache.lastResponseAtUnix !== undefined
        ? { lastResponseAtUnix: promptCache.lastResponseAtUnix }
        : {}),
      ...(promptCache.ttlSeconds !== undefined
        ? { promptCacheTtlSeconds: promptCache.ttlSeconds }
        : {}),
    };
  } catch {
    return { requests: [], complete: false };
  }
}
