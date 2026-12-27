import { subagentConfiguration } from "@codexhost/harness-adapter";
import {
  claudePromptCacheTtlSeconds,
  type ClaudePromptCacheTtlSeconds,
} from "./claude-prompt-cache.js";
import { claudeUsageRecord, isClaudeModelRequest } from "./claude-usage.js";
import { jsonValueSchema } from "@codexhost/shared-contracts";

import { parseClaudeNativeFileChange } from "./file-change.js";
import { isClaudeNarrationSignature } from "./thinking-signature.js";
import { isClaudeTaskTool } from "./task-tracker.js";
import type {
  ClaudePlanLimitEvent,
  ClaudeTransportFailureKind,
  ClaudeTransportTurnResult,
  ClaudeTurnEvent,
  ClaudeWorkflowAgent,
} from "./transport.js";

const ABORTED_TERMINALS = new Set(["aborted_streaming", "aborted_tools"]);
const AUTHENTICATION_ERRORS = new Set(["authentication_failed", "oauth_org_not_allowed"]);
/** Largest Unix timestamp (seconds) safely representable by JavaScript Date. */
const MAX_SAFE_UNIX_SECONDS = 8_640_000_000_000;
/** Tools whose native lifecycle is a Subagent, not a Host Tool Item. */
export const CLAUDE_SUBAGENT_TOOLS = new Set(["Agent", "Task", "SendMessage"]);
/** Local IPC peer targets addressed by cross-session SendMessage rather than in-session Subagents. */
const CROSS_SESSION_SEND_TARGET_PATTERN = /^(?:uds:|pipe:|\\\\\.\\pipe\\)/iu;
/** Native SendMessage delivery markers that only occur for cross-session peer sessions. */
const CROSS_SESSION_SEND_RESULT_MARKERS = [
  "another Claude session",
  "in that session's inbox",
  "[Cross-session delivery notice]",
  "will send one notice when it is next idle",
] as const;
/** The native tool that launches a Workflow run; its agents are Subagents of the run. */
export const CLAUDE_WORKFLOW_TOOL = "Workflow";
/** Native Bash running in the background names the file its output streams to. */
const BACKGROUND_OUTPUT_FILE_PATTERN = /Output is being written to: (.+?\.output)\./u;
const SUBAGENT_DESCRIPTION_LIMIT = 500;
const SUBAGENT_SUMMARY_LIMIT = 2_000;
/** Bounds the agents read from one native `workflow_progress` frame. */
const WORKFLOW_PROGRESS_ENTRY_LIMIT = 500;

type ClaudeNativeEvent = Exclude<
  ClaudeTurnEvent,
  { type: "interaction.requested" | "interaction.closed" }
>;

interface ThinkingBlockState {
  text: string;
  signature: string;
  streamed: boolean;
  stopped: boolean;
  matched: boolean;
  narrationPublished: boolean;
}

interface AssistantMessageState {
  completed: boolean;
  thinking: Map<number, ThinkingBlockState>;
  text: string;
  usagePublished: boolean;
}

interface ActiveNativeTool {
  name: string;
  subagent: boolean;
  workflow: boolean;
  spawnName?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nativeUuid(message: Record<string, unknown>): string | null {
  return typeof message.uuid === "string" && message.uuid.length > 0 ? message.uuid : null;
}

function parentToolUseId(message: Record<string, unknown>): string | null {
  return typeof message.parent_tool_use_id === "string" && message.parent_tool_use_id.length > 0
    ? message.parent_tool_use_id
    : null;
}

function assistantNativeMessageId(message: Record<string, unknown>): string | null {
  if (!isRecord(message.message)) return null;
  return typeof message.message.id === "string" && message.message.id.length > 0
    ? message.message.id
    : null;
}

function assistantContent(message: Record<string, unknown>): unknown[] | null {
  if (message.type !== "assistant" || !isRecord(message.message)) return null;
  return Array.isArray(message.message.content) ? message.message.content : null;
}

function assistantText(message: Record<string, unknown>): string | null {
  const content = assistantContent(message);
  if (!content) return null;
  return content
    .flatMap((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("");
}

function assistantError(message: unknown): string | null {
  return isRecord(message) && message.type === "assistant" && typeof message.error === "string"
    ? message.error
    : null;
}

function boundedString(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.slice(0, limit);
}

function subagentDescription(argumentsValue: unknown, toolName: string): string {
  if (!isRecord(argumentsValue)) return `${toolName} delegation`;
  return (
    boundedString(argumentsValue.description, SUBAGENT_DESCRIPTION_LIMIT) ??
    boundedString(argumentsValue.summary, SUBAGENT_DESCRIPTION_LIMIT) ??
    boundedString(argumentsValue.name, SUBAGENT_DESCRIPTION_LIMIT) ??
    `${toolName} delegation`
  );
}

function subagentPrompt(argumentsValue: unknown): string | undefined {
  if (!isRecord(argumentsValue)) return undefined;
  return boundedString(argumentsValue.prompt ?? argumentsValue.message, SUBAGENT_SUMMARY_LIMIT);
}

function subagentRole(argumentsValue: unknown): string | undefined {
  if (!isRecord(argumentsValue)) return undefined;
  return boundedString(
    argumentsValue.subagent_type ?? argumentsValue.agent_type,
    SUBAGENT_DESCRIPTION_LIMIT,
  );
}

function subagentBackground(argumentsValue: unknown): boolean {
  return isRecord(argumentsValue) && argumentsValue.run_in_background === true;
}

function targetedSubagentId(argumentsValue: unknown): string | undefined {
  if (!isRecord(argumentsValue)) return undefined;
  return boundedString(
    argumentsValue.to ?? argumentsValue.recipient ?? argumentsValue.agentId,
    SUBAGENT_DESCRIPTION_LIMIT,
  );
}

/** SDK history may retain only the JSON text, not the structured SendMessage result. */
function sendResultFromText(outputText: string | undefined): Record<string, unknown> | undefined {
  if (!outputText) return undefined;
  try {
    const parsed: unknown = JSON.parse(outputText);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** SendMessage can refuse delivery without setting the Tool Result's is_error flag. */
export function claudeSendMessageFailed(
  nativeResult: unknown,
  outputText: string | undefined,
): boolean {
  return isRecord(nativeResult) && typeof nativeResult.success === "boolean"
    ? !nativeResult.success
    : sendResultFromText(outputText)?.success === false;
}

function isCrossSessionSendArguments(argumentsValue: unknown): boolean {
  if (!isRecord(argumentsValue)) return false;
  if (argumentsValue.notify_when_idle === true) return true;
  const target = targetedSubagentId(argumentsValue);
  return target !== undefined && CROSS_SESSION_SEND_TARGET_PATTERN.test(target);
}

/** True when a native tool_use enters the Subagent lifecycle rather than the Tool lifecycle. */
export function isClaudeSubagentToolUse(toolName: string, input: unknown): boolean {
  if (!CLAUDE_SUBAGENT_TOOLS.has(toolName)) return false;
  return toolName !== "SendMessage" || !isCrossSessionSendArguments(input);
}

/**
 * Cross-session peer SendMessage calls deliver to an independent Claude Code session's inbox
 * and never emit a native task_notification in the sender's session.
 */
function claudeSendMessageTargetsPeerSession(
  nativeResult: unknown,
  outputText: string | undefined,
): boolean {
  if (isRecord(nativeResult)) {
    if (typeof nativeResult.msg_id === "string" && nativeResult.msg_id.length > 0) return true;
    const fields = [nativeResult.message, nativeResult.display];
    if (
      fields.some(
        (field) =>
          typeof field === "string" &&
          CROSS_SESSION_SEND_RESULT_MARKERS.some((marker) => field.includes(marker)),
      )
    ) {
      return true;
    }
  }
  if (!outputText) return false;
  return CROSS_SESSION_SEND_RESULT_MARKERS.some((marker) => outputText.includes(marker));
}

function includesAuthenticationFailure(errors: string[]): boolean {
  return errors.some((error) => AUTHENTICATION_ERRORS.has(error));
}

function failure(
  kind: ClaudeTransportFailureKind,
  resetsAtUnix?: number,
): ClaudeTransportTurnResult {
  return {
    status: "failed",
    kind,
    ...(resetsAtUnix !== undefined ? { resetsAtUnix } : {}),
  };
}

function validResetsAtUnix(value: unknown): number | undefined {
  return safeNonNegativeInteger(value) && value > 0 && value <= MAX_SAFE_UNIX_SECONDS
    ? value
    : undefined;
}

function isOverageCoveringRateLimit(info: Record<string, unknown>): boolean {
  return (
    info.isUsingOverage === true ||
    info.overageInUse === true ||
    info.overageStatus === "allowed" ||
    info.overageStatus === "allowed_warning"
  );
}

function rejectedRateLimitResetUnix(info: Record<string, unknown>): number | undefined {
  const primary = validResetsAtUnix(info.resetsAt);
  const overage =
    info.overageStatus === "rejected" ? validResetsAtUnix(info.overageResetsAt) : undefined;
  if (info.rateLimitType === "overage") return overage ?? primary;
  if (primary !== undefined && overage !== undefined) return Math.min(primary, overage);
  return primary ?? overage;
}

function safeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function finiteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export interface ClaudeResultModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Prompt tokens incl. cache reads/writes; used only to pick the main Model. */
  promptTokens?: number;
  contextWindowTokens?: number;
}

function parseResultModelUsage(value: unknown): ClaudeResultModelUsage[] | undefined {
  if (!isRecord(value)) return undefined;
  const usage: ClaudeResultModelUsage[] = [];
  for (const [model, entry] of Object.entries(value)) {
    if (
      !isRecord(entry) ||
      !safeNonNegativeInteger(entry.inputTokens) ||
      !safeNonNegativeInteger(entry.outputTokens)
    ) {
      return undefined;
    }
    const cacheRead = safeNonNegativeInteger(entry.cacheReadInputTokens)
      ? entry.cacheReadInputTokens
      : 0;
    const cacheWrite = safeNonNegativeInteger(entry.cacheCreationInputTokens)
      ? entry.cacheCreationInputTokens
      : 0;
    const promptTokens = entry.inputTokens + cacheRead + cacheWrite;
    usage.push({
      model,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      ...(Number.isSafeInteger(promptTokens) ? { promptTokens } : {}),
      ...(safeNonNegativeInteger(entry.contextWindow) && entry.contextWindow > 0
        ? { contextWindowTokens: entry.contextWindow }
        : {}),
    });
  }
  return usage;
}

function parseLastRequestUsage(
  value: unknown,
  attribution: {
    requestId?: unknown;
    model?: unknown;
    provider?: unknown;
  } = {},
):
  | {
      requestId?: string;
      model?: string;
      provider?: string;
      inputTokens: number;
      outputTokens: number;
      cacheCreationInputTokens: number;
      cacheReadInputTokens: number;
      promptCacheTtlSeconds?: ClaudePromptCacheTtlSeconds;
    }
  | undefined {
  if (!isRecord(value)) return undefined;
  const inputTokens = value.input_tokens;
  const outputTokens = value.output_tokens;
  const cacheCreationInputTokens = value.cache_creation_input_tokens;
  const cacheReadInputTokens = value.cache_read_input_tokens;
  if (
    !safeNonNegativeInteger(inputTokens) ||
    !safeNonNegativeInteger(outputTokens) ||
    !safeNonNegativeInteger(cacheCreationInputTokens) ||
    !safeNonNegativeInteger(cacheReadInputTokens)
  ) {
    return undefined;
  }
  const requestId = boundedString(attribution.requestId, 500);
  const model = boundedString(attribution.model, 500);
  const provider = boundedString(attribution.provider, 100);
  const promptCacheTtlSeconds = claudePromptCacheTtlSeconds(value);
  return {
    ...(requestId ? { requestId } : {}),
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
    inputTokens,
    outputTokens,
    cacheCreationInputTokens,
    cacheReadInputTokens,
    ...(promptCacheTtlSeconds !== undefined ? { promptCacheTtlSeconds } : {}),
  };
}

function assistantRequestUsage(message: Record<string, unknown>, provider?: string) {
  if (!isRecord(message.message)) return undefined;
  return parseLastRequestUsage(message.message.usage, {
    requestId: message.message.id ?? message.request_id,
    model: message.message.model,
    provider: message.provider ?? message.message.provider ?? provider,
  });
}

function parseResultUsageEvent(
  message: Record<string, unknown>,
): Extract<ClaudeNativeEvent, { type: "usage.result" }> | null {
  const totalCostUsd = finiteNonNegativeNumber(message.total_cost_usd)
    ? message.total_cost_usd
    : undefined;
  const modelUsage = parseResultModelUsage(message.modelUsage);
  const lastRequestUsage = parseLastRequestUsage(message.usage);
  if (totalCostUsd === undefined && modelUsage === undefined && lastRequestUsage === undefined) {
    return null;
  }
  return {
    type: "usage.result",
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
    ...(modelUsage !== undefined ? { modelUsage } : {}),
    ...(lastRequestUsage ? { lastRequestUsage } : {}),
  };
}

/**
 * Live Claude Code sends `utilization` as a 0–1 fraction (confirmed against a
 * real `rate_limit_event` payload), not the 0–100 percent the SDK's `.d.ts`
 * comment implies. Normalize and clamp defensively either way.
 */
function parsePlanLimitWindow(
  value: unknown,
): { utilizationPercent: number; resetsAtUnix?: number } | undefined {
  if (!isRecord(value)) return undefined;
  const utilization = value.utilization;
  if (typeof utilization !== "number" || !Number.isFinite(utilization) || utilization < 0) {
    return undefined;
  }
  const utilizationPercent = Math.min(100, Math.max(0, Math.round(utilization * 10_000) / 100));
  const resetsAt = value.resetsAt;
  const resetsAtUnix = safeNonNegativeInteger(resetsAt) ? resetsAt : undefined;
  return { utilizationPercent, ...(resetsAtUnix !== undefined ? { resetsAtUnix } : {}) };
}

/** Text of Claude Code's predicted next prompt, or null for every other native message. */
export function parseClaudePromptSuggestion(message: unknown): string | null {
  return isRecord(message) &&
    message.type === "prompt_suggestion" &&
    typeof message.suggestion === "string"
    ? message.suggestion
    : null;
}

/**
 * `rate_limit_event` is Session-level and can arrive with no Turn active on the
 * transport, so it is parsed independently of the per-Turn accumulator.
 *
 * Claude Code reports both windows on one event via
 * `rate_limit_info.unifiedWindows.{five_hour,seven_day}`. Per-model breakdowns
 * (`seven_day_opus`, `seven_day_sonnet`, ...) and overage fields are ignored
 * by construction — only these two keys are read. A flat top-level
 * `rateLimitType` + `utilization` + `resetsAt` (the shape the SDK's `.d.ts`
 * documents) is accepted as a fallback for a single primary window when
 * `unifiedWindows` is absent.
 */
export function parseClaudePlanLimitEvent(message: unknown): ClaudePlanLimitEvent | null {
  if (!isRecord(message) || message.type !== "rate_limit_event") return null;
  const info = message.rate_limit_info;
  if (!isRecord(info)) return null;
  const windows = isRecord(info.unifiedWindows) ? info.unifiedWindows : undefined;
  let fiveHour = parsePlanLimitWindow(windows?.five_hour);
  let sevenDay = parsePlanLimitWindow(windows?.seven_day);
  if (!fiveHour && !sevenDay) {
    const flatWindow = parsePlanLimitWindow(info);
    if (flatWindow && info.rateLimitType === "five_hour") fiveHour = flatWindow;
    else if (flatWindow && info.rateLimitType === "seven_day") sevenDay = flatWindow;
  }
  if (!fiveHour && !sevenDay) return null;
  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(sevenDay ? { sevenDay } : {}),
  };
}

function nativeSubagentId(
  nativeResult: unknown,
  outputText: string | undefined,
): string | undefined {
  if (isRecord(nativeResult)) {
    const structured = boundedString(
      nativeResult.agentId ??
        nativeResult.agent_id ??
        nativeResult.task_id ??
        nativeResult.resumedAgentId ??
        nativeResult.revivedAgentId ??
        (isRecord(nativeResult.pin) ? nativeResult.pin.id : undefined),
      SUBAGENT_DESCRIPTION_LIMIT,
    );
    if (structured) return structured;
  }
  return boundedString(
    /agentId:\s*([A-Za-z0-9_-]+)/u.exec(outputText ?? "")?.[1],
    SUBAGENT_DESCRIPTION_LIMIT,
  );
}

function subagentContinuesInBackground(
  nativeResult: unknown,
  outputText: string | undefined,
): boolean {
  if (isRecord(nativeResult)) {
    if (nativeResult.isAsync === true || nativeResult.is_async === true) return true;
    if (nativeResult.status === "async_launched") return true;
  }
  return outputText?.includes("The agent is working in the background.") ?? false;
}

function resultText(content: unknown, nativeResult: unknown): string | undefined {
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .flatMap((block) =>
        isRecord(block) && block.type === "text" && typeof block.text === "string"
          ? [block.text]
          : [],
      )
      .join("");
  }
  if (text.length > 0) return text;
  if (!isRecord(nativeResult)) return undefined;
  const stdout = typeof nativeResult.stdout === "string" ? nativeResult.stdout : "";
  const stderr = typeof nativeResult.stderr === "string" ? nativeResult.stderr : "";
  const combined = stdout + stderr;
  return combined.length > 0 ? combined : undefined;
}

function userMessageText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const text = content
    .flatMap((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("");
  return text.length > 0 ? text : null;
}

export function parseClaudeTaskNotification(
  message: unknown,
): Extract<ClaudeTurnEvent, { type: "subagent.settled" }> | null {
  if (!isRecord(message) || message.type !== "user" || !isRecord(message.message)) return null;
  if (isRecord(message.origin) && message.origin.kind !== "task-notification") return null;
  const content = userMessageText(message.message.content);
  if (!content || !content.includes("<task-notification>")) return null;
  const taskId = content.match(/<task-id>([^<]+)<\/task-id>/u)?.[1]?.trim();
  if (!taskId) return null;
  const xmlStatus = content.match(/<status>([^<]+)<\/status>/u)?.[1]?.trim();
  const status = taskStatus(xmlStatus ?? "completed");
  if (status !== "completed" && status !== "failed" && status !== "interrupted") return null;
  const summary = content.match(/<summary>([\s\S]*?)<\/summary>/u)?.[1]?.trim();
  const callId = content.match(/<tool-use-id>([^<]+)<\/tool-use-id>/u)?.[1]?.trim();
  const outputFile = content.match(/<output-file>([^<]+)<\/output-file>/u)?.[1]?.trim();
  return {
    type: "subagent.settled",
    nativeSubagentId: taskId,
    status,
    ...(callId ? { callId } : {}),
    ...(summary ? { resultSummary: summary.slice(0, SUBAGENT_SUMMARY_LIMIT) } : {}),
    ...(outputFile ? { outputFile } : {}),
  };
}

function taskStatus(
  value: unknown,
): Extract<ClaudeNativeEvent, { type: "subagent.updated" }>["status"] | null {
  switch (value) {
    case "pending":
      return "pending";
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "killed":
    case "stopped":
      return "interrupted";
    default:
      return null;
  }
}

function workflowAgentState(entry: Record<string, unknown>): ClaudeWorkflowAgent["state"] | null {
  switch (entry.state) {
    case "start":
      // Claude Code reports a queued agent as `start` before it has an agent ID or start time.
      return typeof entry.startedAt === "number" || typeof entry.agentId === "string"
        ? "running"
        : "queued";
    case "progress":
      return "running";
    case "done":
      return "done";
    case "error":
      return "error";
    default:
      return null;
  }
}

/** Reads the agent entries of a native `workflow_progress` frame; other entries are ignored. */
export function parseClaudeWorkflowAgents(value: unknown): ClaudeWorkflowAgent[] | null {
  if (!Array.isArray(value)) return null;
  const agents: ClaudeWorkflowAgent[] = [];
  for (const entry of value.slice(0, WORKFLOW_PROGRESS_ENTRY_LIMIT)) {
    if (!isRecord(entry) || entry.type !== "workflow_agent") continue;
    const index = entry.index;
    const state = workflowAgentState(entry);
    if (!safeNonNegativeInteger(index) || !state) continue;
    const agentId = boundedString(entry.agentId, SUBAGENT_DESCRIPTION_LIMIT);
    const phaseTitle = boundedString(entry.phaseTitle, SUBAGENT_DESCRIPTION_LIMIT);
    const agentType = boundedString(entry.agentType, SUBAGENT_DESCRIPTION_LIMIT);
    const model = boundedString(entry.model, SUBAGENT_DESCRIPTION_LIMIT);
    const resultPreview = boundedString(entry.resultPreview, SUBAGENT_SUMMARY_LIMIT);
    const error = boundedString(entry.error, SUBAGENT_SUMMARY_LIMIT);
    agents.push({
      index,
      label: boundedString(entry.label, SUBAGENT_DESCRIPTION_LIMIT) ?? `Agent ${index}`,
      state,
      ...(agentId ? { agentId } : {}),
      ...(phaseTitle ? { phaseTitle } : {}),
      ...(agentType ? { agentType } : {}),
      ...(model ? { model } : {}),
      ...(resultPreview ? { resultPreview } : {}),
      ...(error ? { error } : {}),
    });
  }
  return agents;
}

export interface ClaudeNativeMessageResult {
  events: ClaudeNativeEvent[];
  terminal?: ClaudeTransportTurnResult;
}

export class ClaudeNativeTurnAccumulator {
  readonly #provider: string | undefined;
  readonly #subagentIdsByName: Map<string, string>;
  #activeRootStreamMessageId: string | null = null;
  /** Native record UUIDs already published, across stream and request message IDs. */
  #publishedCheckpointIds = new Set<string>();
  #assistantErrors: string[] = [];
  #rejectedRateLimit: { resetsAtUnix?: number } | null = null;
  #cancelRequested = false;
  #compactionState: "idle" | "active" | "settled" = "idle";
  #completed = false;
  #completedToolIds = new Set<string>();
  #messageOrdinal = 0;
  #messages = new Map<string, AssistantMessageState>();
  #completedThinkingBlocks = new Set<string>();
  #protocolConflict = false;
  #textConflict = false;
  /** Fallback notices already published, keyed by request id (or model pair). */
  #fallbackNoticeKeys = new Set<string>();
  #tools = new Map<string, ActiveNativeTool>();

  constructor(options: { provider?: string; subagentIdsByName?: Map<string, string> } = {}) {
    this.#provider = options.provider;
    this.#subagentIdsByName = options.subagentIdsByName ?? new Map();
  }

  requestCancel(): void {
    this.#cancelRequested = true;
  }

  #usageRequest: {
    id: string;
    model: string;
    usage: unknown;
    startedAtMs: number | null;
  } | null = null;

  consume(message: unknown): ClaudeNativeMessageResult {
    if (this.#completed || !isRecord(message)) return { events: [] };
    const events: ClaudeNativeEvent[] = [];

    this.#consumeSegmentLevel(message, events);
    this.#consumeTaskLifecycle(message, events);
    const parentCallId = parentToolUseId(message);
    const nested = parentCallId !== null;
    const parentTool = parentCallId ? this.#tools.get(parentCallId) : undefined;
    if (parentCallId && parentTool && (message.type === "assistant" || message.type === "user")) {
      if (parentTool.subagent) {
        events.push({ type: "subagent.transcript.changed", callId: parentCallId });
      } else if (parentTool.workflow) {
        events.push({ type: "workflow.activity", callId: parentCallId });
      }
    }
    if (!nested) {
      this.#consumeCompaction(message, events);
      this.#consumeLocalCommandOutput(message, events);
      this.#consumeModelFallback(message, events);
    }

    if (message.type === "stream_event" && isRecord(message.event)) {
      if (!nested) {
        this.#observeUsage(message.event, events);
        this.#consumeStreamEvent(message, events);
      }
    } else if (message.type === "tool_progress") {
      this.#consumeToolProgress(message, events);
    }

    if (message.type === "rate_limit_event" && isRecord(message.rate_limit_info)) {
      const info = message.rate_limit_info;
      if (info.status === "rejected" && !isOverageCoveringRateLimit(info)) {
        const resetsAtUnix = rejectedRateLimitResetUnix(info);
        this.#rejectedRateLimit = resetsAtUnix !== undefined ? { resetsAtUnix } : {};
      } else if (
        info.status === "allowed" ||
        info.status === "allowed_warning" ||
        (info.status === "rejected" && isOverageCoveringRateLimit(info))
      ) {
        this.#rejectedRateLimit = null;
      }
    }

    if (!nested) {
      const error = assistantError(message);
      if (error !== null) this.#assistantErrors.push(error);
    }

    if (message.type === "assistant") {
      if (!nested) this.#consumeAssistantMessage(message, events);
    } else if (message.type === "user") {
      this.#consumeTaskNotification(message, events);
      this.#consumeToolResults(message, events, nested);
    }

    if (message.type !== "result") return { events };
    if (this.#usageRequest) {
      // Cancellation/failure can end a request without message_stop. Its final usage is
      // unknown: invalidate metering rather than silently publish a partial Session total.
      this.#usageRequest = null;
      events.push({ type: "usage.request", record: { kind: "missing" } });
    }
    const usageEvent = parseResultUsageEvent(message);
    if (usageEvent) events.push(usageEvent);
    this.#completed = true;
    const terminalReason =
      typeof message.terminal_reason === "string" ? message.terminal_reason : "missing";
    const nativeSuccess =
      message.subtype === "success" &&
      message.is_error === false &&
      (terminalReason === "completed" || terminalReason === "missing") &&
      this.#assistantErrors.length === 0;
    if (nativeSuccess && this.#tools.size > 0) this.#protocolConflict = true;

    let terminal: ClaudeTransportTurnResult;
    if (this.#protocolConflict) {
      terminal = failure("protocol");
    } else if (this.#textConflict) {
      terminal = failure("textConflict");
    } else if (includesAuthenticationFailure(this.#assistantErrors)) {
      terminal = failure("authentication");
    } else if (this.#cancelRequested && ABORTED_TERMINALS.has(terminalReason)) {
      terminal = { status: "cancelled", reason: terminalReason };
    } else if (this.#cancelRequested) {
      terminal = failure("cancellationUnproven");
    } else if (nativeSuccess) {
      terminal = { status: "succeeded" };
    } else {
      const lastError = this.#assistantErrors.at(-1);
      if (lastError === "billing_error") {
        terminal = failure("billing");
      } else if (
        this.#rejectedRateLimit !== null &&
        (lastError === undefined || lastError === "rate_limit")
      ) {
        terminal = failure("quotaExhausted", this.#rejectedRateLimit.resetsAtUnix);
      } else if (lastError === "rate_limit") {
        terminal = failure("rateLimited");
      } else {
        terminal = failure("native");
      }
    }
    return { events, terminal };
  }

  #consumeCompaction(message: Record<string, unknown>, events: ClaudeNativeEvent[]): void {
    if (message.type !== "system") return;
    if (message.subtype === "status") {
      if (message.status === "compacting" && this.#compactionState !== "active") {
        this.#compactionState = "active";
        events.push({ type: "compaction.started" });
      }
      if (message.compact_result === "success" || message.compact_result === "failed") {
        if (this.#compactionState === "settled") return;
        if (this.#compactionState === "idle") events.push({ type: "compaction.started" });
        this.#compactionState = "settled";
        events.push({
          type: "compaction.completed",
          outcome: message.compact_result === "success" ? "succeeded" : "failed",
        });
      }
      return;
    }
    if (message.subtype !== "compact_boundary" || this.#compactionState === "settled") return;
    if (this.#compactionState === "idle") events.push({ type: "compaction.started" });
    this.#compactionState = "settled";
    events.push({ type: "compaction.completed", outcome: "succeeded" });
  }

  /**
   * Claude reports a primary-model refusal fallback (the turn retried on a
   * fallback model) as a `model_refusal_fallback` system push. A `session`
   * scope (or absent, on older CLIs) means the main thread fell back and the
   * session model is swapped, so the user sees one non-blocking chat notice;
   * a `local` scope is a subagent / side-question fallback and stays silent.
   */
  #consumeModelFallback(message: Record<string, unknown>, events: ClaudeNativeEvent[]): void {
    if (message.type !== "system" || message.subtype !== "model_refusal_fallback") return;
    if (message.scope === "local") return;
    // SDKModelRefusalFallbackMessage.direction: "retry" | "revert" | "sticky".
    // "revert" means the session switched BACK to the configured model, so the
    // "original → fallback" notice would misreport it. Older CLIs omit the
    // field (retry semantics); unknown values fail closed.
    if (
      message.direction !== undefined &&
      message.direction !== "retry" &&
      message.direction !== "sticky"
    )
      return;
    const original = typeof message.original_model === "string" ? message.original_model : "";
    const fallback = typeof message.fallback_model === "string" ? message.fallback_model : "";
    if (original.length === 0 || fallback.length === 0) return;
    const key =
      typeof message.request_id === "string" && message.request_id.length > 0
        ? message.request_id
        : `${original}\u0000${fallback}`;
    if (this.#fallbackNoticeKeys.has(key)) return;
    this.#fallbackNoticeKeys.add(key);
    // Mirror local command output: prefer the wire uuid as the message id so
    // the notice maps onto the transcript instead of a synthetic id, and mark
    // it localCommand so the Adapter neither moves #lastAssistantResponseAtUnix
    // (prompt-cache countdown) nor refreshes usage from a transcript read.
    const checkpointId = nativeUuid(message);
    const messageId = checkpointId ?? this.#nextMessageId();
    const delta = `Model fallback: **${original} → ${fallback}**. The session continues on the fallback model; your configured model choice is unchanged.`;
    events.push({ type: "text.delta", messageId, delta });
    events.push({ type: "message.completed", messageId, localCommand: true });
  }

  #consumeLocalCommandOutput(message: Record<string, unknown>, events: ClaudeNativeEvent[]): void {
    if (message.type !== "system" || message.subtype !== "local_command_output") return;
    if (typeof message.content !== "string" || message.content.length === 0) return;
    const checkpointId = nativeUuid(message);
    const messageId = checkpointId ?? this.#nextMessageId();
    const state = this.#messageState(messageId);
    if (state.completed) return;
    state.text += message.content;
    events.push({ type: "text.delta", messageId, delta: message.content });
    state.completed = true;
    events.push({
      type: "message.completed",
      messageId,
      localCommand: true,
      ...(checkpointId ? { checkpointId } : {}),
    });
  }

  /**
   * Claude opens one native Segment per Root execution and reports its live
   * background tasks as a level whose membership replaces the previous set.
   */
  #consumeSegmentLevel(message: Record<string, unknown>, events: ClaudeNativeEvent[]): void {
    if (message.type !== "system") return;
    if (message.subtype === "init") {
      const mcpServers = Array.isArray(message.mcp_servers)
        ? message.mcp_servers.flatMap((server) =>
            isRecord(server) && typeof server.name === "string" ? [server.name] : [],
          )
        : undefined;
      events.push({ type: "segment.started", ...(mcpServers ? { mcpServers } : {}) });
      return;
    }
    if (message.subtype !== "background_tasks_changed" || !Array.isArray(message.tasks)) return;
    const nativeSubagentIds = message.tasks.flatMap((task) => {
      if (!isRecord(task)) return [];
      const taskId = boundedString(task.task_id, SUBAGENT_DESCRIPTION_LIMIT);
      return taskId ? [taskId] : [];
    });
    events.push({ type: "subagents.live", nativeSubagentIds });
  }

  #consumeTaskLifecycle(message: Record<string, unknown>, events: ClaudeNativeEvent[]): void {
    if (message.type !== "system") return;
    if (message.subtype === "task_notification") {
      const agentId = boundedString(message.task_id, SUBAGENT_DESCRIPTION_LIMIT);
      const status = taskStatus(message.status);
      if (!agentId || (status !== "completed" && status !== "failed" && status !== "interrupted")) {
        return;
      }
      const resultSummary = boundedString(message.summary, SUBAGENT_SUMMARY_LIMIT);
      const callId = boundedString(message.tool_use_id, SUBAGENT_DESCRIPTION_LIMIT);
      const outputFile =
        typeof message.output_file === "string" && message.output_file.length > 0
          ? message.output_file
          : undefined;
      events.push({
        type: "subagent.settled",
        nativeSubagentId: agentId,
        status,
        ...(callId ? { callId } : {}),
        ...(resultSummary ? { resultSummary } : {}),
        ...(outputFile ? { outputFile } : {}),
      });
      return;
    }
    const callId = typeof message.tool_use_id === "string" ? message.tool_use_id : null;
    if (!callId) return;
    const tool = this.#tools.get(callId);
    if (
      tool?.workflow ||
      message.task_type === "local_workflow" ||
      Array.isArray(message.workflow_progress)
    ) {
      this.#consumeWorkflowTask(callId, message, events);
      return;
    }
    if (!tool) {
      // A run launched by an earlier Segment reports agent activity without naming itself a
      // Workflow; the Session ignores calls it does not track.
      if (message.subtype === "task_progress") events.push({ type: "workflow.activity", callId });
      return;
    }
    if (!tool.subagent) return;

    if (message.subtype === "task_started") {
      const description = boundedString(message.description, SUBAGENT_DESCRIPTION_LIMIT);
      const role = boundedString(message.subagent_type, SUBAGENT_DESCRIPTION_LIMIT);
      const agentId = boundedString(message.task_id, SUBAGENT_DESCRIPTION_LIMIT);
      events.push({
        type: "subagent.updated",
        ...subagentConfiguration(message),
        callId,
        status: "running",
        ...(description ? { description } : {}),
        ...(role ? { role } : {}),
        ...(agentId ? { nativeSubagentId: agentId } : {}),
      });
      return;
    }
    if (message.subtype === "task_progress") {
      const description = boundedString(message.description, SUBAGENT_DESCRIPTION_LIMIT);
      const role = boundedString(message.subagent_type, SUBAGENT_DESCRIPTION_LIMIT);
      const resultSummary = boundedString(message.summary, SUBAGENT_SUMMARY_LIMIT);
      const agentId = boundedString(message.task_id, SUBAGENT_DESCRIPTION_LIMIT);
      events.push({
        type: "subagent.updated",
        ...subagentConfiguration(message),
        callId,
        status: "running",
        ...(description ? { description } : {}),
        ...(role ? { role } : {}),
        ...(agentId ? { nativeSubagentId: agentId } : {}),
        ...(resultSummary ? { resultSummary } : {}),
      });
      return;
    }
    if (message.subtype === "task_updated" && isRecord(message.patch)) {
      const status = taskStatus(message.patch.status);
      if (!status) return;
      const description = boundedString(message.patch.description, SUBAGENT_DESCRIPTION_LIMIT);
      const resultSummary = boundedString(message.patch.error, SUBAGENT_SUMMARY_LIMIT);
      const agentId = boundedString(message.task_id, SUBAGENT_DESCRIPTION_LIMIT);
      events.push({
        type: "subagent.updated",
        ...subagentConfiguration(message),
        callId,
        status,
        ...subagentConfiguration(message.patch),
        ...(description ? { description } : {}),
        ...(agentId ? { nativeSubagentId: agentId } : {}),
        ...(resultSummary ? { resultSummary } : {}),
      });
    }
  }

  /**
   * Meters each root model request from the Anthropic stream: `message_start` names it and
   * carries input and cache counts, the first `content_block_start` is its first output token,
   * `message_delta` carries the final counts and `message_stop` completes it.
   */
  #observeUsage(event: Record<string, unknown>, events: ClaudeNativeEvent[]): void {
    if (event.type === "message_start") {
      const message = isRecord(event.message) ? event.message : null;
      this.#usageRequest =
        message &&
        typeof message.id === "string" &&
        message.id.length > 0 &&
        isClaudeModelRequest(message.model)
          ? { id: message.id, model: message.model, usage: message.usage, startedAtMs: null }
          : null;
      return;
    }
    const request = this.#usageRequest;
    if (!request) return;
    if (event.type === "content_block_start") {
      request.startedAtMs ??= Date.now();
    } else if (event.type === "message_delta" && isRecord(event.usage)) {
      request.usage = { ...(isRecord(request.usage) ? request.usage : {}), ...event.usage };
    } else if (event.type === "message_stop") {
      this.#usageRequest = null;
      const promptCacheTtlSeconds = claudePromptCacheTtlSeconds(request.usage);
      events.push({
        type: "usage.request",
        record: claudeUsageRecord(request.id, request.model, request.usage, {
          startedAtMs: request.startedAtMs,
          completedAtMs: Date.now(),
        }),
        ...(promptCacheTtlSeconds !== undefined ? { promptCacheTtlSeconds } : {}),
      });
    }
  }

  #consumeWorkflowTask(
    callId: string,
    message: Record<string, unknown>,
    events: ClaudeNativeEvent[],
  ): void {
    const taskId = boundedString(message.task_id, SUBAGENT_DESCRIPTION_LIMIT);
    if (message.subtype === "task_started") {
      const description = boundedString(message.description, SUBAGENT_SUMMARY_LIMIT);
      events.push({
        type: "workflow.updated",
        callId,
        ...(taskId ? { taskId } : {}),
        ...(description ? { description } : {}),
      });
      return;
    }
    if (message.subtype !== "task_progress") return;
    // Frames without `workflow_progress` describe one agent's latest tool call, not the run.
    const agents = parseClaudeWorkflowAgents(message.workflow_progress);
    if (!agents) {
      events.push({ type: "workflow.activity", callId });
      return;
    }
    events.push({ type: "workflow.updated", callId, ...(taskId ? { taskId } : {}), agents });
  }

  #consumeStreamEvent(message: Record<string, unknown>, events: ClaudeNativeEvent[]): void {
    const event = message.event;
    if (!isRecord(event)) return;
    if (
      event.type === "message_start" &&
      isRecord(event.message) &&
      typeof event.message.id === "string" &&
      event.message.id.length > 0
    ) {
      this.#activeRootStreamMessageId = event.message.id;
      this.#messageState(event.message.id);
      return;
    }
    const index = typeof event.index === "number" ? event.index : 0;
    if (event.type === "content_block_stop") {
      const messageId = this.#activeRootStreamMessageId;
      if (messageId === null) return;
      const thinking = this.#messages.get(messageId)?.thinking.get(index);
      if (thinking && !thinking.stopped) {
        const blockId = `${messageId}:thinking:${index}`;
        this.#completeStreamedThinking(thinking, blockId, events);
        this.#publishNarration(thinking, blockId, thinking.signature, thinking.text, events);
      }
      return;
    }
    const start =
      event.type === "content_block_start" &&
      isRecord(event.content_block) &&
      event.content_block.type === "thinking"
        ? event.content_block
        : null;
    const delta =
      event.type === "content_block_delta" && isRecord(event.delta) ? event.delta : null;
    if (!start && !delta) return;
    const messageId =
      this.#activeRootStreamMessageId ?? nativeUuid(message) ?? this.#nextMessageId();
    if (!this.#activeRootStreamMessageId) this.#activeRootStreamMessageId = messageId;
    const state = this.#messageState(messageId);
    if (state.completed) {
      if (delta?.type === "text_delta") this.#textConflict = true;
      return;
    }
    if (delta?.type === "text_delta" && typeof delta.text === "string") {
      if (delta.text.length === 0) return;
      state.text += delta.text;
      events.push({ type: "text.delta", messageId, delta: delta.text });
      return;
    }
    const text =
      delta?.type === "thinking_delta" && typeof delta.thinking === "string" ? delta.thinking : "";
    const signature =
      delta?.type === "signature_delta" && typeof delta.signature === "string"
        ? delta.signature
        : "";
    if (!start && !text && !signature) return;
    let thinking = state.thinking.get(index);
    if (!thinking) {
      thinking = {
        text: typeof start?.thinking === "string" ? start.thinking : "",
        signature: typeof start?.signature === "string" ? start.signature : "",
        streamed: false,
        stopped: false,
        matched: false,
        narrationPublished: false,
      };
      state.thinking.set(index, thinking);
    }
    if (thinking.stopped) return;
    thinking.signature += signature;
    if (text) {
      thinking.text += text;
      thinking.streamed = true;
      events.push({
        type: "reasoning.delta",
        messageId: `${messageId}:thinking:${index}`,
        delta: text,
      });
    }
  }

  #consumeAssistantMessage(message: Record<string, unknown>, events: ClaudeNativeEvent[]): void {
    const checkpointId = nativeUuid(message);
    const nativeMessageId = assistantNativeMessageId(message);
    const messageId =
      this.#activeRootStreamMessageId ?? nativeMessageId ?? checkpointId ?? this.#nextMessageId();
    const state = this.#messageState(messageId);
    const content = assistantContent(message) ?? [];
    for (const [index, block] of content.entries()) {
      if (!isRecord(block) || block.type !== "thinking") continue;
      const identity = `${checkpointId ?? nativeMessageId ?? messageId}:${index}`;
      if (this.#completedThinkingBlocks.has(identity)) continue;
      this.#completedThinkingBlocks.add(identity);
      // The SDK can send one Assistant record per block. Those wrappers only
      // carry index 0, so pair them with the next unmatched streamed block.
      const streamedIndex =
        content.length === 1
          ? [...state.thinking].find(([, thinking]) => !thinking.matched)?.[0]
          : index;
      const thinking = streamedIndex === undefined ? undefined : state.thinking.get(streamedIndex);
      const blockId = `${messageId}:thinking:${streamedIndex ?? index}`;
      if (thinking) {
        thinking.matched = true;
        this.#completeStreamedThinking(thinking, blockId, events);
      }
      const streamed = thinking?.text ?? "";
      const complete = typeof block.thinking === "string" ? block.thinking : "";
      this.#publishNarration(
        thinking,
        blockId,
        block.signature || thinking?.signature,
        complete.startsWith(streamed) ? complete : streamed,
        events,
      );
    }
    // A thinking-only record can precede more deltas with the same API message
    // ID. Publish its checkpoint without closing that stream to later blocks.
    const keepsStreaming =
      nativeMessageId !== null &&
      nativeMessageId === this.#activeRootStreamMessageId &&
      content.length === 1 &&
      isRecord(content[0]) &&
      content[0].type === "thinking";
    if (keepsStreaming && checkpointId && this.#publishedCheckpointIds.has(checkpointId)) return;
    if (!keepsStreaming) {
      for (const [index, thinking] of state.thinking) {
        this.#completeStreamedThinking(thinking, `${messageId}:thinking:${index}`, events);
      }
    }
    if (state.completed) {
      // Non-streaming Claude can split one request into several records that share
      // `message.id`. A later record with its own UUID carries new text, so append it
      // and publish that record as its own checkpoint instead of dropping it.
      const splitText =
        checkpointId && !this.#publishedCheckpointIds.has(checkpointId)
          ? assistantText(message)
          : null;
      if (checkpointId && splitText) {
        this.#publishedCheckpointIds.add(checkpointId);
        state.text += splitText;
        events.push({ type: "text.delta", messageId, delta: splitText });
        this.#consumeToolUseBlocks(message, events, true);
        if (!this.#protocolConflict && !this.#textConflict) {
          const usage = state.usagePublished
            ? undefined
            : assistantRequestUsage(message, this.#provider);
          if (usage) state.usagePublished = true;
          events.push({
            type: "message.completed",
            messageId,
            checkpointId,
            ...(usage ? { lastRequestUsage: usage } : {}),
          });
        }
        return;
      }
      this.#consumeToolUseBlocks(message, events, true);
      const usage = assistantRequestUsage(message, this.#provider);
      if (usage && !state.usagePublished) {
        state.usagePublished = true;
        events.push({
          type: "message.completed",
          messageId,
          ...(checkpointId ? { checkpointId } : {}),
          lastRequestUsage: usage,
        });
      }
      return;
    }

    const completeText = assistantText(message);
    if (completeText !== null && completeText.length > 0) {
      if (completeText.startsWith(state.text)) {
        const suffix = completeText.slice(state.text.length);
        if (suffix.length > 0) {
          state.text += suffix;
          events.push({ type: "text.delta", messageId, delta: suffix });
        }
      } else if (completeText !== state.text) {
        this.#textConflict = true;
      }
    }

    this.#consumeToolUseBlocks(message, events, false);

    if (!this.#protocolConflict && !this.#textConflict) {
      const usage = state.usagePublished
        ? undefined
        : assistantRequestUsage(message, this.#provider);
      if (usage) state.usagePublished = true;
      events.push({
        type: "message.completed",
        messageId,
        ...(checkpointId ? { checkpointId } : {}),
        ...(usage ? { lastRequestUsage: usage } : {}),
      });
    }
    if (checkpointId) this.#publishedCheckpointIds.add(checkpointId);
    if (keepsStreaming) return;
    state.completed = true;
    if (this.#activeRootStreamMessageId === messageId) this.#activeRootStreamMessageId = null;
  }

  #completeStreamedThinking(
    thinking: ThinkingBlockState,
    messageId: string,
    events: ClaudeNativeEvent[],
  ): void {
    if (thinking.stopped) return;
    thinking.stopped = true;
    if (thinking.streamed) events.push({ type: "reasoning.completed", messageId });
  }

  #publishNarration(
    thinking: ThinkingBlockState | undefined,
    messageId: string,
    signature: unknown,
    text: string,
    events: ClaudeNativeEvent[],
  ): void {
    if (!text || thinking?.narrationPublished || !isClaudeNarrationSignature(signature)) return;
    if (thinking) thinking.narrationPublished = true;
    events.push({
      type: "narration.completed",
      messageId,
      text,
      ...(thinking?.streamed ? {} : { completeOnly: true }),
    });
  }

  #consumeToolUseBlocks(
    message: Record<string, unknown>,
    events: ClaudeNativeEvent[],
    ignoreKnownIds: boolean,
  ): void {
    for (const block of assistantContent(message) ?? []) {
      if (!isRecord(block) || block.type !== "tool_use") continue;
      const argumentsResult = jsonValueSchema.safeParse(block.input);
      if (
        typeof block.id !== "string" ||
        block.id.length === 0 ||
        typeof block.name !== "string" ||
        block.name.length === 0 ||
        !argumentsResult.success
      ) {
        this.#protocolConflict = true;
        continue;
      }
      if (this.#tools.has(block.id) || this.#completedToolIds.has(block.id)) {
        if (!ignoreKnownIds) this.#protocolConflict = true;
        continue;
      }
      const subagent = isClaudeSubagentToolUse(block.name, argumentsResult.data);
      const workflow = block.name === CLAUDE_WORKFLOW_TOOL;
      const spawnName =
        subagent && block.name !== "SendMessage" && isRecord(argumentsResult.data)
          ? boundedString(argumentsResult.data.name, SUBAGENT_DESCRIPTION_LIMIT)
          : undefined;
      this.#tools.set(block.id, {
        name: block.name,
        subagent,
        workflow,
        ...(spawnName ? { spawnName } : {}),
      });
      if (workflow) {
        const name = isRecord(argumentsResult.data)
          ? boundedString(argumentsResult.data.name, SUBAGENT_DESCRIPTION_LIMIT)
          : undefined;
        events.push({ type: "workflow.started", callId: block.id, ...(name ? { name } : {}) });
      } else if (subagent) {
        const prompt = subagentPrompt(argumentsResult.data);
        const role = subagentRole(argumentsResult.data);
        const target = targetedSubagentId(argumentsResult.data);
        const agentId =
          block.name === "SendMessage" && target
            ? (this.#subagentIdsByName.get(target) ?? target)
            : target;
        events.push({
          type: "subagent.started",
          ...subagentConfiguration(argumentsResult.data),
          callId: block.id,
          operation: block.name === "SendMessage" ? "send" : "spawn",
          description: subagentDescription(argumentsResult.data, block.name),
          ...(prompt ? { prompt } : {}),
          ...(role ? { role } : {}),
          background: block.name === "SendMessage" || subagentBackground(argumentsResult.data),
          ...(agentId ? { nativeSubagentId: agentId } : {}),
        });
      } else {
        events.push({
          type: "tool.started",
          callId: block.id,
          toolName: block.name,
          arguments: argumentsResult.data,
        });
      }
    }
  }

  #consumeToolProgress(message: Record<string, unknown>, events: ClaudeNativeEvent[]): void {
    const callId = message.tool_use_id;
    const elapsedSeconds = message.elapsed_time_seconds;
    if (
      typeof callId !== "string" ||
      this.#tools.get(callId)?.subagent !== false ||
      this.#tools.get(callId)?.workflow !== false ||
      typeof elapsedSeconds !== "number" ||
      !Number.isFinite(elapsedSeconds) ||
      elapsedSeconds < 0
    ) {
      return;
    }
    events.push({ type: "tool.progress", callId, elapsedMs: Math.round(elapsedSeconds * 1_000) });
  }

  #consumeTaskNotification(message: Record<string, unknown>, events: ClaudeNativeEvent[]): void {
    const settled = parseClaudeTaskNotification(message);
    if (settled) events.push(settled);
  }

  #consumeToolResults(
    message: Record<string, unknown>,
    events: ClaudeNativeEvent[],
    ignoreUnknown: boolean,
  ): void {
    if (!isRecord(message.message) || !Array.isArray(message.message.content)) return;
    const resultBlocks = message.message.content.filter(
      (block): block is Record<string, unknown> => isRecord(block) && block.type === "tool_result",
    );
    if (resultBlocks.length === 0) return;
    if (resultBlocks.length > 1 && message.tool_use_result !== undefined) {
      this.#protocolConflict = true;
    }
    for (const block of resultBlocks) {
      const callId = block.tool_use_id;
      if (typeof callId !== "string" || callId.length === 0) {
        this.#protocolConflict = true;
        continue;
      }
      const tool = this.#tools.get(callId);
      if (!tool || this.#completedToolIds.has(callId)) {
        if (!ignoreUnknown) this.#protocolConflict = true;
        continue;
      }
      if (block.is_error !== undefined && typeof block.is_error !== "boolean") {
        this.#protocolConflict = true;
        continue;
      }
      this.#tools.delete(callId);
      this.#completedToolIds.add(callId);
      const isError = block.is_error === true;
      const nativeResult =
        resultBlocks.length === 1 ? (message.tool_use_result ?? message.toolUseResult) : undefined;
      const outputText = resultText(block.content, nativeResult);
      const structuredResult = isClaudeTaskTool(tool.name)
        ? jsonValueSchema.safeParse(nativeResult)
        : null;
      if (tool.workflow) {
        const status = isRecord(nativeResult) ? nativeResult.status : undefined;
        const taskId = isRecord(nativeResult)
          ? boundedString(nativeResult.taskId, SUBAGENT_DESCRIPTION_LIMIT)
          : undefined;
        const resultSummary = boundedString(outputText, SUBAGENT_SUMMARY_LIMIT);
        events.push({
          type: "workflow.launched",
          callId,
          isError,
          background: !isError && (status === "async_launched" || status === "remote_launched"),
          ...(taskId ? { taskId } : {}),
          ...(resultSummary ? { resultSummary } : {}),
        });
        continue;
      }
      if (tool.subagent) {
        const resultSummary = boundedString(outputText, SUBAGENT_SUMMARY_LIMIT);
        const send = tool.name === "SendMessage";
        const result =
          send && !isRecord(nativeResult) ? sendResultFromText(outputText) : nativeResult;
        const failed = isError || (send && claudeSendMessageFailed(result, outputText));
        const agentId = nativeSubagentId(result, outputText);
        if (!failed) {
          if (tool.spawnName && agentId) this.#subagentIdsByName.set(tool.spawnName, agentId);
          if (send && isRecord(result) && isRecord(result.pin)) {
            const name = boundedString(result.pin.name, SUBAGENT_DESCRIPTION_LIMIT);
            const id = boundedString(result.pin.id, SUBAGENT_DESCRIPTION_LIMIT);
            if (name && id) this.#subagentIdsByName.set(name, id);
          }
        }
        const crossSessionPeer =
          send && !failed && !agentId && claudeSendMessageTargetsPeerSession(result, outputText);
        const continuesInBackground = crossSessionPeer
          ? false
          : subagentContinuesInBackground(nativeResult, outputText)
            ? true
            : undefined;
        events.push({
          type: "subagent.completed",
          callId,
          isError: failed,
          ...(continuesInBackground !== undefined ? { continuesInBackground } : {}),
          ...(agentId ? { nativeSubagentId: agentId } : {}),
          ...(resultSummary ? { resultSummary } : {}),
        });
        continue;
      }
      const failed =
        isError ||
        (tool.name === "SendMessage" && claudeSendMessageFailed(nativeResult, outputText));
      const fileChange = failed ? null : parseClaudeNativeFileChange(tool.name, nativeResult);
      const backgroundTaskId =
        tool.name === "Bash" &&
        !failed &&
        isRecord(nativeResult) &&
        typeof nativeResult.backgroundTaskId === "string" &&
        nativeResult.backgroundTaskId.length > 0
          ? nativeResult.backgroundTaskId
          : undefined;
      const outputFile =
        backgroundTaskId !== undefined
          ? BACKGROUND_OUTPUT_FILE_PATTERN.exec(outputText ?? "")?.[1]
          : undefined;
      const backgroundOutputFile =
        typeof outputFile === "string" && outputFile.length > 0 ? outputFile : undefined;
      events.push({
        type: "tool.completed",
        callId,
        toolName: tool.name,
        ...(outputText ? { outputText } : {}),
        ...(structuredResult?.success ? { structuredResult: structuredResult.data } : {}),
        isError: failed,
        ...(fileChange ? { fileChange } : {}),
        ...(backgroundTaskId ? { backgroundTaskId } : {}),
        ...(backgroundOutputFile ? { backgroundOutputFile } : {}),
      });
    }
  }

  #messageState(messageId: string): AssistantMessageState {
    const existing = this.#messages.get(messageId);
    if (existing) return existing;
    const created: AssistantMessageState = {
      completed: false,
      thinking: new Map(),
      text: "",
      usagePublished: false,
    };
    this.#messages.set(messageId, created);
    return created;
  }

  #nextMessageId(): string {
    this.#messageOrdinal += 1;
    return `claude-assistant-${this.#messageOrdinal}`;
  }
}
