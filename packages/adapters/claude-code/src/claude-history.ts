import type {
  HistoricalTurnOutcome,
  HostItemSnapshot,
  HostItemOutcome,
  HostThreadSnapshot,
} from "@codexhost/harness-adapter";
import {
  harnessIdSchema,
  hostItemIdSchema,
  jsonValueSchema,
  nativeCheckpointRefSchema,
  nativeTurnRefSchema,
  type HarnessId,
  type JsonValue,
  type HostItemId,
} from "@codexhost/shared-contracts";

import {
  ClaudeNativeTurnAccumulator,
  claudeSendMessageFailed,
  isClaudeSubagentToolUse,
} from "./native-message.js";
import { ClaudeBackgroundOccupancy } from "./background-occupancy.js";
import { claudeToolItem, type ClaudeToolItem } from "./claude-tool-item.js";
import { claudeTranscriptItemId } from "./item-identity.js";
import { readClaudeQueuedCommand } from "./claude-queued-command.js";
import { isClaudeNarrationSignature } from "./thinking-signature.js";
import { ClaudeTaskTracker, isClaudeTaskTool } from "./task-tracker.js";

interface ClaudeHistoryRecord {
  uuid: string;
  message: Record<string, unknown>;
  timestampMs?: number;
  failed: boolean;
  /** A Subagent transcript record; live, its tools never reach the Tool lifecycle. */
  nested: boolean;
  syntheticUser: boolean;
  interrupted: boolean;
  startsTurn: boolean;
  forkSourceUuid?: string;
  /** Native structured Tool results by call ID, as the live Tool lifecycle receives them. */
  structuredResults?: Map<string, JsonValue>;
}

type ClaudeHistoryMessage = ClaudeHistoryRecord &
  (
    | { type: "user" | "assistant" }
    | { type: "steering"; sourceUuid: string; message: { role: "user"; content: string } }
  );

const claudeCodeHarnessId: HarnessId = harnessIdSchema.parse("claude-code");
// Claude Code 2.1.x streams multi-block messages with block-index UUID suffixes
// (`<prefix>-00000000000N`) while persisting the original message UUID to `.jsonl`.
const CLAUDE_BLOCK_SPLIT_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-0{8}[0-9a-f]{4}$/iu;

export function matchesClaudeCheckpointId(persistedId: string, expectedId: string): boolean {
  if (persistedId === expectedId) return true;
  if (!CLAUDE_BLOCK_SPLIT_UUID_PATTERN.test(expectedId)) return false;
  return (
    persistedId.length === 36 &&
    persistedId.slice(0, 24).toLowerCase() === expectedId.slice(0, 24).toLowerCase()
  );
}

export function isPersistedClaudeMessageId(
  expectedId: string,
  persistedIds: ReadonlySet<string>,
): boolean {
  if (persistedIds.has(expectedId)) return true;
  if (!CLAUDE_BLOCK_SPLIT_UUID_PATTERN.test(expectedId)) return false;
  for (const id of persistedIds) {
    if (matchesClaudeCheckpointId(id, expectedId)) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : undefined;
  }
  return undefined;
}

function turnTimestampRange(
  messages: readonly { timestampMs?: number }[],
): { startedAtMs: number; completedAtMs: number } | undefined {
  let startedAtMs: number | undefined;
  let completedAtMs: number | undefined;
  for (const entry of messages) {
    if (entry.timestampMs === undefined) continue;
    startedAtMs ??= entry.timestampMs;
    completedAtMs = Math.max(startedAtMs, entry.timestampMs);
  }
  return startedAtMs !== undefined && completedAtMs !== undefined
    ? { startedAtMs, completedAtMs }
    : undefined;
}

function textParts(value: unknown): string[] {
  if (typeof value === "string") return value.length > 0 ? [value] : [];
  if (!Array.isArray(value)) return [];
  return value.flatMap((part) =>
    isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
  );
}

const localCommandRecordPattern = /^\s*<(local-command-(?:stdout|caveat))>[\s\S]*<\/\1>\s*$/u;
const taskNotificationRecordPattern = /^\s*<task-notification>[\s\S]*<\/task-notification>\s*$/u;
const commandEnvelopePattern = /^\s*(?:<(command-(?:message|name|args))>[\s\S]*?<\/\1>\s*)+$/u;
const controlCommandNamePattern = /<command-name>\s*\/(?:model|compact)\s*<\/command-name>/u;
const recapCommandNamePattern = /<command-name>\s*\/recap\s*<\/command-name>/u;
const initCommandNamePattern = /<command-name>\s*\/init\s*<\/command-name>/u;
const localCommandStdoutPattern =
  /^\s*<local-command-stdout>([\s\S]*)<\/local-command-stdout>\s*$/u;

function isLocalCommandRecord(text: string): boolean {
  return localCommandRecordPattern.test(text);
}

function isTaskNotificationRecord(text: string): boolean {
  return taskNotificationRecordPattern.test(text);
}

function isControlCommandEnvelope(text: string): boolean {
  return commandEnvelopePattern.test(text) && controlCommandNamePattern.test(text);
}

function isNamedCommandEnvelope(text: string, namePattern: RegExp): boolean {
  return commandEnvelopePattern.test(text) && namePattern.test(text);
}

function displayedUserText(text: string): string {
  if (isNamedCommandEnvelope(text, initCommandNamePattern)) return "/init";
  if (isNamedCommandEnvelope(text, recapCommandNamePattern)) return "/recap";
  return text;
}

const WORKFLOW_TASK_FRAME = "[Workflow harness \u2014 computed task]";
const WORKFLOW_TASK_MARKER = "The computed task text follows:\n";
const WORKFLOW_REQUEST_FRAME = "[Workflow harness \u2014 user request]";

/**
 * A Workflow agent receives its computed task inside a native frame that indents every
 * line. Show the task itself; keep the native text when the frame is not recognized.
 */
function workflowTaskText(text: string): string {
  if (!text.startsWith(WORKFLOW_TASK_FRAME)) return text;
  const marker = text.indexOf(WORKFLOW_TASK_MARKER);
  if (marker < 0) return text;
  const lines = text.slice(marker + WORKFLOW_TASK_MARKER.length).split("\n");
  if (!lines.every((line) => line.trim().length === 0 || line.startsWith("  "))) return text;
  const task = lines
    .map((line) => line.slice(2))
    .join("\n")
    .trim();
  return task.length > 0 ? task : text;
}

function localCommandStdoutText(text: string): string | null {
  const match = localCommandStdoutPattern.exec(text);
  if (!match) return null;
  return match[1] ?? "";
}

function isTaskNotificationOrigin(value: Record<string, unknown>): boolean {
  return isRecord(value.origin) && value.origin.kind === "task-notification";
}

function visibleUserTextParts(message: ClaudeHistoryMessage): string[] {
  if (message.type !== "user" || message.syntheticUser) return [];
  const parts = textParts(message.message.content);
  if (parts.some(isControlCommandEnvelope)) return [];
  return parts.filter((part) => !isLocalCommandRecord(part) && !isTaskNotificationRecord(part));
}

function hasRootToolResult(message: ClaudeHistoryMessage): boolean {
  if (message.type !== "user" || message.nested || !Array.isArray(message.message.content)) {
    return false;
  }
  return message.message.content.some((block) => isRecord(block) && block.type === "tool_result");
}

function isInterruptionRecord(
  value: Record<string, unknown>,
  turnPromptIds: ReadonlySet<string>,
): boolean {
  if (
    value.type !== "user" ||
    typeof value.promptId !== "string" ||
    !turnPromptIds.has(value.promptId) ||
    value.promptSource !== undefined ||
    !isRecord(value.message)
  )
    return false;
  const content = value.message.content;
  if (!Array.isArray(content) || content.length !== 1) return false;
  const part: unknown = content[0];
  return (
    isRecord(part) &&
    part.type === "text" &&
    (part.text === "[Request interrupted by user]" ||
      part.text === "[Request interrupted by user for tool use]")
  );
}

function conversationMessages(values: unknown[], sessionId: string): ClaudeHistoryMessage[] {
  const messages: ClaudeHistoryMessage[] = [];
  const ids = new Set<string>();
  const turnPromptIds = new Set<string>();
  const occupancy = new ClaudeBackgroundOccupancy();
  const subagentIdsByName = new Map<string, string>();
  let accumulator = new ClaudeNativeTurnAccumulator({ subagentIdsByName });
  const sends = new Map<string, string | undefined>();
  let pendingNotification = false;
  for (const value of values) {
    if (!isRecord(value)) throw new Error("Claude history contains a malformed message");
    if (value.type === "system") continue;
    if (value.type === "attachment") {
      const queued = readClaudeQueuedCommand(value, sessionId);
      if (!queued) continue;
      if (ids.has(queued.uuid)) throw new Error("Claude history contains duplicate message IDs");
      ids.add(queued.uuid);
      messages.push({
        type: "steering",
        uuid: queued.uuid,
        sourceUuid: queued.sourceUuid,
        message: { role: "user", content: queued.prompt },
        failed: false,
        nested: false,
        syntheticUser: false,
        interrupted: false,
        startsTurn: false,
      });
      continue;
    }
    if (
      (value.type !== "user" && value.type !== "assistant") ||
      typeof value.uuid !== "string" ||
      value.uuid.length === 0 ||
      value.session_id !== sessionId ||
      !isRecord(value.message) ||
      value.message.role !== value.type
    ) {
      throw new Error("Claude history contains an invalid message identity");
    }
    if (ids.has(value.uuid)) throw new Error("Claude history contains duplicate message IDs");
    ids.add(value.uuid);
    // A native interruption reuses the promptId of the record that started the Turn
    // or of a notification merged into it.
    const interrupted = isInterruptionRecord(value, turnPromptIds);
    const timestampMs =
      parseTimestampMs(value.timestamp) ?? parseTimestampMs(value.message.timestamp);
    const message: ClaudeHistoryMessage = {
      type: value.type,
      uuid: value.uuid,
      message: value.message,
      ...(timestampMs !== undefined ? { timestampMs } : {}),
      // Failure metadata belongs to the outer SDK/transcript record, not its Message.
      failed:
        value.type === "assistant" &&
        (typeof value.error === "string" || value.isApiErrorMessage === true),
      nested: typeof value.parent_tool_use_id === "string" && value.parent_tool_use_id.length > 0,
      interrupted,
      startsTurn: false,
      ...(isRecord(value.forkedFrom) && typeof value.forkedFrom.messageUuid === "string"
        ? { forkSourceUuid: value.forkedFrom.messageUuid }
        : {}),
      syntheticUser:
        value.type === "user" &&
        (interrupted ||
          value.isSynthetic === true ||
          value.isMeta === true ||
          value.isCompactSummary === true ||
          value.isVisibleInTranscriptOnly === true ||
          isTaskNotificationOrigin(value) ||
          (value.toolUseResult !== undefined && value.toolUseResult !== null)),
    };
    const notification =
      message.type === "user" &&
      !message.nested &&
      (isTaskNotificationOrigin(value) ||
        textParts(message.message.content).some(isTaskNotificationRecord));
    message.startsTurn =
      isHumanUser(message) || (notification && !occupancy.unsettled && !pendingNotification);
    if (message.startsTurn) {
      turnPromptIds.clear();
      occupancy.clear();
      sends.clear();
      accumulator = new ClaudeNativeTurnAccumulator({ subagentIdsByName });
    }
    if (
      (message.startsTurn || notification) &&
      typeof value.promptId === "string" &&
      value.promptId.length > 0
    ) {
      turnPromptIds.add(value.promptId);
    }
    for (const event of accumulator.consume(value).events) {
      if (event.type === "subagent.started") {
        if (event.operation === "send") {
          sends.set(event.callId, event.nativeSubagentId);
        } else if (event.background) occupancy.occupySpawn(event.callId, event.nativeSubagentId);
      } else if (event.type === "subagent.completed") {
        if (sends.has(event.callId)) {
          const agentId = event.nativeSubagentId ?? sends.get(event.callId);
          if (!event.isError && event.continuesInBackground !== false && agentId) {
            occupancy.occupyAgent(agentId);
          }
          sends.delete(event.callId);
        } else if (!event.isError && event.continuesInBackground) {
          occupancy.occupySpawn(event.callId, event.nativeSubagentId);
        } else occupancy.release(event.callId, event.nativeSubagentId);
      } else if (event.type === "workflow.launched" && event.background && !event.isError) {
        occupancy.occupySpawn(event.callId, event.taskId);
      } else if (event.type === "subagent.settled") {
        occupancy.notify(event.callId, event.nativeSubagentId);
      } else if (event.type === "tool.completed" && event.structuredResult !== undefined) {
        (message.structuredResults ??= new Map()).set(event.callId, event.structuredResult);
      }
    }
    if (notification) pendingNotification = true;
    if (message.type === "assistant" && !message.nested) {
      pendingNotification = false;
      // Result frames are not persisted. A terminal Root message ends the
      // notified tasks' continuation; still-running tasks retain occupancy.
      if (
        ["end_turn", "stop_sequence", "max_tokens"].includes(String(message.message.stop_reason))
      ) {
        occupancy.releaseContinuations();
      }
    }
    if (interrupted) {
      pendingNotification = false;
      occupancy.clear();
    }
    messages.push(message);
  }
  // An ordinary user record for the SDK input owns its native Turn boundary,
  // including when the user record has a new UUID after a native Fork.
  const userIds = new Set(
    messages.flatMap((message) =>
      isHumanUser(message)
        ? [message.uuid, ...(message.forkSourceUuid ? [message.forkSourceUuid] : [])]
        : [],
    ),
  );
  const delivered = new Map<string, string>();
  return messages.filter((message) => {
    if (message.type !== "steering") return true;
    const id = message.sourceUuid;
    if (userIds.has(id)) return false;
    const prompt = message.message.content;
    const previous = delivered.get(id);
    if (previous !== undefined && previous !== prompt)
      throw new Error("Claude queued input UUID refers to different prompts");
    delivered.set(id, prompt);
    return previous === undefined;
  });
}

function isHumanUser(message: ClaudeHistoryMessage): boolean {
  return visibleUserTextParts(message).length > 0;
}

/**
 * Ultracode relays the user request that triggered a Workflow ahead of the agent's computed
 * task. The parent Thread already shows that request, so the agent's Thread starts at the task.
 */
function isWorkflowRequestRelay(
  message: ClaudeHistoryMessage,
  next: ClaudeHistoryMessage | undefined,
): boolean {
  const parts = visibleUserTextParts(message);
  if (parts.length === 0 || !parts.every((part) => part.startsWith(WORKFLOW_REQUEST_FRAME))) {
    return false;
  }
  return (
    next !== undefined &&
    visibleUserTextParts(next).some((part) => part.startsWith(WORKFLOW_TASK_FRAME))
  );
}

function turnOutcome(messages: ClaudeHistoryMessage[]): HistoricalTurnOutcome {
  if (messages.some(({ interrupted }) => interrupted))
    return { status: "cancelled", reason: "Cancelled by user" };
  const assistants = messages.filter(({ type }) => type === "assistant");
  const failed = assistants.some(({ failed, nested }) => failed && !nested);
  if (failed) {
    return {
      status: "failed",
      error: {
        code: "nativeFailure",
        message: "Claude Assistant failed",
        retryable: false,
      },
    };
  }
  const final = assistants.at(-1);
  if (!final) return { status: "unknown", reason: "Claude history has no Assistant terminal" };
  const finalRootAssistantIndex = messages.findLastIndex(
    (message) => message.type === "assistant" && !message.nested,
  );
  const terminalRootAssistant =
    finalRootAssistantIndex > messages.findLastIndex(({ type }) => type === "steering") &&
    finalRootAssistantIndex > messages.findLastIndex(hasRootToolResult) &&
    ["end_turn", "stop_sequence"].includes(
      String(messages[finalRootAssistantIndex]?.message.stop_reason),
    );
  if (!terminalRootAssistant)
    return {
      status: "unknown",
      reason: "Claude history does not include complete Result terminal evidence",
    };
  return { status: "succeeded" };
}

function itemOutcome(outcome: HistoricalTurnOutcome): HostItemOutcome {
  if (outcome.status === "failed") return { status: "failed", error: outcome.error };
  if (outcome.status === "cancelled") {
    return {
      status: "cancelled",
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    };
  }
  return { status: "succeeded" };
}

function isCheckpointCandidate(message: ClaudeHistoryMessage): boolean {
  return (
    !message.nested &&
    (message.type === "assistant" || message.interrupted || hasRootToolResult(message))
  );
}

export function mapClaudeSnapshot(
  values: unknown[],
  sessionId: string,
  mcpServers?: readonly string[],
  tasks = new ClaudeTaskTracker(),
): HostThreadSnapshot {
  return mapClaudeSnapshotWithCheckpointIds(values, sessionId, mcpServers, tasks).snapshot;
}

/**
 * Maps native history and also lists, per Turn, every root record UUID that a live
 * `message.completed` could have published as that Turn's checkpoint. The persisted Turn
 * checkpoint is the last of them, so callers holding an earlier live checkpoint can still
 * locate the Turn it belongs to.
 */
export function mapClaudeSnapshotWithCheckpointIds(
  values: unknown[],
  sessionId: string,
  mcpServers?: readonly string[],
  tasks = new ClaudeTaskTracker(),
): { snapshot: HostThreadSnapshot; turnCheckpointIds: string[][] } {
  const messages = conversationMessages(values, sessionId);
  const turns: HostThreadSnapshot["turns"] = [];
  const turnCheckpointIds: string[][] = [];
  for (let index = 0; index < messages.length;) {
    const user = messages[index];
    if (!user || !user.startsTurn) {
      if (user?.type === "steering")
        throw new Error("Claude queued input has no native Turn anchor");
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < messages.length && !messages[end]?.startsTurn) end += 1;
    const turnMessages = messages.slice(index, end);
    const outcome = turnOutcome(turnMessages);
    const results = toolResultBlocks(turnMessages);
    const structuredResults = new Map(
      turnMessages.flatMap(({ structuredResults }) => [...(structuredResults ?? [])]),
    );
    const checkpointIndex = turnMessages.findLastIndex(isCheckpointCandidate);
    const lastSteering = turnMessages.findLastIndex(({ type }) => type === "steering");
    // A checkpoint before the latest delivered input cannot retain the displayed prefix.
    const checkpointMessage =
      checkpointIndex > lastSteering ? turnMessages[checkpointIndex] : undefined;
    let agentMessageOrdinal = 0;
    let reasoningOrdinal = 0;
    // Tool Items count only what live reaches the Tool lifecycle: root, non-Subagent
    // blocks. Every such block consumes an ordinal so identities stay aligned.
    let toolOrdinal = 0;
    turnCheckpointIds.push(
      turnMessages.filter(isCheckpointCandidate).map((message) => message.uuid),
    );
    const timing = turnTimestampRange(turnMessages);
    turns.push({
      nativeTurnRef: nativeTurnRefSchema.parse({
        harnessId: claudeCodeHarnessId,
        nativeSessionId: sessionId,
        nativeTurnKey: user.uuid,
        formatVersion: 1,
      }),
      ...(timing ? timing : {}),
      ...(checkpointMessage
        ? {
            checkpoint: nativeCheckpointRefSchema.parse({
              harnessId: claudeCodeHarnessId,
              nativeSessionId: sessionId,
              checkpointId: checkpointMessage.uuid,
              formatVersion: 1,
            }),
          }
        : {}),
      input: visibleUserTextParts(user).map((text) => ({
        type: "text",
        text: displayedUserText(text),
      })),
      items: turnMessages.flatMap<HostItemSnapshot>((message) => {
        if (message.type === "steering") {
          return [
            {
              item: {
                type: "userMessage",
                itemId: hostItemIdSchema.parse(message.uuid),
                input: [{ type: "text", text: message.message.content }],
              },
              outcome: { status: "succeeded" },
            },
          ];
        }
        if (message.type === "user") {
          const recapOutput = visibleUserTextParts(user).some((text) =>
            isNamedCommandEnvelope(text, recapCommandNamePattern),
          )
            ? textParts(message.message.content)
                .map(localCommandStdoutText)
                .find((text) => text !== null && text.length > 0)
            : undefined;
          if (!recapOutput) return [];
          return [
            {
              item: {
                type: "agentMessage" as const,
                itemId: claudeTranscriptItemId(
                  user.uuid,
                  "agentMessage",
                  (agentMessageOrdinal += 1),
                ),
                text: recapOutput,
              },
              outcome: itemOutcome(outcome),
            },
          ];
        }
        if (message.type !== "assistant") return [];
        const assistantOutcome: HostItemOutcome =
          outcome.status === "failed" && (!message.failed || message.nested)
            ? { status: "succeeded" }
            : itemOutcome(outcome);
        const content = message.message.content;
        const text = textParts(content).join("");
        if (!Array.isArray(content)) {
          return text.length > 0
            ? [
                {
                  item: {
                    type: "agentMessage" as const,
                    itemId: claudeTranscriptItemId(
                      user.uuid,
                      "agentMessage",
                      (agentMessageOrdinal += 1),
                    ),
                    text,
                  },
                  outcome: assistantOutcome,
                },
              ]
            : [];
        }
        const items: HostThreadSnapshot["turns"][number]["items"] = [];
        let projectedText = false;
        for (const [blockIndex, block] of content.entries()) {
          if (!isRecord(block)) continue;
          if (block.type === "thinking" && typeof block.thinking === "string") {
            if (block.thinking.length === 0) continue;
            // Narration occupies a live thinking ordinal even though history maps it
            // only to commentary. Reserve that slot for stable later Reasoning IDs.
            reasoningOrdinal += 1;
            if (isClaudeNarrationSignature(block.signature)) {
              items.push({
                item: {
                  type: "agentMessage",
                  itemId: claudeTranscriptItemId(
                    user.uuid,
                    "agentMessage",
                    (agentMessageOrdinal += 1),
                  ),
                  text: block.thinking,
                  phase: "commentary",
                },
                outcome: assistantOutcome,
              });
            } else {
              items.push({
                item: {
                  type: "reasoning" as const,
                  itemId: claudeTranscriptItemId(user.uuid, "reasoning", reasoningOrdinal),
                  text: block.thinking,
                },
                outcome: assistantOutcome,
              });
            }
            continue;
          }
          if (block.type === "text" && !projectedText && text.length > 0) {
            items.push({
              item: {
                type: "agentMessage" as const,
                itemId: claudeTranscriptItemId(
                  user.uuid,
                  "agentMessage",
                  (agentMessageOrdinal += 1),
                ),
                text,
              },
              outcome: assistantOutcome,
            });
            projectedText = true;
            continue;
          }
          if (
            block.type !== "tool_use" ||
            typeof block.id !== "string" ||
            typeof block.name !== "string"
          ) {
            continue;
          }
          const toolItem =
            !message.nested && !isClaudeSubagentToolUse(block.name, block.input)
              ? (toolOrdinal += 1)
              : null;
          const result = results.get(block.id);
          if (!result) continue;
          const output = toolResultOutput(result);
          const failed =
            result.is_error === true ||
            (block.name === "SendMessage" && claudeSendMessageFailed(undefined, output));
          const toolOutcome: HostItemOutcome = failed
            ? {
                status: "failed",
                error: {
                  code: "nativeFailure",
                  message: `${block.name} failed`,
                  retryable: false,
                },
              }
            : { status: "succeeded" };
          const itemId =
            toolItem !== null
              ? claudeTranscriptItemId(user.uuid, "tool", toolItem)
              : hostItemIdSchema.parse(`claude-item-v1-${message.uuid}-tool-${blockIndex}`);
          if (
            block.name === "Bash" &&
            isRecord(block.input) &&
            typeof block.input.command === "string"
          ) {
            items.push({
              item: {
                type: "commandExecution",
                itemId,
                command: block.input.command,
                ...(output ? { output } : {}),
              },
              outcome: toolOutcome,
            });
            continue;
          }
          const argumentsResult = jsonValueSchema.safeParse(block.input);
          const outputContent = output
            ? { output: { content: [{ type: "text" as const, text: output }] } }
            : {};
          if (toolItem !== null && isClaudeTaskTool(block.name)) {
            const todos =
              !failed && argumentsResult.success
                ? tasks.apply(block.name, argumentsResult.data, structuredResults.get(block.id))
                : null;
            items.push({
              item: {
                type: "toolExecution",
                itemId,
                toolName: "Todo",
                arguments: todos ?? {},
                ...outputContent,
              },
              outcome: toolOutcome,
            });
            continue;
          }
          items.push({
            item: historyToolItem(itemId, block.name, block.input, output, mcpServers),
            outcome: toolOutcome,
          });
        }
        return items;
      }),
      outcome,
    });
    index = end;
  }
  return { snapshot: { turns }, turnCheckpointIds };
}

function historyToolItem(
  itemId: HostItemId,
  toolName: string,
  input: unknown,
  output: string | undefined,
  mcpServers?: readonly string[],
): ClaudeToolItem {
  const argumentsResult = jsonValueSchema.safeParse(input);
  const item = claudeToolItem(
    itemId,
    toolName,
    argumentsResult.success ? argumentsResult.data : null,
    mcpServers,
  );
  return output ? { ...item, output: { content: [{ type: "text", text: output }] } } : item;
}

function toolResultBlocks(messages: ClaudeHistoryMessage[]): Map<string, Record<string, unknown>> {
  const results = new Map<string, Record<string, unknown>>();
  for (const message of messages) {
    if (message.type !== "user" || !Array.isArray(message.message.content)) continue;
    for (const block of message.message.content) {
      if (
        isRecord(block) &&
        block.type === "tool_result" &&
        typeof block.tool_use_id === "string"
      ) {
        results.set(block.tool_use_id, block);
      }
    }
  }
  return results;
}

function toolResultOutput(block: Record<string, unknown> | undefined): string | undefined {
  if (!block) return undefined;
  const text = textParts(block.content).join("");
  return text.length > 0 ? text : undefined;
}

function resultSubagentId(
  value: Record<string, unknown>,
  block: Record<string, unknown>,
): string | undefined {
  const nativeResult = value.tool_use_result;
  if (isRecord(nativeResult)) {
    const structured = nativeResult.agentId ?? nativeResult.agent_id ?? nativeResult.task_id;
    if (typeof structured === "string" && structured.length > 0) return structured;
  }
  const match = /agentId:\s*([A-Za-z0-9_-]+)/u.exec(textParts(block.content).join(""));
  return match?.[1];
}

function subagentPrompt(values: unknown[], nativeSubagentId: string): string | undefined {
  const toolUses = new Map<string, string>();
  for (const value of values) {
    if (!isRecord(value) || !isRecord(value.message) || !Array.isArray(value.message.content)) {
      continue;
    }
    for (const block of value.message.content) {
      if (!isRecord(block)) continue;
      if (
        block.type === "tool_use" &&
        typeof block.id === "string" &&
        (block.name === "Agent" || block.name === "Task") &&
        isRecord(block.input) &&
        typeof block.input.prompt === "string" &&
        block.input.prompt.length > 0
      ) {
        toolUses.set(block.id, block.input.prompt);
        continue;
      }
      if (block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
      if (resultSubagentId(value, block) === nativeSubagentId) {
        return toolUses.get(block.tool_use_id);
      }
    }
  }
  return undefined;
}

export function mapClaudeSubagentSnapshot(
  values: unknown[],
  parentSessionId: string,
  nativeSubagentId: string,
  parentValues: unknown[] = [],
): HostThreadSnapshot {
  const messages = conversationMessages(
    values.map((value) => (isRecord(value) ? { ...value, session_id: parentSessionId } : value)),
    parentSessionId,
  );
  const turns: HostThreadSnapshot["turns"] = [];
  for (let index = 0; index < messages.length;) {
    const first = messages[index];
    if (!first) break;
    const user = isHumanUser(first) ? first : null;
    if (!user && turns.length > 0) {
      index += 1;
      continue;
    }
    if (user && turns.length === 0 && isWorkflowRequestRelay(user, messages[index + 1])) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < messages.length && !isHumanUser(messages[end] as ClaudeHistoryMessage)) end += 1;
    const turnMessages = messages.slice(index, end);
    const results = toolResultBlocks(turnMessages);
    const outcome: HistoricalTurnOutcome = {
      status: "unknown",
      reason: "Claude Subagent history does not include complete Result terminal evidence",
    };
    const items: HostThreadSnapshot["turns"][number]["items"] = [];
    for (const message of turnMessages) {
      if (message.type !== "assistant") continue;
      const content = Array.isArray(message.message.content)
        ? message.message.content
        : [{ type: "text", text: message.message.content }];
      for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
        const block = content[blockIndex];
        if (!isRecord(block)) continue;
        const itemId = hostItemIdSchema.parse(
          `claude-subagent-item-v2-${nativeSubagentId}-${message.uuid}-${blockIndex}`,
        );
        if (block.type === "thinking" && typeof block.thinking === "string") {
          if (block.thinking.length > 0) {
            items.push({
              item: isClaudeNarrationSignature(block.signature)
                ? { type: "agentMessage", itemId, text: block.thinking, phase: "commentary" }
                : { type: "reasoning", itemId, text: block.thinking },
              outcome: itemOutcome(outcome),
            });
          }
          continue;
        }
        if (block.type === "text" && typeof block.text === "string") {
          if (block.text.length > 0) {
            items.push({
              item: { type: "agentMessage", itemId, text: block.text },
              outcome: itemOutcome(outcome),
            });
          }
          continue;
        }
        if (
          block.type !== "tool_use" ||
          typeof block.id !== "string" ||
          typeof block.name !== "string"
        ) {
          continue;
        }
        const result = results.get(block.id);
        if (!result) continue;
        const output = toolResultOutput(result);
        const failed = result.is_error === true;
        const toolOutcome: HostItemOutcome = failed
          ? {
              status: "failed",
              error: {
                code: "nativeFailure",
                message: `${block.name} failed`,
                retryable: false,
              },
            }
          : { status: "succeeded" };
        if (
          block.name === "Bash" &&
          isRecord(block.input) &&
          typeof block.input.command === "string"
        ) {
          items.push({
            item: {
              type: "commandExecution",
              itemId,
              command: block.input.command,
              ...(output ? { output } : {}),
              exitCode: result ? (failed ? 1 : 0) : null,
            },
            outcome: toolOutcome,
          });
          continue;
        }
        items.push({
          item: historyToolItem(itemId, block.name, block.input, output),
          outcome: toolOutcome,
        });
      }
    }
    const checkpointMessage = turnMessages.findLast(({ type }) => type === "assistant");
    const timing = turnTimestampRange(turnMessages);
    turns.push({
      nativeTurnRef: nativeTurnRefSchema.parse({
        harnessId: claudeCodeHarnessId,
        nativeSessionId: parentSessionId,
        nativeTurnKey:
          turns.length === 0
            ? `subagent-${nativeSubagentId}-initial`
            : `subagent-turn-${user?.uuid ?? index}`,
        formatVersion: 1,
      }),
      ...(timing ? timing : {}),
      ...(checkpointMessage
        ? {
            checkpoint: nativeCheckpointRefSchema.parse({
              harnessId: claudeCodeHarnessId,
              nativeSessionId: parentSessionId,
              checkpointId: checkpointMessage.uuid,
              formatVersion: 1,
            }),
          }
        : {}),
      input: user
        ? visibleUserTextParts(user).map((text) => ({
            type: "text",
            text: turns.length === 0 ? workflowTaskText(text) : text,
          }))
        : turns.length === 0
          ? [subagentPrompt(parentValues, nativeSubagentId)]
              .filter((text): text is string => text !== undefined)
              .map((text) => ({ type: "text", text }))
          : [],
      items,
      outcome,
    });
    index = end;
  }
  // The SDK exposes the child Assistant's actual Model, but not its Thinking.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.type !== "assistant" || message.failed) continue;
    const model = message.message.model;
    if (
      typeof model === "string" &&
      /^[a-z0-9][a-z0-9._:/@-]{0,255}$/iu.test(model) &&
      !["auto", "default", "synthetic"].includes(model.toLowerCase())
    ) {
      return { turns, observedSubagentModel: model };
    }
  }
  return { turns };
}
