import type {
  HarnessError,
  HostApprovalInteraction,
  HostFileChange,
  HostItem,
  HostItemOutcome,
  HostItemSnapshot,
  HostItemUpdate,
  HostQuestionInteraction,
  HostTextInput,
  HostToolOutput,
  HostTurnSnapshot,
  HistoricalTurnOutcome,
  InteractionClosedEvent,
  ItemBackgroundStartedEvent,
  ItemCompletedEvent,
  ItemDetachedEvent,
  ItemStartedEvent,
  ItemUpdatedEvent,
  TurnCompletedEvent,
  TurnStartedEvent,
} from "@codexhost/harness-adapter";
import type {
  HostInteractionId,
  HostItemId,
  HostTurnId,
  JsonObject,
  JsonValue,
} from "@codexhost/shared-contracts";
import {
  desktopImageAttachmentPaths,
  REASONING_TRANSCRIPT_COMMAND,
} from "@codexhost/shared-contracts";
import { createTwoFilesPatch } from "diff";
import path from "node:path";
import { summarizeFileChanges } from "./file-change-summary.js";
import { isFileMutatingTool, projectFileOperations } from "./file-operation-projection.js";
import {
  IncrementalReasoningSummary,
  reasoningSummaryParts,
  type ReasoningSummaryOp,
} from "./reasoning-summary-parts.js";

import {
  projectCodexApprovalRequest,
  type CodexApprovalRequestProjection,
} from "./codex-approval.js";
import {
  projectCodexQuestionRequest,
  type CodexQuestionRequestProjection,
} from "./codex-question.js";
import { inferredFinalAnswer } from "./final-answer-phase.js";
import { createAgentMedia, projectAgentMessageMedia } from "./codex-agent-media.js";

export type ProjectableHostEvent =
  | TurnStartedEvent
  | ItemStartedEvent
  | ItemUpdatedEvent
  | ItemCompletedEvent
  | ItemDetachedEvent
  | ItemBackgroundStartedEvent
  | InteractionClosedEvent
  | TurnCompletedEvent;

export interface CodexTurnProjection {
  messages: JsonObject[];
  completedTurn?: JsonObject;
  /** Overrides the completed Host Item's ID when it contributes to another wire Item. */
  settledWireItemId?: HostItemId;
}

export interface CodexApprovalProjection extends CodexTurnProjection {
  approvalRequest: CodexApprovalRequestProjection;
}

export interface CodexQuestionProjection extends CodexTurnProjection {
  itemId: HostItemId;
  questionRequest: CodexQuestionRequestProjection;
}

export interface HistoricalTurnProjectionInput {
  threadId?: string;
  turnId: HostTurnId;
  cwd: string;
  snapshot: HostTurnSnapshot;
}

interface ProjectedItem {
  /** Native text is authoritative for validation and failure recovery. */
  item: HostItem;
  media?: ReturnType<typeof createAgentMedia>;
  outcome: HostItemOutcome | null;
  /** Incremental O(N) reasoning summary projector for active reasoning Items. */
  reasoningStream?: IncrementalReasoningSummary;
  wireStarted: boolean;
  /** Holds its place in the Turn's Item order before its wire Item starts. */
  orderReserved?: boolean;
  startedAtMs?: number;
  durationMs?: number;
}

function resolvedItemDurationMs(
  item: HostItem,
  startedAtMs: number,
  completedAtMs: number,
): number {
  if (hasDuration(item) && item.durationMs !== undefined) return item.durationMs;
  return Math.max(0, completedAtMs - startedAtMs);
}

function hasDuration(
  item: HostItem,
): item is Extract<HostItem, { type: "commandExecution" | "toolExecution" | "mcpToolCall" }> {
  return (
    item.type === "commandExecution" || item.type === "toolExecution" || item.type === "mcpToolCall"
  );
}

function withResolvedDuration(item: HostItem, durationMs: number): HostItem {
  return hasDuration(item) ? { ...item, durationMs } : item;
}

type ProjectedInteraction =
  { type: "approval" } | { type: "question"; itemId: HostItemId; syntheticItem: boolean };

function itemStatus(outcome: HostItemOutcome | null): "inProgress" | "completed" | "failed" {
  if (!outcome) return "inProgress";
  return outcome.status === "succeeded" ? "completed" : "failed";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nestedString(
  value: unknown,
  keys: readonly string[],
  preserveText = false,
): string | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of keys) {
    const field = value[key];
    if (typeof field === "string" && (preserveText || field.trim().length > 0))
      return preserveText ? field : field.trim();
  }
  for (const wrapper of ["input", "arguments", "params"] as const) {
    const nested = nestedString(value[wrapper], keys, preserveText);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function toolWorkingDirectory(args: JsonValue, defaultCwd: string): string {
  const workdir = nestedString(args, ["workdir"]);
  if (workdir === undefined) return defaultCwd;
  const windows = /^(?:[a-z]:[/\\]|\\\\)/iu;
  const paths = windows.test(defaultCwd) || windows.test(workdir) ? path.win32 : path.posix;
  return paths.resolve(defaultCwd, workdir);
}

function toolOutputText(item: Extract<HostItem, { type: "toolExecution" }>): string | null {
  if (!item.output) return null;
  const text = item.output.content
    .filter(
      (content): content is Extract<(typeof item.output.content)[number], { type: "text" }> =>
        content.type === "text",
    )
    .map(({ text }) => text)
    .join("");
  return text.length > 0 ? text : null;
}

/**
 * Codex Desktop only renders a detailed, expandable card for Command Execution.
 * Generic `dynamicToolCall` items show the tool name with no path, pattern, or
 * output. Lift Read/Glob/Grep/shell tools into that lane when a command line
 * can be reconstructed from the native arguments.
 */
export function toolCommandLine(toolName: string, args: JsonValue): string | undefined {
  const lower = toolName.toLowerCase().replaceAll(/[_-]/g, "");
  const command = nestedString(args, ["command", "cmd", "script", "commandLine", "command_line"]);
  if (
    command &&
    ["bash", "exec", "terminal", "run", "shell", "powershell", "pwsh", "command"].includes(lower)
  ) {
    return command;
  }
  const filePath = nestedString(args, [
    "path",
    "file_path",
    "filePath",
    "file",
    "filename",
    "target",
    "uri",
  ]);
  const pattern = nestedString(args, ["pattern", "glob", "glob_pattern", "query", "regex"]);
  if (["read", "readfile", "fileread", "view"].includes(lower)) {
    return filePath ? `read ${filePath}` : undefined;
  }
  if (["glob", "find", "findfiles"].includes(lower)) {
    const target = pattern ?? filePath;
    return target ? `glob ${target}` : undefined;
  }
  if (["grep", "grepsearch"].includes(lower)) {
    if (!pattern) return undefined;
    return filePath ? `grep ${pattern} ${filePath}` : `grep ${pattern}`;
  }
  return undefined;
}

function compactToolName(toolName: string): string {
  return toolName.toLowerCase().replaceAll(/[_-]/g, "");
}

function isWriteTool(toolName: string): boolean {
  return ["write", "writefile", "filewrite", "create", "createfile"].includes(
    compactToolName(toolName),
  );
}

function simpleUnifiedDiff(
  displayedPath: string,
  oldText: string,
  newText: string,
  kind: "add" | "update",
): string {
  return createTwoFilesPatch(
    kind === "add" ? "/dev/null" : `a/${displayedPath}`,
    `b/${displayedPath}`,
    oldText,
    newText,
  );
}

export function fileChangeFromTool(toolName: string, args: JsonValue): HostFileChange[] | null {
  if (!isFileMutatingTool(toolName)) return null;
  const displayedPath = nestedString(args, ["path", "file_path", "filePath", "file"]);
  if (!displayedPath) return null;
  if (isWriteTool(toolName)) {
    const content = nestedString(
      args,
      ["content", "new_string", "newString", "newText", "file_text", "text", "new"],
      true,
    );
    if (content === undefined) return null;
    return [
      {
        path: displayedPath,
        kind: "add",
        diffScope: "fragment",
        unifiedDiff: simpleUnifiedDiff(displayedPath, "", content, "add"),
      },
    ];
  }
  const oldText = nestedString(
    args,
    ["old_string", "oldString", "oldText", "old_text", "old"],
    true,
  );
  const newText = nestedString(
    args,
    ["new_string", "newString", "newText", "new_text", "content", "new"],
    true,
  );
  if (oldText === undefined || newText === undefined) return null;
  return [
    {
      path: displayedPath,
      kind: "update",
      diffScope: "fragment",
      unifiedDiff: simpleUnifiedDiff(displayedPath, oldText, newText, "update"),
    },
  ];
}

function projectFileChangeKind(kind: HostFileChange["kind"]): JsonValue {
  if (kind === "update") return { type: "update", move_path: null };
  return { type: kind };
}

function projectFileChanges(changes: HostFileChange[]): JsonValue[] {
  return changes.map(({ path, kind, unifiedDiff }) => ({
    path,
    kind: projectFileChangeKind(kind),
    diff: unifiedDiff,
  }));
}

function itemFileChanges(item: HostItem): HostFileChange[] | null {
  return item.type === "fileChange"
    ? item.changes
    : item.type === "toolExecution"
      ? fileChangeFromTool(item.toolName, item.arguments)
      : null;
}

function summarizeHostFiles(
  items: readonly { item: HostItem; outcome: HostItemOutcome | null }[],
  cwd: string,
): Extract<HostItem, { type: "fileChange" }> | null {
  const first = items.find(({ item }) => itemFileChanges(item) !== null);
  if (!first) return null;
  const nativeSources = new Set(
    items.flatMap(({ item }) => (item.type === "fileChange" ? (item.sourceItemIds ?? []) : [])),
  );
  const changes = items.flatMap(({ item, outcome }) =>
    (outcome && outcome.status !== "succeeded") || nativeSources.has(item.itemId)
      ? []
      : (itemFileChanges(item) ?? []),
  );
  return {
    type: "fileChange",
    itemId: first.item.itemId,
    changes: summarizeFileChanges(changes, cwd),
  };
}

type CodexPlanStepStatus = "pending" | "inProgress" | "completed";

export interface TodoPlan {
  explanation: string | null;
  plan: { step: string; status: CodexPlanStepStatus }[];
}

function isTodoTool(toolName: string): boolean {
  const compact = compactToolName(toolName);
  return compact.includes("todo") || ["updateplan", "updatetodolist"].includes(compact);
}

export function todoPlanFromTool(
  toolName: string,
  args: JsonValue,
): { explanation: string | null; plan: { step: string; status: CodexPlanStepStatus }[] } | null {
  return isTodoTool(toolName) ? planFromTodoValue(args) : null;
}

function planFromTodoValue(
  value: unknown,
): { explanation: string | null; plan: { step: string; status: CodexPlanStepStatus }[] } | null {
  if (
    value &&
    typeof value === "object" &&
    "content" in value &&
    Array.isArray((value as { content: unknown }).content)
  ) {
    const output = value as Extract<HostItem, { type: "toolExecution" }>["output"];
    if (output) {
      const text = output.content
        .flatMap((entry) => (entry.type === "text" ? [entry.text] : []))
        .join("\n");
      const fromText = planFromChecklistText(text);
      if (fromText) return fromText;
    }
  }
  const record = unwrapToolRecord(value);
  if (!record) return planFromChecklistText(typeof value === "string" ? value : null);
  if (isRecord(record.TodosUpdated)) {
    const nested = planFromTodoValue(record.TodosUpdated);
    if (nested) return nested;
  }
  const explanation = nestedString(record, ["explanation", "message", "summary"]) ?? null;
  const list = coerceTodoList(
    record.todos ?? record.items ?? record.plan ?? record.tasks ?? record.entries,
  );
  if (!list) return planFromChecklistText(explanation);
  // An explicit empty list clears the plan, e.g. after every task is deleted.
  if (list.length === 0) return planFromChecklistText(explanation) ?? { explanation, plan: [] };
  const plan: { step: string; status: CodexPlanStepStatus }[] = [];
  for (const entry of list) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      plan.push({ step: entry.trim(), status: "pending" });
      continue;
    }
    if (!isRecord(entry)) continue;
    const step = nestedString(entry, ["content", "step", "text", "title", "description", "task"]);
    if (!step) continue;
    plan.push({ step, status: planStatus(entry.status) });
  }
  return plan.length > 0 ? { explanation, plan } : planFromChecklistText(explanation);
}

function coerceTodoList(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed;
    const record = unwrapToolRecord(parsed);
    return record
      ? coerceTodoList(
          record.todos ?? record.items ?? record.plan ?? record.tasks ?? record.entries,
        )
      : null;
  } catch {
    return (
      planFromChecklistText(trimmed)?.plan.map(({ step, status }) => ({ content: step, status })) ??
      null
    );
  }
}

function planFromChecklistText(
  value: string | null | undefined,
): { explanation: string | null; plan: { step: string; status: CodexPlanStepStatus }[] } | null {
  if (!value) return null;
  const plan: { step: string; status: CodexPlanStepStatus }[] = [];
  for (const line of value.split(/\r?\n/u)) {
    const match = line.match(/^\s*[-*]\s*\[([^\]]+)\]\s*(?:\d+:\s*)?(.+?)\s*$/u);
    if (!match?.[1] || !match[2]) continue;
    const step = match[2].trim();
    if (step.length === 0) continue;
    plan.push({ step, status: planStatus(match[1]) });
  }
  return plan.length > 0 ? { explanation: null, plan } : null;
}

function unwrapToolRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return null;
    try {
      return unwrapToolRecord(JSON.parse(trimmed) as unknown);
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) return { todos: value };
  if (!isRecord(value)) return null;
  for (const wrapper of ["input", "arguments", "params"] as const) {
    if (value[wrapper] === undefined) continue;
    const nested = unwrapToolRecord(value[wrapper]);
    if (nested) return nested;
  }
  return value;
}

function planStatus(value: unknown): CodexPlanStepStatus {
  if (typeof value !== "string") return "pending";
  const lower = value.toLowerCase().replaceAll(/[_-]/g, "");
  if (["inprogress", "doing", "current", "active", "started", "working"].includes(lower)) {
    return "inProgress";
  }
  if (["completed", "complete", "done", "finished", "x", "yes", "checked"].includes(lower)) {
    return "completed";
  }
  return "pending";
}

/**
 * The reason a presented Item ended without one of its own, so a card that has
 * no output field can still say why it failed.
 */
function outcomeReason(outcome: HostItemOutcome): string {
  return outcome.status === "failed"
    ? outcome.error.message
    : outcome.status === "cancelled"
      ? (outcome.reason ?? "")
      : "";
}

/**
 * Codex's web search Item has no status, so a search that did not succeed keeps
 * the generic tool card with its native error instead. The generic card carries
 * no outcome error, so a search that produced no output keeps the reason it
 * failed as its output rather than showing a failure without one.
 */
function presentedItem(item: HostItem, outcome: HostItemOutcome | null): HostItem {
  if (item.type !== "webSearch" || !outcome || outcome.status === "succeeded") return item;
  const reason = item.output ? "" : outcomeReason(outcome);
  const output =
    item.output ??
    (reason.trim() === "" ? undefined : { content: [{ type: "text" as const, text: reason }] });
  return {
    type: "toolExecution",
    itemId: item.itemId,
    toolName: "web_search",
    arguments: { query: item.query },
    ...(output ? { output } : {}),
  };
}

/** MCP content blocks for Codex's MCP tool result. */
function mcpResultContent(output: HostToolOutput | undefined): JsonValue[] {
  return (output?.content ?? []).map((content) =>
    content.type === "text"
      ? { type: "text", text: content.text }
      : { type: "image", data: content.base64Data, mimeType: content.mimeType },
  );
}

function projectMcpToolCall(
  item: Extract<HostItem, { type: "mcpToolCall" }>,
  outcome: HostItemOutcome | null,
): JsonObject {
  const status = itemStatus(outcome);
  const outputText = item.output?.content
    .flatMap((content) => (content.type === "text" ? [content.text] : []))
    .join("");
  const failure =
    outcome?.status === "failed"
      ? outcome.error.message
      : outcome?.status === "cancelled"
        ? (outcome.reason ?? "Cancelled")
        : "";
  return {
    id: item.itemId,
    type: "mcpToolCall",
    server: item.server,
    tool: item.tool,
    status,
    arguments: item.arguments,
    appContext: null,
    mcpAppUi: null,
    pluginId: null,
    readOnlyHint: null,
    result:
      status === "completed"
        ? { content: mcpResultContent(item.output), structuredContent: null, _meta: null }
        : null,
    error: status === "failed" ? { message: outputText || failure } : null,
    durationMs: item.durationMs ?? null,
  };
}

function toolContentItems(item: Extract<HostItem, { type: "toolExecution" }>): JsonValue[] | null {
  if (!item.output) return null;
  return item.output.content.map((content) =>
    content.type === "text"
      ? { type: "inputText", text: content.text }
      : {
          type: "inputImage",
          imageUrl: `data:${content.mimeType};base64,${content.base64Data}`,
        },
  );
}

function collabAgentStatus(
  status: Extract<HostItem, { type: "subagentDelegation" }>["subagents"][number]["status"],
): string {
  switch (status) {
    case "pending":
      return "pendingInit";
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "errored";
    case "interrupted":
      return "interrupted";
  }
}

/**
 * A Harness receives a turn's images only as the attachment paths in its text. Restore them as
 * native `localImage` input, from which Desktop draws thumbnails instead of file chips.
 */
function projectUserInput(input: readonly HostTextInput[]): JsonObject[] {
  return [
    ...input.map(({ text }) => ({ type: "text", text, text_elements: [] })),
    ...input.flatMap(({ text }) =>
      desktopImageAttachmentPaths(text).map((path) => ({ type: "localImage", path })),
    ),
  ];
}

/** `clientId` lets Desktop settle its optimistic steering message for this input. */
function projectUserMessage(
  item: Extract<HostItem, { type: "userMessage" }>,
  clientId: string | null,
): JsonObject {
  return {
    id: item.itemId,
    type: "userMessage",
    clientId,
    content: projectUserInput(item.input),
  };
}

function projectReasoningPreview(itemId: HostItemId, summary: string[]): JsonObject {
  return { id: reasoningPreviewItemId(itemId), type: "reasoning", summary, content: [] };
}

function projectItem(
  item: HostItem,
  outcome: HostItemOutcome | null,
  defaultCwd: string,
  senderThreadId?: string,
): JsonObject {
  switch (item.type) {
    case "userMessage":
      return projectUserMessage(item, null);
    case "agentMessage":
      return {
        id: item.itemId,
        type: "agentMessage",
        text: item.text,
        phase: item.phase ?? null,
        memoryCitation: null,
      };
    case "reasoning":
      return projectReasoningPreview(
        item.itemId,
        reasoningSummaryParts(reasoningDisplayText(item.text), true),
      );
    case "contextCompaction":
      return { id: item.itemId, type: "contextCompaction" };
    case "commandExecution":
      return {
        id: item.itemId,
        type: "commandExecution",
        command: item.command,
        cwd: item.cwd ?? defaultCwd,
        processId: null,
        source: "agent",
        status: itemStatus(outcome),
        commandActions: [],
        aggregatedOutput: item.output ?? null,
        exitCode: item.exitCode ?? null,
        durationMs: item.durationMs ?? null,
      };
    case "toolExecution": {
      const command = toolCommandLine(item.toolName, item.arguments);
      if (command) {
        return {
          id: item.itemId,
          type: "commandExecution",
          command,
          cwd: toolWorkingDirectory(item.arguments, defaultCwd),
          processId: null,
          source: "agent",
          status: itemStatus(outcome),
          commandActions: [],
          aggregatedOutput: toolOutputText(item),
          exitCode: null,
          durationMs: item.durationMs ?? null,
        };
      }
      const status = itemStatus(outcome);
      return {
        id: item.itemId,
        type: "dynamicToolCall",
        namespace: item.namespace ?? null,
        tool: item.toolName,
        arguments: item.arguments,
        status,
        contentItems: toolContentItems(item),
        success: outcome ? outcome.status === "succeeded" : null,
        durationMs: item.durationMs ?? null,
      };
    }
    case "mcpToolCall":
      return projectMcpToolCall(item, outcome);
    case "webSearch":
      return {
        id: item.itemId,
        type: "webSearch",
        query: item.query,
        action: { type: "search", query: item.query, queries: null },
        results: null,
      };
    case "fileChange":
      return {
        id: item.itemId,
        type: "fileChange",
        changes: projectFileChanges(item.changes),
        status: itemStatus(outcome),
      };
    case "subagentDelegation": {
      const primary = item.subagents[0];
      // Codex exposes one configuration per Item, not per receiver. Do not
      // attribute the first child's configuration to a heterogeneous group.
      const sameConfiguration = item.subagents.every(
        (subagent) =>
          subagent.model === primary?.model &&
          subagent.reasoningEffort === primary?.reasoningEffort,
      );
      return {
        id: item.itemId,
        type: "collabAgentToolCall",
        tool: item.operation === "spawn" ? "spawnAgent" : "sendInput",
        status: itemStatus(outcome),
        senderThreadId: senderThreadId ?? "",
        receiverThreadIds: item.subagents.map(({ subagentId }) => subagentId),
        prompt: item.prompt ?? null,
        model: sameConfiguration ? (primary?.model ?? null) : null,
        reasoningEffort: sameConfiguration ? (primary?.reasoningEffort ?? null) : null,
        agentsStates: Object.fromEntries(
          item.subagents.map(({ subagentId, status, resultSummary }) => [
            subagentId,
            { status: collabAgentStatus(status), message: resultSummary ?? null },
          ]),
        ),
      };
    }
  }
}

/**
 * Codex only renders a Command Execution card for the Item id it was given by
 * the Host, so the transcript twin keeps the original id and the ephemeral
 * native Reasoning preview takes the derived one.
 */
export function reasoningPreviewItemId(itemId: HostItemId): string {
  return `${itemId}-summary`;
}

function reasoningDisplayText(text: string): string {
  return text.replace(/[\r\n]+$/u, "");
}

/**
 * Codex renders Reasoning summary deltas as an ephemeral one-line preview but
 * keeps no text after the Turn. The Command Execution lane is the one that
 * retains text, so each Reasoning Item also projects a parallel transcript twin.
 */
function projectReasoningTranscriptItem(
  item: Extract<HostItem, { type: "reasoning" }>,
  outcome: HostItemOutcome | null,
  defaultCwd: string,
  durationMs: number | null = null,
): JsonObject {
  return {
    id: item.itemId,
    type: "commandExecution",
    command: REASONING_TRANSCRIPT_COMMAND,
    cwd: defaultCwd,
    processId: null,
    source: "agent",
    status: itemStatus(outcome),
    commandActions: [],
    aggregatedOutput: reasoningDisplayText(item.text) || null,
    exitCode: outcome ? 0 : null,
    durationMs,
  };
}

function turnStatus(
  outcome: TurnCompletedEvent["outcome"],
): "completed" | "interrupted" | "failed" {
  if (outcome.status === "succeeded") return "completed";
  if (outcome.status === "cancelled") return "interrupted";
  return "failed";
}

function turnError(outcome: TurnCompletedEvent["outcome"]): JsonObject | null {
  return outcome.status === "failed"
    ? {
        message: outcome.error.message,
        codexErrorInfo: "other",
        additionalDetails: null,
      }
    : null;
}

function historicalStatus(outcome: HistoricalTurnOutcome): "completed" | "interrupted" | "failed" {
  if (outcome.status === "failed") return "failed";
  if (outcome.status === "cancelled") return "interrupted";
  return "completed";
}

export function projectHistoricalTurn(
  input: HistoricalTurnProjectionInput,
  plansByTurnId?: Map<string, TodoPlan>,
): JsonObject {
  const { turnId, cwd, snapshot } = input;
  const files = summarizeHostFiles(snapshot.items, cwd);
  const startedAtMs = snapshot.startedAtMs;
  const completedAtMs = snapshot.completedAtMs;
  const hasTiming =
    startedAtMs !== undefined &&
    completedAtMs !== undefined &&
    Number.isFinite(startedAtMs) &&
    Number.isFinite(completedAtMs) &&
    startedAtMs >= 0 &&
    completedAtMs >= startedAtMs;
  const error =
    snapshot.outcome.status === "failed"
      ? {
          message: snapshot.outcome.error.message,
          codexErrorInfo: "other",
          additionalDetails: null,
        }
      : null;
  const projectEntry = (entry: HostItemSnapshot): JsonObject[] => {
    const { outcome } = entry;
    const item = presentedItem(entry.item, outcome);
    if (itemFileChanges(item) !== null) {
      return files?.itemId === item.itemId
        ? [projectItem(files, { status: "succeeded" }, cwd)]
        : [];
    }
    if (item.type === "toolExecution") {
      if (isTodoTool(item.toolName) || todoPlanFromTool(item.toolName, item.arguments)) return [];
      if (isFileMutatingTool(item.toolName)) return [];
    }
    if (item.type === "reasoning" && !reasoningDisplayText(item.text)) return [];
    const mediaItem = item.type === "agentMessage" ? projectAgentMessageMedia(item, cwd) : item;
    return item.type === "reasoning"
      ? [
          projectItem(item, outcome, cwd, input.threadId ?? ""),
          projectReasoningTranscriptItem(item, outcome, cwd),
        ]
      : [
          {
            ...projectItem(mediaItem, outcome, cwd, input.threadId ?? ""),
            ...(item.type === "agentMessage" &&
            mediaItem.type === "agentMessage" &&
            mediaItem.text !== item.text
              ? { codexhostNativeText: item.text }
              : {}),
          },
        ];
  };
  const entries = snapshot.items.map((entry) => ({ entry, projected: projectEntry(entry) }));
  // Codex history has no Todo Item; collect the last plan separately from the wire Turn.
  if (plansByTurnId) {
    const latestPlan = snapshot.items
      .map(({ item, outcome }) => {
        if (item.type !== "toolExecution" || !isTodoTool(item.toolName)) return null;
        const plan = planFromTodoValue(item.arguments) ?? planFromTodoValue(item.output);
        return plan && (plan.plan.length > 0 || outcome.status === "succeeded") ? plan : null;
      })
      .findLast((plan) => plan !== null);
    if (latestPlan) plansByTurnId.set(turnId, latestPlan);
  }
  const lastVisible = entries.findLast(({ projected }) => projected.length > 0)?.entry;
  const finalAnswer = inferredFinalAnswer(
    lastVisible,
    historicalStatus(snapshot.outcome) === "completed",
  );
  const turn = {
    id: turnId,
    status: historicalStatus(snapshot.outcome),
    ...(snapshot.outcome.status === "unknown" ? { codexhostTurnOutcome: snapshot.outcome } : {}),
    items: [
      ...(snapshot.input.length === 0
        ? []
        : [
            {
              id: `${turnId}-user`,
              type: "userMessage",
              clientId: null,
              content: projectUserInput(snapshot.input),
            },
          ]),
      ...entries.flatMap(({ entry, projected }) =>
        finalAnswer && entry === lastVisible
          ? projected.map((item) =>
              item.type === "agentMessage" ? { ...item, phase: finalAnswer.phase ?? null } : item,
            )
          : projected,
      ),
    ],
    error,
    startedAt: hasTiming ? Math.floor(startedAtMs / 1000) : null,
    completedAt: hasTiming ? Math.floor(completedAtMs / 1000) : null,
    durationMs: hasTiming ? completedAtMs - startedAtMs : null,
    itemsView: "full",
  };
  return {
    ...turn,
    codexhostFileOperations: projectFileOperations(
      snapshot.items,
      turn.items,
      ({ item, outcome }) => projectItem(item, outcome, cwd, input.threadId ?? ""),
    ),
  };
}

/**
 * Codex Desktop keeps a plan only from turn/plan/updated, so a reopened Thread
 * receives the latest historical plan again on the Turn that produced it.
 */
export function historicalPlanUpdate(
  threadId: string,
  turns: readonly JsonObject[],
  plansByTurnId: ReadonlyMap<string, TodoPlan>,
): JsonObject | null {
  for (let index = turns.length - 1; index >= 0; index--) {
    const turnId = turns[index]?.id;
    if (typeof turnId !== "string") continue;
    const plan = plansByTurnId.get(turnId);
    if (plan) return { method: "turn/plan/updated", params: { threadId, turnId, ...plan } };
  }
  return null;
}

function applyUpdate(item: HostItem, update: HostItemUpdate): HostItem {
  if (
    (item.type === "agentMessage" || item.type === "reasoning") &&
    update.type === "text.append"
  ) {
    return { ...item, text: item.text + update.text };
  }
  if (item.type === "commandExecution" && update.type === "output.append") {
    return { ...item, output: (item.output ?? "") + update.text };
  }
  if (item.type === "toolExecution" && update.type === "output.replace") {
    return { ...item, output: update.output };
  }
  if (item.type === "fileChange" && update.type === "fileChanges.replace") {
    return { ...item, changes: update.changes };
  }
  if (item.type === "subagentDelegation" && update.type === "subagents.replace") {
    return { ...item, subagents: update.subagents };
  }
  throw new Error(`Host Item '${item.type}' cannot apply update '${update.type}'`);
}

function diffText(changes: HostFileChange[]): string {
  return changes.map(({ unifiedDiff }) => unifiedDiff).join("\n");
}

function isDetachedToolOwner(projected: ProjectedItem | undefined): boolean {
  const type = projected?.item.type;
  return type === "commandExecution" || type === "toolExecution";
}

export const DETACHED_ITEM_IDLE_TTL_MS = 10 * 60_000;

export class CodexTurnProjector {
  readonly #cwd: string;
  readonly #input: HostTurnSnapshot["input"];
  readonly #snapshotInput: HostTurnSnapshot["input"];
  readonly #clientUserMessageId: string | null;
  readonly #interactions = new Map<HostInteractionId, ProjectedInteraction>();
  readonly #items = new Map<HostItemId, ProjectedItem>();
  readonly #wireItemOrder: HostItemId[] = [];
  readonly #userMessageClientIds = new Map<HostItemId, string>();
  readonly #startedAt: number;
  readonly #startedAtMs: number;
  readonly #detachedItemIdleTtlMs: number;
  readonly #threadId: string;
  readonly #turnId: HostTurnId;
  #completed = false;
  #terminalOutcome: TurnCompletedEvent["outcome"] | null = null;
  #started = false;
  /** Items allowed to outlive the Turn terminal; they settle later on this Turn. */
  readonly #detached = new Set<HostItemId>();
  readonly #detachedUpdatedAtMs = new Map<HostItemId, number>();
  readonly #background = new Set<HostItemId>();
  #fileItemId: HostItemId | null = null;
  #fileCompletionSent = false;

  constructor(input: {
    threadId: string;
    turnId: HostTurnId;
    cwd: string;
    startedAtMs: number;
    initialInput?: HostTurnSnapshot["input"];
    /** Accepted input for independent viewers, without altering Desktop's optimistic echo. */
    snapshotInput?: HostTurnSnapshot["input"];
    clientUserMessageId?: string;
    detachedItemIdleTtlMs?: number;
  }) {
    this.#threadId = input.threadId;
    this.#turnId = input.turnId;
    this.#cwd = input.cwd;
    this.#input = input.initialInput ?? [];
    this.#snapshotInput = input.snapshotInput ?? this.#input;
    this.#clientUserMessageId = input.clientUserMessageId ?? null;
    this.#startedAtMs = input.startedAtMs;
    this.#startedAt = Math.floor(input.startedAtMs / 1000);
    this.#detachedItemIdleTtlMs = input.detachedItemIdleTtlMs ?? DETACHED_ITEM_IDLE_TTL_MS;
  }

  get completed(): boolean {
    return this.#completed;
  }

  /** When the Turn started, in milliseconds since the epoch. */
  get startedAtMs(): number {
    return this.#startedAtMs;
  }

  /** A completed Turn still owns detached Items that have not settled. */
  get hasOpenDetachedItems(): boolean {
    return (
      [...this.#detached].some((itemId) => this.hasOpenDetachedItem(itemId)) ||
      this.#interactions.size > 0
    );
  }

  /**
   * A completed Turn still owns an unfinished detached commandExecution Item within its idle TTL.
   * Pending approvals and questions are protected independently by `app-server-host` interaction guards.
   */
  get hasOpenDetachedCommands(): boolean {
    const now = Date.now();
    return [...this.#detached].some(
      (itemId) =>
        this.hasOpenDetachedItem(itemId) &&
        this.#items.get(itemId)?.item.type === "commandExecution" &&
        !this.#isDetachedItemExpired(itemId, now),
    );
  }

  #touchDetachedItem(itemId: HostItemId): void {
    this.#detachedUpdatedAtMs.set(itemId, Date.now());
  }

  #isDetachedItemExpired(itemId: HostItemId, now: number): boolean {
    const lastUpdatedAtMs = this.#detachedUpdatedAtMs.get(itemId);
    return lastUpdatedAtMs !== undefined && now - lastUpdatedAtMs >= this.#detachedItemIdleTtlMs;
  }

  hasOpenDetachedItem(itemId: HostItemId): boolean {
    return this.#detached.has(itemId) && this.#items.get(itemId)?.outcome === null;
  }

  /** True only for a registered, unfinished detached command/tool owner. */
  hasOpenDetachedTool(itemId?: HostItemId): boolean {
    const syntheticItemIds = new Set(
      [...this.#interactions.values()].flatMap((interaction) =>
        interaction.type === "question" && interaction.syntheticItem ? [interaction.itemId] : [],
      ),
    );
    return [...this.#detached].some(
      (detachedId) =>
        (itemId === undefined || detachedId === itemId) &&
        this.hasOpenDetachedItem(detachedId) &&
        !syntheticItemIds.has(detachedId) &&
        isDetachedToolOwner(this.#items.get(detachedId)),
    );
  }

  /**
   * Wire format of detached Items that have not settled: `inProgress` with the
   * output accumulated so far. History projection overlays these by Item id.
   * The file summary Item keeps its first id but always carries the accumulated
   * changes, matching snapshotTurn() and the live patch notifications.
   */
  openDetachedWireItems(): ReadonlyMap<HostItemId, JsonObject> {
    const items = new Map<HostItemId, JsonObject>();
    const hasOpenDetachedFileChange = [...this.#detached].some((itemId) => {
      const projected = this.#items.get(itemId);
      return projected?.item.type === "fileChange" && this.hasOpenDetachedItem(itemId);
    });
    for (const itemId of this.#wireItemOrder) {
      const isFileSummary = itemId === this.#fileItemId;
      if (!this.#detached.has(itemId) && !(isFileSummary && hasOpenDetachedFileChange)) continue;
      const projected = this.#items.get(itemId);
      if (!projected || (projected.outcome && !(isFileSummary && hasOpenDetachedFileChange)))
        continue;
      items.set(
        itemId,
        projectItem(
          isFileSummary ? this.#fileSummary() : projected.item,
          null,
          this.#cwd,
          this.#threadId,
        ),
      );
    }
    return items;
  }

  /** Displayable Harness text before preview titles are applied. */
  reasoningText(itemId: HostItemId): string | null {
    const item = this.#items.get(itemId)?.item;
    return item?.type === "reasoning" ? reasoningDisplayText(item.text) : null;
  }

  backgroundWireItems(): ReadonlyMap<HostItemId, JsonObject> {
    const items = new Map<HostItemId, JsonObject>();
    for (const itemId of this.#wireItemOrder) {
      if (!this.#background.has(itemId)) continue;
      const projected = this.#items.get(itemId);
      if (projected) {
        items.set(
          itemId,
          this.#openReasoningPreview(projected) ??
            this.#projectItem(projected.item, projected.outcome),
        );
      }
    }
    return items;
  }

  foregroundWireItems(): ReadonlyMap<HostItemId, JsonObject> {
    const items = new Map<HostItemId, JsonObject>();
    for (const itemId of this.#wireItemOrder) {
      if (this.#background.has(itemId)) continue;
      const projected = this.#items.get(itemId);
      if (projected)
        items.set(
          itemId,
          this.#projectItem(
            itemId === this.#fileItemId ? this.#fileSummary() : projected.item,
            projected.outcome,
          ),
        );
    }
    return items;
  }

  /** Associate steered input with the Desktop message that submitted it, before it is published. */
  bindUserMessageClientId(itemId: HostItemId, clientId: string): void {
    this.#userMessageClientIds.set(itemId, clientId);
  }

  pendingTurn(startedAt: number | null = null): JsonObject {
    return {
      id: this.#turnId,
      status: "inProgress",
      items: [
        ...this.#projectInput(),
        ...this.#wireItemOrder.flatMap((itemId) => {
          const projected = this.#items.get(itemId);
          if (!projected?.wireStarted) return [];
          if (projected.item.type === "userMessage") return [this.#projectItem(projected.item)];
          if (projected.item.type === "agentMessage") {
            return [this.#projectItem(projected.item, projected.outcome)];
          }
          return itemId === this.#fileItemId
            ? [projectItem(this.#fileSummary(), null, this.#cwd)]
            : [];
        }),
      ],
      error: null,
      startedAt,
      completedAt: null,
      durationMs: null,
      itemsView: "full",
    };
  }

  /** Complete materialized state for snapshot clients. pendingTurn() remains
   * the Desktop-specific wire shape; it deliberately omits several live Items.
   */
  snapshotTurn(base: JsonObject = this.pendingTurn(this.#startedAt)): JsonObject {
    const turn = {
      ...base,
      items: [
        ...this.#projectInput(this.#snapshotInput),
        ...this.#wireItemOrder.flatMap((itemId) => {
          const projected = this.#items.get(itemId);
          if (!projected?.wireStarted) return [];
          const openPreview = this.#openReasoningPreview(projected);
          if (openPreview) return [openPreview];
          const item = this.#projectItem(
            itemId === this.#fileItemId ? this.#fileSummary() : projected.item,
            projected.outcome,
          );
          // Desktop's compaction wire Item has no status; snapshot clients need
          // its own outcome even while the containing Turn continues.
          if (projected.item.type === "contextCompaction") {
            if (projected.item.compactionResult !== undefined)
              item.compactionResult = projected.item.compactionResult;
            item.status =
              projected.outcome?.status === "cancelled"
                ? "interrupted"
                : itemStatus(projected.outcome);
            if (projected.outcome?.status === "failed")
              item.error = { message: projected.outcome.error.message };
            if (projected.outcome?.status === "cancelled" && projected.outcome.reason)
              item.error = { message: projected.outcome.reason };
          }
          return [item];
        }),
      ],
    };
    return {
      ...turn,
      codexhostFileOperations: projectFileOperations(
        [...this.#items.values()],
        turn.items,
        ({ item, outcome }) => projectItem(item, outcome, this.#cwd, this.#threadId),
      ),
    };
  }

  /**
   * Close a failed output stream using only state already accepted by this projector.
   * Project these events in order through the normal Host path so pending Desktop
   * requests, Item lifecycles and Turn state settle together. No native success or
   * checkpoint is inferred. This stays here because it must share the Item ledger.
   */
  failureEvents(error: HarnessError): ProjectableHostEvent[] {
    const events: ProjectableHostEvent[] = [];
    const turnId = this.#turnId;
    const syntheticItems = new Set<HostItemId>();
    if (!this.#started) events.push({ type: "turn.started", turnId });
    for (const [interactionId, interaction] of this.#interactions) {
      events.push({ type: "interaction.closed", turnId, interactionId, reason: "cancelled" });
      // Closing a standalone Question also completes its synthetic Tool Item.
      if (interaction.type === "question" && interaction.syntheticItem)
        syntheticItems.add(interaction.itemId);
    }
    for (const { item, outcome } of this.#items.values()) {
      if (outcome !== null || syntheticItems.has(item.itemId)) continue;
      events.push({
        type: "item.completed",
        turnId,
        snapshot: { item, outcome: { status: "failed", error } },
      });
    }
    if (!this.#completed)
      events.push({ type: "turn.completed", turnId, outcome: { status: "failed", error } });
    return events;
  }

  project(event: ProjectableHostEvent, emittedAtMs = Date.now()): CodexTurnProjection {
    if (event.turnId !== this.#turnId) {
      throw new Error("Host output references another Turn");
    }
    if (
      this.#completed &&
      !(
        event.type === "item.background.started" ||
        (event.type === "item.started" &&
          this.#terminalOutcome?.status === "succeeded" &&
          this.#hasDetachedFileChangeOwner(event.item)) ||
        (event.type === "item.updated" && this.#detached.has(event.itemId)) ||
        (event.type === "item.completed" && this.#detached.has(event.snapshot.item.itemId)) ||
        (event.type === "interaction.closed" && this.#interactions.has(event.interactionId))
      )
    ) {
      throw new Error("Host output follows the Turn terminal event");
    }
    switch (event.type) {
      case "item.background.started":
        if (!this.#completed) throw new Error("Host foreground output must use item.started");
        if (event.item.type !== "agentMessage" && event.item.type !== "reasoning")
          throw new Error("Only a text Item can start after its Turn completes");
        {
          const started = this.#startItem({ ...event, type: "item.started" }, emittedAtMs, true);
          this.#detached.add(event.item.itemId);
          this.#touchDetachedItem(event.item.itemId);
          this.#background.add(event.item.itemId);
          return started;
        }
      case "item.detached": {
        const item = this.#activeItem(event.itemId).item;
        if (
          item.type !== "commandExecution" &&
          item.type !== "toolExecution" &&
          !this.#hasDetachedFileChangeOwner(item)
        ) {
          throw new Error("Only a command or tool Item can outlive its Turn");
        }
        this.#detached.add(event.itemId);
        this.#touchDetachedItem(event.itemId);
        return { messages: [] };
      }
      case "turn.started":
        return this.#startTurn();
      case "item.started": {
        const started = this.#startItem(event, emittedAtMs);
        if (this.#completed) {
          this.#detached.add(event.item.itemId);
          this.#touchDetachedItem(event.item.itemId);
        }
        return started;
      }
      case "item.updated":
        if (this.#detached.has(event.itemId)) this.#touchDetachedItem(event.itemId);
        return this.#updateItem(event, emittedAtMs);
      case "item.completed":
        this.#detachedUpdatedAtMs.delete(event.snapshot.item.itemId);
        return this.#completeItem(event, emittedAtMs);
      case "interaction.closed":
        return this.#closeInteraction(event, emittedAtMs);
      case "turn.completed":
        return this.#completeTurn(event, emittedAtMs);
    }
  }

  projectApproval(
    interaction: HostApprovalInteraction,
    serverName: string,
  ): CodexApprovalProjection {
    if (interaction.turnId !== this.#turnId) {
      throw new Error("Host Interaction references another Turn");
    }
    this.#requireStarted();
    this.#requireTerminalInteraction();
    if (this.#interactions.has(interaction.interactionId)) {
      throw new Error("Host Interaction opened more than once");
    }
    const approvalRequest = projectCodexApprovalRequest({
      threadId: this.#threadId,
      interaction,
      serverName,
    });
    this.#interactions.set(interaction.interactionId, { type: "approval" });
    return { messages: [], approvalRequest };
  }

  projectQuestion(
    interaction: HostQuestionInteraction,
    syntheticItemId: HostItemId,
    emittedAtMs = Date.now(),
  ): CodexQuestionProjection {
    if (interaction.turnId !== this.#turnId) {
      throw new Error("Host Interaction references another Turn");
    }
    this.#requireStarted();
    this.#requireTerminalInteraction(interaction.itemId);
    if (this.#interactions.has(interaction.interactionId)) {
      throw new Error("Host Interaction opened more than once");
    }

    const messages: JsonObject[] = [];
    const itemId = interaction.itemId ?? syntheticItemId;
    const syntheticItem = interaction.itemId === undefined;
    if (!syntheticItem) {
      const item = this.#activeItem(itemId).item;
      if (item.type !== "toolExecution") {
        throw new Error("Host Question Item must be an active Generic Tool");
      }
    }
    const questionRequest = projectCodexQuestionRequest({
      threadId: this.#threadId,
      interaction,
      itemId,
      emittedAtMs,
    });
    if (syntheticItem) {
      const item: HostItem = {
        type: "toolExecution",
        itemId,
        namespace: "codexhost",
        toolName: "question",
        arguments: {},
      };
      messages.push(
        ...this.#startItem({ type: "item.started", turnId: this.#turnId, item }, emittedAtMs)
          .messages,
      );
      if (this.#completed) {
        this.#detached.add(itemId);
        this.#touchDetachedItem(itemId);
      }
    }
    this.#interactions.set(interaction.interactionId, {
      type: "question",
      itemId,
      syntheticItem,
    });
    return { messages, itemId, questionRequest };
  }

  #startTurn(): CodexTurnProjection {
    if (this.#started) throw new Error("Host Turn started more than once");
    this.#started = true;
    return {
      messages: [
        {
          method: "turn/started",
          emittedAtMs: this.#startedAtMs,
          params: {
            threadId: this.#threadId,
            turn: this.pendingTurn(this.#startedAt),
          },
        },
        // Connected viewers consume item events; turn snapshots alone do not
        // insert later user messages into an already-open conversation.
        ...this.#projectInput().flatMap((item) =>
          ["item/started", "item/completed"].map((method) => ({
            method,
            emittedAtMs: this.#startedAtMs,
            params: {
              threadId: this.#threadId,
              turnId: this.#turnId,
              startedAtMs: this.#startedAtMs,
              ...(method === "item/completed" ? { completedAtMs: this.#startedAtMs } : {}),
              item,
            },
          })),
        ),
      ],
    };
  }

  #startItem(
    event: ItemStartedEvent,
    startedAtMs: number,
    background = false,
  ): CodexTurnProjection {
    this.#requireStarted();
    const existing = this.#items.get(event.item.itemId);
    if (existing)
      throw new Error(
        `Host Item started more than once (${event.item.itemId}: existing ${existing.item.type}, incoming ${event.item.type})`,
      );
    const reasoningStream =
      event.item.type === "reasoning" ? new IncrementalReasoningSummary() : undefined;
    const initialReasoning =
      reasoningStream && event.item.type === "reasoning"
        ? reasoningStream.append(event.item.text)
        : undefined;
    const projected: ProjectedItem = {
      item: { ...event.item },
      ...(event.item.type === "agentMessage"
        ? { media: createAgentMedia(event.item.text, this.#cwd) }
        : {}),
      outcome: null,
      ...(reasoningStream ? { reasoningStream } : {}),
      wireStarted: false,
      startedAtMs,
    };
    if (background && projected.media) projected.media.flush();
    this.#items.set(event.item.itemId, projected);
    if (
      (event.item.type === "agentMessage" || event.item.type === "reasoning") &&
      (event.item.type === "reasoning"
        ? (initialReasoning?.outputDelta.length ?? 0) === 0
        : this.#agentMedia(event.item.itemId).text.length === 0)
    ) {
      // An empty Reasoning Item would surface as a transcript card with no
      // content, so defer the wire Item until real summary text arrives.
      return { messages: [] };
    }
    if (event.item.type === "toolExecution") {
      if (isTodoTool(event.item.toolName)) {
        const plan = planFromTodoValue(event.item.arguments);
        return { messages: plan?.plan.length ? [this.#planUpdated(plan)] : [] };
      }
      const changes = fileChangeFromTool(event.item.toolName, event.item.arguments);
      if (changes) {
        return { messages: this.#fileChangeUpdates(startedAtMs) };
      }
      if (isFileMutatingTool(event.item.toolName)) return { messages: [] };
    }
    if (event.item.type === "fileChange") return { messages: this.#fileChangeUpdates(startedAtMs) };
    // Its wire type depends on the outcome (see presentedItem), so only its
    // place in the Turn is taken now.
    if (event.item.type === "webSearch") {
      const messages = this.#flushOpenAgentMedia(event.item.itemId, startedAtMs);
      projected.orderReserved = true;
      this.#wireItemOrder.push(event.item.itemId);
      return { messages };
    }
    const startedItem =
      event.item.type === "reasoning" ? { ...event.item, text: "" } : this.#mediaItem(event.item);
    const messages = [
      ...this.#flushOpenAgentMedia(event.item.itemId, startedAtMs),
      this.#startWireItem(projected, startedItem, startedAtMs),
    ];
    if (event.item.type === "reasoning" && initialReasoning) {
      messages.push(
        this.#startReasoningTranscript(event.item, startedAtMs),
        this.#reasoningOutputDelta(event.item.itemId, initialReasoning.outputDelta, startedAtMs),
        ...this.#reasoningSummaryMessages(
          event.item.itemId,
          initialReasoning.summaryOps,
          startedAtMs,
        ),
      );
    }
    return { messages };
  }

  #updateItem(event: ItemUpdatedEvent, emittedAtMs: number): CodexTurnProjection {
    const projected = this.#activeItem(event.itemId);
    const previous = projected.item;
    const next = applyUpdate(previous, event.update);
    projected.item = next;
    const messages: JsonObject[] = [];
    if (event.update.type === "text.append") {
      if (event.update.text.length === 0) return { messages };
      if (next.type === "agentMessage") {
        const before = projected.wireStarted ? undefined : this.#mediaItem(previous);
        const media = this.#agentMedia(event.itemId);
        const delta =
          media.append(event.update.text) +
          (this.#background.has(event.itemId) ? media.flush() : "");
        if (!delta) return { messages };
        if (!projected.wireStarted && before) {
          messages.push(
            ...this.#flushOpenAgentMedia(event.itemId, emittedAtMs),
            this.#startWireItem(projected, before, emittedAtMs),
          );
        }
        messages.push(this.#agentDelta(event.itemId, delta, emittedAtMs));
      } else if (next.type === "reasoning") {
        const stream = projected.reasoningStream;
        if (!stream) throw new Error("Reasoning summary stream state is missing");
        const { outputDelta, summaryOps } = stream.append(event.update.text);
        if (!outputDelta) return { messages };
        if (!projected.wireStarted) {
          messages.push(
            ...this.#flushOpenAgentMedia(event.itemId, emittedAtMs),
            this.#startWireItem(projected, { ...next, text: "" }, emittedAtMs),
            this.#startReasoningTranscript({ ...next, text: "" }, emittedAtMs),
          );
        }
        messages.push(
          this.#reasoningOutputDelta(event.itemId, outputDelta, emittedAtMs),
          ...this.#reasoningSummaryMessages(event.itemId, summaryOps, emittedAtMs),
        );
      }
    } else if (event.update.type === "output.append") {
      messages.push({
        method: "item/commandExecution/outputDelta",
        emittedAtMs,
        params: {
          threadId: this.#threadId,
          turnId: this.#turnId,
          itemId: event.itemId,
          delta: event.update.text,
        },
      });
    } else if (event.update.type === "output.replace") {
      if (next.type === "toolExecution" && toolCommandLine(next.toolName, next.arguments)) {
        const text = toolOutputText(next);
        if (text) {
          const previousText =
            previous.type === "toolExecution" ? (toolOutputText(previous) ?? "") : "";
          const delta = text.startsWith(previousText) ? text.slice(previousText.length) : text;
          if (delta.length > 0) {
            messages.push({
              method: "item/commandExecution/outputDelta",
              emittedAtMs,
              params: {
                threadId: this.#threadId,
                turnId: this.#turnId,
                itemId: event.itemId,
                delta,
              },
            });
          }
        }
      }
    } else if (event.update.type === "fileChanges.replace") {
      messages.push(...this.#fileChangeUpdates(emittedAtMs));
    } else if (event.update.type === "subagents.replace") {
      messages.push({
        method: "item/started",
        emittedAtMs,
        params: {
          threadId: this.#threadId,
          turnId: this.#turnId,
          startedAtMs: projected.startedAtMs ?? emittedAtMs,
          item: projectItem(next, null, this.#cwd, this.#threadId),
        },
      });
    }
    return { messages };
  }

  #completeItem(event: ItemCompletedEvent, emittedAtMs: number): CodexTurnProjection {
    if (
      [...this.#interactions.values()].some(
        (interaction) =>
          interaction.type === "question" && interaction.itemId === event.snapshot.item.itemId,
      )
    ) {
      throw new Error("Host Item completed with a pending Interaction");
    }
    const projected = this.#activeItem(event.snapshot.item.itemId);
    if (event.snapshot.item.type !== projected.item.type) {
      throw new Error("Host Item changed type before completion");
    }
    if (projected.item.type === "agentMessage" || projected.item.type === "reasoning") {
      const completedItem = event.snapshot.item;
      if (
        (completedItem.type !== "agentMessage" && completedItem.type !== "reasoning") ||
        completedItem.text !== projected.item.text
      ) {
        throw new Error("Host textual Item completion does not match its append updates");
      }
    }
    // Validate against native text above before flushing the independent Desktop view.
    const mediaMessages: JsonObject[] = [];
    const before = this.#mediaItem(projected.item);
    const delta =
      projected.item.type === "agentMessage" ? this.#agentMedia(projected.item.itemId).flush() : "";
    if (delta) {
      if (!projected.wireStarted) {
        mediaMessages.push(
          ...this.#flushOpenAgentMedia(projected.item.itemId, emittedAtMs),
          this.#startWireItem(projected, before, emittedAtMs),
        );
      }
      mediaMessages.push(this.#agentDelta(projected.item.itemId, delta, emittedAtMs));
    }
    const previous = projected.item;
    projected.item = { ...event.snapshot.item };
    if (
      projected.item.type === "commandExecution" &&
      projected.item.output === undefined &&
      previous.type === "commandExecution" &&
      previous.output !== undefined
    ) {
      projected.item = { ...projected.item, output: previous.output };
    } else if (
      projected.item.type === "toolExecution" &&
      projected.item.output === undefined &&
      previous.type === "toolExecution" &&
      previous.output !== undefined
    ) {
      projected.item = { ...projected.item, output: previous.output };
    }
    if (projected.item.type === "agentMessage" && this.#background.has(projected.item.itemId)) {
      projected.media = createAgentMedia(projected.item.text, this.#cwd);
      projected.media.flush();
    }
    projected.outcome = event.snapshot.outcome;
    const startedAtMs = projected.startedAtMs;
    if (startedAtMs === undefined) throw new Error("Codex Item completed without a start time");
    const durationMs = resolvedItemDurationMs(projected.item, startedAtMs, emittedAtMs);
    // Keep the presented form so snapshots and reads match the live wire Item.
    projected.item = withResolvedDuration(
      presentedItem(projected.item, projected.outcome),
      durationMs,
    );
    projected.durationMs = durationMs;
    if (itemFileChanges(projected.item) !== null) {
      const messages = this.#fileChangeUpdates(emittedAtMs);
      if (this.#completed && !this.#fileCompletionSent) {
        this.#fileCompletionSent = true;
        messages.push({
          method: "item/completed",
          emittedAtMs,
          params: {
            threadId: this.#threadId,
            turnId: this.#turnId,
            item: this.#projectItem(this.#fileSummary(), { status: "succeeded" }),
          },
        });
      }
      const summaryId = this.#fileItemId;
      return summaryId && summaryId !== projected.item.itemId
        ? { messages, settledWireItemId: summaryId }
        : { messages };
    }
    const completedItem = (item: JsonObject): JsonObject => ({
      method: "item/completed",
      emittedAtMs,
      params: {
        threadId: this.#threadId,
        turnId: this.#turnId,
        startedAtMs,
        completedAtMs: emittedAtMs,
        item,
      },
    });
    if (!projected.wireStarted) {
      if (event.snapshot.item.type === "webSearch") {
        return {
          messages: [
            this.#startWireItem(projected, projected.item, startedAtMs),
            completedItem(this.#projectItem(projected.item, projected.outcome)),
          ],
        };
      }
      if (projected.item.type === "toolExecution") {
        if (isTodoTool(projected.item.toolName)) {
          const plan =
            planFromTodoValue(projected.item.arguments) ?? planFromTodoValue(projected.item.output);
          return {
            messages:
              plan && (plan.plan.length > 0 || projected.outcome.status === "succeeded")
                ? [this.#planUpdated(plan, emittedAtMs)]
                : [],
          };
        }
      }
      return { messages: [] };
    }
    const messages = [
      ...mediaMessages,
      // Flush the tail held back while the paragraph could still change.
      ...(projected.item.type === "reasoning"
        ? this.#flushReasoningSummary(projected, emittedAtMs)
        : []),
      completedItem(
        projected.item.type === "reasoning" && projected.reasoningStream
          ? projectReasoningPreview(projected.item.itemId, projected.reasoningStream.parts())
          : // Codex Desktop replaces the Item on item/completed (and may defer collapsed live deltas),
            // so always include final aggregatedOutput even after outputDelta notifications.
            this.#projectItem(projected.item, projected.outcome),
      ),
    ];
    if (projected.item.type === "reasoning") {
      const reasoning = projected.item;
      messages.push(
        completedItem(
          projectReasoningTranscriptItem(reasoning, projected.outcome, this.#cwd, durationMs),
        ),
      );
    }
    return { messages };
  }

  #closeInteraction(event: InteractionClosedEvent, emittedAtMs: number): CodexTurnProjection {
    const interaction = this.#interactions.get(event.interactionId);
    if (!interaction) throw new Error("Host output closes an unknown Interaction");
    this.#interactions.delete(event.interactionId);
    if (interaction.type === "approval" || !interaction.syntheticItem) return { messages: [] };
    const projected = this.#activeItem(interaction.itemId);
    return this.#completeItem(
      {
        type: "item.completed",
        turnId: this.#turnId,
        snapshot: {
          item: projected.item,
          outcome:
            event.reason === "responded"
              ? { status: "succeeded" }
              : { status: "cancelled", reason: `Question ${event.reason}` },
        },
      },
      emittedAtMs,
    );
  }

  #completeTurn(event: TurnCompletedEvent, completedAtMs: number): CodexTurnProjection {
    this.#requireStarted();
    for (const interaction of this.#interactions.values()) {
      const hasOwner =
        interaction.type === "question"
          ? !interaction.syntheticItem && this.hasOpenDetachedTool(interaction.itemId)
          : false;
      if (event.outcome.status !== "succeeded" || !hasOwner)
        throw new Error("Host Turn completed with pending Interactions");
    }
    const active = [...this.#items.values()].filter(
      ({ item, outcome }) => outcome === null && !this.#detached.has(item.itemId),
    );
    if (active.length > 0) throw new Error("Host Turn completed with active Items");
    this.#completed = true;
    this.#terminalOutcome = event.outcome;
    const completedAt = Math.floor(completedAtMs / 1000);
    const error = turnError(event.outcome);
    const lastWireItemId = this.#wireItemOrder.at(-1);
    const lastVisible = lastWireItemId === undefined ? undefined : this.#items.get(lastWireItemId);
    const finalAnswer = inferredFinalAnswer(lastVisible, event.outcome.status === "succeeded");
    if (lastVisible && finalAnswer) lastVisible.item = finalAnswer;
    if (this.#fileItemId) this.#fileCompletionSent = true;
    const turn: JsonObject = {
      id: this.#turnId,
      status: turnStatus(event.outcome),
      // Current Codex sends Tool/File Change state through Item notifications only.
      items: [
        ...this.#projectInput(),
        ...this.#wireItemOrder.flatMap((itemId) => {
          const projected = this.#items.get(itemId);
          if (!projected) throw new Error("Host Turn contains an unknown Item");
          if (!projected.outcome) {
            if (this.#detached.has(itemId)) return [];
            throw new Error("Host Turn contains an incomplete Item");
          }
          if (!projected.wireStarted) return [];
          if (projected.item.type === "reasoning") {
            const reasoning = projected.item;
            return [
              projectItem(reasoning, projected.outcome, this.#cwd),
              projectReasoningTranscriptItem(
                reasoning,
                projected.outcome,
                this.#cwd,
                projected.durationMs ?? null,
              ),
            ];
          }
          if (projected.item.type === "userMessage") return [this.#projectItem(projected.item)];
          if (projected.item.type === "agentMessage") {
            return [this.#projectItem(projected.item, projected.outcome)];
          }
          return itemId === this.#fileItemId
            ? [projectItem(this.#fileSummary(), { status: "succeeded" }, this.#cwd)]
            : [];
        }),
      ],
      error,
      startedAt: this.#startedAt,
      completedAt,
      durationMs: Math.max(0, completedAtMs - this.#startedAtMs),
      itemsView: "full",
    };
    return {
      completedTurn: turn,
      messages: [
        ...(this.#fileItemId
          ? [
              {
                method: "item/completed",
                emittedAtMs: completedAtMs,
                params: {
                  threadId: this.#threadId,
                  turnId: this.#turnId,
                  item: projectItem(this.#fileSummary(), { status: "succeeded" }, this.#cwd),
                },
              },
            ]
          : []),
        // Desktop ignores Turn items on turn/completed and replaces an Item by id
        // on item/completed, so the inferred phase must arrive as a replacement.
        ...(lastVisible && finalAnswer
          ? [this.#completedItemReplay(lastVisible, completedAtMs)]
          : []),
        ...(error
          ? [
              {
                method: "error",
                params: {
                  error,
                  willRetry: false,
                  threadId: this.#threadId,
                  turnId: this.#turnId,
                },
              },
            ]
          : []),
        {
          method: "turn/completed",
          emittedAtMs: completedAtMs,
          params: { threadId: this.#threadId, turn },
        },
      ],
    };
  }

  #completedItemReplay(projected: ProjectedItem, emittedAtMs: number): JsonObject {
    const startedAtMs = projected.startedAtMs ?? emittedAtMs;
    return {
      method: "item/completed",
      emittedAtMs,
      params: {
        threadId: this.#threadId,
        turnId: this.#turnId,
        startedAtMs,
        completedAtMs: startedAtMs + (projected.durationMs ?? 0),
        item: this.#projectItem(projected.item, projected.outcome),
      },
    };
  }

  #projectInput(input = this.#input): JsonObject[] {
    return input.length === 0
      ? []
      : [
          {
            id: `${this.#turnId}-user`,
            type: "userMessage",
            clientId: this.#clientUserMessageId,
            content: projectUserInput(input),
          },
        ];
  }

  #flushOpenAgentMedia(beforeItemId: HostItemId, emittedAtMs: number): JsonObject[] {
    const messages: JsonObject[] = [];
    for (const projected of this.#items.values()) {
      if (projected.item.itemId === beforeItemId) break;
      if (
        projected.outcome !== null ||
        projected.item.type !== "agentMessage" ||
        projected.item.text.length === 0
      ) {
        continue;
      }
      const before = this.#mediaItem(projected.item);
      const delta = this.#agentMedia(projected.item.itemId).flush();
      if (!delta) continue;
      if (!projected.wireStarted)
        messages.push(this.#startWireItem(projected, before, emittedAtMs));
      messages.push(this.#agentDelta(projected.item.itemId, delta, emittedAtMs));
    }
    return messages;
  }

  #startWireItem(projected: ProjectedItem, item: HostItem, startedAtMs: number): JsonObject {
    if (projected.wireStarted) throw new Error("Codex Item started more than once");
    projected.wireStarted = true;
    projected.startedAtMs = startedAtMs;
    if (!projected.orderReserved) this.#wireItemOrder.push(item.itemId);
    return {
      method: "item/started",
      emittedAtMs: startedAtMs,
      params: {
        threadId: this.#threadId,
        turnId: this.#turnId,
        startedAtMs,
        item:
          item.type === "agentMessage"
            ? projectItem(item, null, this.#cwd, this.#threadId)
            : this.#projectItem(item, null),
      },
    };
  }

  #projectItem(item: HostItem, outcome: HostItemOutcome | null = null): JsonObject {
    if (item.type === "userMessage")
      return projectUserMessage(item, this.#userMessageClientIds.get(item.itemId) ?? null);
    const mediaItem = this.#mediaItem(item);
    return {
      ...projectItem(mediaItem, outcome, this.#cwd, this.#threadId),
      ...(item.type === "agentMessage" &&
      mediaItem.type === "agentMessage" &&
      mediaItem.text !== item.text
        ? { codexhostNativeText: item.text }
        : {}),
    };
  }

  #agentMedia(itemId: HostItemId): ReturnType<typeof createAgentMedia> {
    const media = this.#items.get(itemId)?.media;
    if (!media) throw new Error("Agent Item media projection state is missing");
    return media;
  }

  #mediaItem(item: HostItem): HostItem {
    return item.type === "agentMessage"
      ? { ...item, text: this.#agentMedia(item.itemId).text }
      : item;
  }

  #agentDelta(itemId: HostItemId, delta: string, emittedAtMs: number): JsonObject {
    return {
      method: "item/agentMessage/delta",
      emittedAtMs,
      params: { threadId: this.#threadId, turnId: this.#turnId, itemId, delta },
    };
  }

  #startReasoningTranscript(
    item: Extract<HostItem, { type: "reasoning" }>,
    startedAtMs: number,
  ): JsonObject {
    return {
      method: "item/started",
      emittedAtMs: startedAtMs,
      params: {
        threadId: this.#threadId,
        turnId: this.#turnId,
        startedAtMs,
        item: projectReasoningTranscriptItem({ ...item, text: "" }, null, this.#cwd),
      },
    };
  }

  #reasoningOutputDelta(itemId: HostItemId, delta: string, emittedAtMs: number): JsonObject {
    return {
      method: "item/commandExecution/outputDelta",
      emittedAtMs,
      params: {
        threadId: this.#threadId,
        turnId: this.#turnId,
        itemId,
        delta,
      },
    };
  }

  #openReasoningPreview(projected: ProjectedItem): JsonObject | null {
    // Reads must agree with the already streamed preview, not settle its title early.
    return projected.item.type === "reasoning" && projected.outcome === null
      ? projectReasoningPreview(projected.item.itemId, projected.reasoningStream?.parts() ?? [])
      : null;
  }

  #flushReasoningSummary(projected: ProjectedItem, emittedAtMs: number): JsonObject[] {
    if (projected.item.type !== "reasoning" || !projected.wireStarted) {
      throw new Error("Host Reasoning update precedes its Item start");
    }
    const stream = projected.reasoningStream;
    if (!stream) throw new Error("Reasoning summary stream state is missing");
    return this.#reasoningSummaryMessages(projected.item.itemId, stream.flush(), emittedAtMs);
  }

  #reasoningSummaryMessages(
    hostItemId: HostItemId,
    ops: readonly ReasoningSummaryOp[],
    emittedAtMs: number,
  ): JsonObject[] {
    if (ops.length === 0) return [];
    const itemId = reasoningPreviewItemId(hostItemId);
    return ops.map((op) =>
      op.type === "partAdded"
        ? {
            method: "item/reasoning/summaryPartAdded",
            emittedAtMs,
            params: {
              threadId: this.#threadId,
              turnId: this.#turnId,
              itemId,
              summaryIndex: op.summaryIndex,
            },
          }
        : {
            method: "item/reasoning/summaryTextDelta",
            emittedAtMs,
            params: {
              threadId: this.#threadId,
              turnId: this.#turnId,
              itemId,
              delta: op.delta,
              summaryIndex: op.summaryIndex,
            },
          },
    );
  }

  #planUpdated(
    plan: {
      explanation: string | null;
      plan: { step: string; status: "pending" | "inProgress" | "completed" }[];
    },
    emittedAtMs = this.#startedAtMs,
  ): JsonObject {
    return {
      method: "turn/plan/updated",
      emittedAtMs,
      params: {
        threadId: this.#threadId,
        turnId: this.#turnId,
        explanation: plan.explanation,
        plan: plan.plan,
      },
    };
  }

  #fileSummary(): Extract<HostItem, { type: "fileChange" }> {
    // ponytail: recompute per update; cache contributions if large Turns make this costly.
    const summary = summarizeHostFiles([...this.#items.values()], this.#cwd);
    if (!summary) throw new Error("File summary requested without a file Item");
    return this.#fileItemId ? { ...summary, itemId: this.#fileItemId } : summary;
  }

  #fileChangeUpdates(emittedAtMs: number): JsonObject[] {
    const summary = this.#fileSummary();
    const messages: JsonObject[] = [];
    if (!this.#fileItemId) {
      this.#fileItemId = summary.itemId;
      const source = this.#items.get(summary.itemId);
      if (!source) throw new Error("File summary references an unknown Item");
      messages.push(
        ...this.#flushOpenAgentMedia(summary.itemId, emittedAtMs),
        this.#startWireItem(source, summary, emittedAtMs),
      );
    }
    const projectedChanges = projectFileChanges(summary.changes);
    return [
      ...messages,
      {
        method: "item/fileChange/patchUpdated",
        params: {
          threadId: this.#threadId,
          turnId: this.#turnId,
          itemId: this.#fileItemId,
          changes: projectedChanges,
        },
      },
      {
        method: "turn/diff/updated",
        params: {
          threadId: this.#threadId,
          turnId: this.#turnId,
          diff: diffText(summary.changes),
        },
      },
    ];
  }

  #hasDetachedFileChangeOwner(item: HostItem): boolean {
    return (
      item.type === "fileChange" &&
      !!item.sourceItemIds?.length &&
      item.sourceItemIds.every((itemId) => this.hasOpenDetachedTool(itemId))
    );
  }

  #requireTerminalInteraction(itemId?: HostItemId): void {
    if (!this.#completed) return;
    if (this.#terminalOutcome?.status !== "succeeded")
      throw new Error("Host Interaction follows a non-successful Turn terminal event");
    if (itemId === undefined || !this.hasOpenDetachedTool(itemId))
      throw new Error("Host Interaction follows the Turn terminal event");
  }

  #activeItem(itemId: HostItemId): ProjectedItem {
    const projected = this.#items.get(itemId);
    if (!projected) throw new Error("Host output references an unknown Item");
    if (projected.outcome) throw new Error("Host output follows the Item terminal event");
    return projected;
  }

  #requireStarted(): void {
    if (!this.#started) throw new Error("Host Item or terminal output precedes turn.started");
  }
}
