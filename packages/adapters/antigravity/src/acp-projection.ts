import { createHash } from "node:crypto";

import type {
  AvailableCommand,
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import type {
  HostApprovalAction,
  HostApprovalInteraction,
  HostEvent,
  HostFileChange,
  HostItem,
  HostItemOutcome,
  HostItemSnapshot,
  HostQuestion,
  HostQuestionInteraction,
  HostQuestionResponse,
  HostSubagentState,
  HostTurnSnapshot,
  SubagentConfiguration,
} from "@codexhost/harness-adapter";
import { mergeLiveHarnessCommands, subagentConfiguration } from "@codexhost/harness-adapter";
import {
  hostItemIdSchema,
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
  nativeTurnRefSchema,
  type HarnessCommandCatalog,
  type HostInteractionId,
  type HostItemId,
  type HostTurnId,
  type JsonValue,
} from "@codexhost/shared-contracts";
import { createTwoFilesPatch } from "diff";

import type { AntigravityAcpConfigOption, AntigravityAcpEvent } from "./acp-types.js";
import { safeSplitAntigravityModelAndEffort } from "./model-catalog.js";
import type { NativeCompactionEvent, NativeReplayEvent } from "./native-replay.js";
import { visiblePlannerText } from "./reply-text.js";
import {
  isDiscoveredAntigravitySkill,
  type DiscoveredAntigravitySkills,
} from "./skill-discovery.js";
import { ANTIGRAVITY_COMMAND_CATALOG } from "./slash-commands.js";
import {
  antigravityStepTodos,
  compactToolName,
  displayPath,
  isAntigravityFileMutatingTool,
  replayedNativeFileChange,
  synthesizeAntigravityCommand,
} from "./tool-projection.js";

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function bodyText(content: unknown): string {
  return (Array.isArray(content) ? content : [])
    .map((part) => {
      const block = record(part);
      return text((block.type === "content" ? record(block.content) : block).text);
    })
    .filter(Boolean)
    .join("\n");
}

function isDaemonToolInput(args: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  let raw: Record<string, unknown>;
  if (typeof args === "string") {
    try {
      raw = record(JSON.parse(args));
    } catch {
      return false;
    }
  } else {
    raw = record(args);
  }
  if (raw.IsDaemon === true || raw.isDaemon === true) return true;
  for (const wrapper of ["input", "arguments", "params", "parameters"] as const) {
    if (raw[wrapper] !== undefined && isDaemonToolInput(raw[wrapper], depth + 1)) return true;
  }
  return false;
}

function firstText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return "";
}

function firstNonEmptyLine(value: string, maxLength: number): string {
  for (const rawLine of value.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    // Count code points, as the host's other clamps do, so the cut never keeps half of an
    // emoji's surrogate pair.
    const characters = Array.from(trimmed);
    return characters.length <= maxLength
      ? trimmed
      : `${characters.slice(0, maxLength - 1).join("")}…`;
  }
  return "";
}

function unwrapSubagentInput(args: unknown, depth = 0): Record<string, unknown> {
  if (depth > 6) return {};
  let raw: Record<string, unknown>;
  if (typeof args === "string") {
    try {
      raw = record(JSON.parse(args));
    } catch {
      return {};
    }
  } else {
    raw = record(args);
  }
  const subagentsList = Array.isArray(raw.Subagents)
    ? raw.Subagents
    : Array.isArray(raw.subagents)
      ? raw.subagents
      : undefined;
  const firstSpec = subagentsList && subagentsList.length > 0 ? record(subagentsList[0]) : {};
  for (const wrapper of ["input", "arguments", "params", "parameters"] as const) {
    if (raw[wrapper] !== undefined) {
      const nested = unwrapSubagentInput(raw[wrapper], depth + 1);
      if (Object.keys(nested).length > 0) return { ...firstSpec, ...raw, ...nested };
    }
  }
  return Object.keys(firstSpec).length > 0 ? { ...raw, ...firstSpec } : raw;
}

export interface AntigravityElicitationQuestionMapping {
  questionId: string;
  selectKey: string;
  otherKey?: string;
  multiSelect: boolean;
  optionValueToConst: ReadonlyMap<string, string>;
}
export interface AntigravityElicitationFieldMap {
  questions: readonly AntigravityElicitationQuestionMapping[];
}

export function projectAcpSessionUpdate(
  rawUpdate: Record<string, unknown>,
): AntigravityAcpEvent | null {
  switch (rawUpdate.sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const content = record(rawUpdate.content);
      if (content.type !== "text") return null;
      const type =
        rawUpdate.sessionUpdate === "user_message_chunk"
          ? "user.text"
          : rawUpdate.sessionUpdate === "agent_message_chunk"
            ? "agent.text"
            : "agent.thought";
      return { type, text: text(content.text) };
    }
    case "tool_call":
    case "tool_call_update": {
      const tool = { ...rawUpdate };
      delete tool.sessionUpdate;
      return {
        ...tool,
        type: rawUpdate.sessionUpdate === "tool_call" ? "tool.call" : "tool.update",
        toolCallId: text(rawUpdate.toolCallId),
        ...(rawUpdate.sessionUpdate === "tool_call"
          ? { name: text(rawUpdate.name) || text(rawUpdate.title) || "Tool" }
          : {}),
        ...(rawUpdate.args !== undefined || rawUpdate.rawInput !== undefined
          ? { args: rawUpdate.args ?? rawUpdate.rawInput }
          : {}),
      } as Extract<AntigravityAcpEvent, { type: "tool.call" | "tool.update" }>;
    }
    case "usage_update":
      return {
        type: "usage.context",
        used: rawUpdate.used as number,
        size: rawUpdate.size as number,
      };
    case "config_option_update":
      return {
        type: "config.update",
        configOptions: rawUpdate.configOptions as AntigravityAcpConfigOption[],
      };
    case "current_mode_update":
      return { type: "mode.update", currentModeId: text(rawUpdate.currentModeId) };
    case "available_commands_update":
      return {
        type: "commands.update",
        commands: rawUpdate.availableCommands as AvailableCommand[],
      };
    case "session_info_update":
      return {
        type: "session.info",
        ...(typeof rawUpdate.title === "string" ? { title: rawUpdate.title } : {}),
      };
    default:
      return null;
  }
}

export function projectAcpApprovalInteraction(params: {
  interactionId: HostInteractionId;
  sessionId: string;
  turnId: HostTurnId;
  cwd: string;
  request: RequestPermissionRequest;
}): { interaction: HostApprovalInteraction; actionToOptionId: ReadonlyMap<string, string> } {
  const { toolCall, options } = params.request;
  const name = toolCall.name ?? toolCall.title ?? "Tool";
  const effects: Record<string, HostApprovalAction["effect"]> = {
    allow_once: "allowOnce",
    allow_always: "allowAlways",
    allow_session: "allowForSession",
    reject_once: "deny",
    reject_always: "deny",
  };
  const actionToOptionId = new Map<string, string>();
  const actions = options.flatMap((option) => {
    const effect = effects[option.kind];
    if (!effect) return [];
    actionToOptionId.set(option.optionId, option.optionId);
    return [{ id: option.optionId, label: option.name, effect }];
  });
  const input = record(toolCall).args ?? toolCall.rawInput;
  const command = synthesizeAntigravityCommand(
    toolCall.kind === "execute" ? "run_command" : name,
    input,
    params.cwd,
  );
  const category =
    toolCall.kind === "execute" || command
      ? "Command execution"
      : toolCall.kind === "edit" ||
          toolCall.kind === "delete" ||
          isAntigravityFileMutatingTool(name)
        ? "File modification"
        : "Tool execution";
  const description =
    command?.command ??
    (bodyText(toolCall.content) || (input === undefined ? "" : JSON.stringify(input)));
  return {
    interaction: {
      type: "approval",
      interactionId: params.interactionId,
      turnId: params.turnId,
      title: `${category}: ${toolCall.title || name}`,
      ...(description ? { description: description.slice(0, 16_000) } : {}),
      subject: { type: "nativeAction" },
      actions,
    },
    actionToOptionId,
  };
}

export function buildAcpPermissionResponse(params: {
  actionId: string;
  actionToOptionId: ReadonlyMap<string, string>;
}): RequestPermissionResponse {
  const optionId = params.actionToOptionId.get(params.actionId);
  return optionId
    ? { outcome: { outcome: "selected", optionId } }
    : { outcome: { outcome: "cancelled" } };
}

export function projectAcpQuestionInteraction(params: {
  interactionId: HostInteractionId;
  sessionId: string;
  turnId: HostTurnId;
  itemId?: HostItemId;
  request: CreateElicitationRequest;
  rawQuestions?: unknown;
}): { interaction: HostQuestionInteraction; fieldMap: AntigravityElicitationFieldMap } {
  const request = record(params.request);
  if (request.mode !== "form") throw new Error("Antigravity elicitation requires form mode");
  const schema = record(request.requestedSchema);
  const properties = record(schema.properties);
  const required = Array.isArray(schema.required)
    ? new Set(schema.required as string[])
    : undefined;
  const rawQuestions = Array.isArray(params.rawQuestions) ? params.rawQuestions : [];
  const mappings: AntigravityElicitationQuestionMapping[] = [];
  const questions: HostQuestion[] = [];
  for (const [key, value] of Object.entries(properties)) {
    if (key.endsWith("_other") && properties[key.slice(0, -6)]) continue;
    const prop = record(value);
    const raw = record(rawQuestions[questions.length]);
    const multiple = prop.type === "array";
    const choices = multiple ? record(prop.items) : prop;
    const variants = choices.oneOf ?? choices.anyOf ?? choices.enum;
    const rawOptions = Array.isArray(raw.options) ? raw.options : [];
    const optionValueToConst = new Map<string, string>();
    const options = (Array.isArray(variants) ? variants : []).map((variant, index) => {
      const entry = record(variant);
      const native = typeof variant === "string" ? variant : text(entry.const);
      const detail = record(rawOptions[index]);
      optionValueToConst.set(native, native);
      const description = text(entry.description) || text(detail.description);
      return {
        value: native,
        label: text(entry.title) || text(detail.label) || native,
        ...(description ? { description } : {}),
      };
    });
    const prompt =
      text(prop.title) ||
      text(raw.question) ||
      text(prop.description) ||
      text(request.message) ||
      key;
    const otherKey = properties[`${key}_other`] ? `${key}_other` : undefined;
    const optional = required ? !required.has(key) : true;
    mappings.push({
      questionId: key,
      selectKey: key,
      ...(otherKey ? { otherKey } : {}),
      multiSelect: multiple,
      optionValueToConst,
    });
    questions.push(
      options.length
        ? {
            id: key,
            type: "choice",
            prompt,
            options,
            multiple,
            allowOther: !!otherKey,
            optional,
          }
        : {
            id: key,
            type: "text",
            prompt,
            multiline: false,
            secret: prop.format === "password",
            optional,
          },
    );
  }
  return {
    interaction: {
      type: "question",
      interactionId: params.interactionId,
      turnId: params.turnId,
      ...(params.itemId ? { itemId: params.itemId } : {}),
      title: text(schema.title) || text(request.message) || "Question",
      questions,
    },
    fieldMap: { questions: mappings },
  };
}

export function buildAcpElicitationResponse(params: {
  response: HostQuestionResponse;
  fieldMap: AntigravityElicitationFieldMap;
}): CreateElicitationResponse {
  if (params.response.cancelled) return { action: "cancel" };
  const content: Record<string, unknown> = {};
  for (const field of params.fieldMap.questions) {
    const answers = params.response.answers[field.questionId] ?? [];
    const values = answers.flatMap((answer) => {
      const native = field.optionValueToConst.get(answer);
      return native === undefined ? [] : [native];
    });
    if (field.optionValueToConst.size === 0) content[field.selectKey] = answers[0] ?? "";
    else if (field.multiSelect) content[field.selectKey] = values;
    else if (values[0] !== undefined) content[field.selectKey] = values[0];
    if (field.otherKey)
      content[field.otherKey] = answers
        .filter((answer) => !field.optionValueToConst.has(answer))
        .join("\n");
  }
  return { action: "accept", content };
}

export interface AntigravityToolTrackerOptions {
  turnId: HostTurnId;
  cwd: string;
  outputLimit?: number;
  replayNativeFileChanges?: boolean;
  parentConfiguration?: SubagentConfiguration;
  emit: (event: HostEvent) => void;
  onSubagentSpawned?: (subagentId: string, item: HostItemSnapshot) => void;
  readNativeToolOutput?: (toolCallId: string) => string | undefined;
}
type ToolEvent = Extract<AntigravityAcpEvent, { type: "tool.call" | "tool.update" }>;
interface ToolState {
  event: ToolEvent;
  item: HostItem | null;
  readonly deferSteps: boolean;
  snapshot?: HostItemSnapshot;
  detached?: boolean;
  diffItem?: Extract<HostItem, { type: "fileChange" }>;
  diffSnapshot?: HostItemSnapshot;
}
const uuidPattern = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/iu;
const exactUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const backgroundSubagentOutputPattern = /\bCreated the following subagents?:/iu;
const succeeded: HostItemOutcome = { status: "succeeded" };

function isSwarmAddTool(name: string, input: Record<string, unknown>): boolean {
  if (compactToolName(name) !== "swarm") return false;
  return firstText(input.action, input.Action).toLowerCase() === "add";
}

function isSubagentToolCall(name: string, input: Record<string, unknown>): boolean {
  const compact = compactToolName(name);
  return compact === "invokesubagent" || compact === "sendmessage" || isSwarmAddTool(name, input);
}

interface ParsedSwarmAddOutput {
  workers: Array<{ nativeSubagentId: string; name?: string }>;
  model?: string;
}

function parseJsonObjectText(value: string): Record<string, unknown> | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const candidates = [trimmed];
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (
    firstBrace >= 0 &&
    lastBrace > firstBrace &&
    (firstBrace > 0 || lastBrace < trimmed.length - 1)
  ) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function parseSwarmAddOutput(rawOutput: unknown, fullOutput: string): ParsedSwarmAddOutput {
  const parsed =
    rawOutput !== null && typeof rawOutput === "object" && !Array.isArray(rawOutput)
      ? (rawOutput as Record<string, unknown>)
      : parseJsonObjectText(typeof rawOutput === "string" ? rawOutput : fullOutput);
  if (!parsed) return { workers: [] };
  const model = firstText(parsed.model);
  const workers: Array<{ nativeSubagentId: string; name?: string }> = [];
  const seen = new Set<string>();
  const addWorker = (rawId: unknown, rawName: unknown) => {
    if (typeof rawId !== "string") return;
    const id = rawId.trim();
    if (!exactUuidPattern.test(id)) return;
    const key = id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const workerName = firstText(rawName);
    workers.push({ nativeSubagentId: id, ...(workerName ? { name: workerName } : {}) });
  };
  if (Array.isArray(parsed.conversation_ids)) {
    const names = Array.isArray(parsed.names) ? parsed.names : [];
    for (let i = 0; i < parsed.conversation_ids.length; i += 1) {
      addWorker(parsed.conversation_ids[i], names[i]);
    }
  } else {
    addWorker(parsed.conversation_id ?? parsed.conversationId, parsed.name);
  }
  return { workers, ...(model ? { model } : {}) };
}

function resolveSwarmSubagentConfiguration(
  outputModel: string | undefined,
  inputConfiguration: SubagentConfiguration,
  parentConfiguration: SubagentConfiguration | undefined,
): SubagentConfiguration {
  const rawModel = outputModel || inputConfiguration.model;
  if (!rawModel) {
    return { ...parentConfiguration, ...inputConfiguration };
  }
  const split = safeSplitAntigravityModelAndEffort(rawModel);
  const model = split?.modelRef.id ?? rawModel;
  const reasoningEffort = split?.effort ?? inputConfiguration.reasoningEffort;
  return {
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

function mergeToolEvent(existing: ToolEvent | undefined, incoming: ToolEvent): ToolEvent {
  if (!existing) return incoming;
  return {
    ...existing,
    ...Object.fromEntries(Object.entries(incoming).filter(([, value]) => value !== undefined)),
    ...(incoming.args !== undefined || incoming.rawInput !== undefined
      ? { args: incoming.args ?? incoming.rawInput }
      : {}),
  } as ToolEvent;
}

function rawOutputExitCode(rawOutput: unknown): number | undefined {
  const raw = record(rawOutput);
  const candidate = raw.exit_code ?? raw.exitCode;
  return typeof candidate === "number" && Number.isInteger(candidate) ? candidate : undefined;
}

function toolFullOutput(tool: ToolEvent): string {
  if (tool.rawOutput === undefined) return bodyText(tool.content);
  if (typeof tool.rawOutput === "string") return tool.rawOutput;
  const raw = record(tool.rawOutput);
  const keys = Object.keys(raw);
  if (
    typeof raw.output === "string" &&
    keys.every((key) => key === "output" || key === "exit_code" || key === "exitCode")
  ) {
    return raw.output || bodyText(tool.content);
  }
  return JSON.stringify(tool.rawOutput);
}

function extractNativeSubagentId(
  rawOutput: unknown,
  fullOutput: string,
  subagentInput: Record<string, unknown>,
): string | undefined {
  const result = record(rawOutput);
  return (
    uuidPattern.exec(
      firstText(
        result.subagent_id,
        result.agent_id,
        result.session_id,
        result.cascade_id,
        result.conversation_id,
        result.conversationId,
        result.subagentId,
        result.agentId,
      ),
    )?.[0] ??
    uuidPattern.exec(fullOutput)?.[0] ??
    uuidPattern.exec(
      firstText(
        subagentInput.subagent_id,
        subagentInput.agent_id,
        subagentInput.session_id,
        subagentInput.SubagentId,
        subagentInput.AgentId,
        subagentInput.SessionId,
        subagentInput.CascadeId,
        subagentInput.ConversationId,
        subagentInput.Recipient,
        subagentInput.recipient,
      ),
    )?.[0]
  );
}

export class AntigravityToolTracker {
  #tools = new Map<string, ToolState>();
  #spawned = new Set<string>();
  constructor(private readonly options: AntigravityToolTrackerOptions) {}

  rawToolInput(toolCallId: string): unknown {
    const event = this.#tools.get(toolCallId)?.event;
    return event?.args ?? event?.rawInput;
  }

  needsNativeSubagentLookup(event: ToolEvent): boolean {
    if (event.status !== "completed") return false;
    const state = this.#tools.get(event.toolCallId);
    if (state?.snapshot) return false;
    const merged = mergeToolEvent(state?.event, event);
    const name = merged.name ?? merged.title ?? "";
    const subagentInput = unwrapSubagentInput(merged.args ?? merged.rawInput);
    if (!isSubagentToolCall(name, subagentInput)) return false;
    const fullOutput = toolFullOutput(merged);
    if (isSwarmAddTool(name, subagentInput)) {
      return parseSwarmAddOutput(merged.rawOutput, fullOutput).workers.length === 0;
    }
    return !extractNativeSubagentId(merged.rawOutput, fullOutput, subagentInput);
  }

  activeToolItemId(toolCallId: string): HostItemId | undefined {
    const state = this.#tools.get(toolCallId);
    return state && !state.snapshot && state.item?.type === "toolExecution"
      ? state.item.itemId
      : undefined;
  }

  hasActiveNonDaemonTools(): boolean {
    for (const state of this.#tools.values()) {
      if (state.snapshot || state.detached) continue;
      const compactName = compactToolName(state.event.name ?? state.event.title ?? "");
      if (compactName === "schedule") continue;
      const args = state.event.args ?? state.event.rawInput;
      if (state.item?.type === "commandExecution" && isDaemonToolInput(args)) continue;
      return true;
    }
    return false;
  }

  handleToolEvent(event: ToolEvent): void {
    let state = this.#tools.get(event.toolCallId);
    if (state?.snapshot) return;
    const previous = state?.item;
    if (!state) {
      state = { event, item: null, deferSteps: (event.name ?? event.title) === "update_steps" };
      this.#tools.set(event.toolCallId, state);
    } else state.event = mergeToolEvent(state.event, event);
    const tool = state.event;
    const name = tool.name ?? tool.title ?? "Tool";
    const itemId = hostItemIdSchema.parse(
      `tool-${this.options.turnId}-${createHash("sha256").update(event.toolCallId).digest("hex").slice(0, 20)}`,
    );
    const args = tool.args ?? tool.rawInput;
    let fullOutput = toolFullOutput(tool);
    const limit = this.options.outputLimit ?? 64_000;
    let output = fullOutput.slice(0, limit);
    const terminal = tool.status === "completed" || tool.status === "failed";
    const failed = tool.status === "failed";
    const outcome: HostItemOutcome = failed
      ? {
          status: "failed",
          error: { code: "nativeFailure", message: output || `${name} failed`, retryable: false },
        }
      : succeeded;
    const compactName = compactToolName(name);
    const isSchedule = compactName === "schedule";
    const command = isSchedule
      ? null
      : synthesizeAntigravityCommand(
          tool.kind === "execute" ? "run_command" : name,
          args,
          this.options.cwd,
        );
    const subagentInput = unwrapSubagentInput(args);
    const swarmAdd = isSwarmAddTool(name, subagentInput);
    if (
      !state.deferSteps &&
      !isSchedule &&
      (command || tool.kind === "execute" || compactName === "runcommand")
    ) {
      state.item = {
        type: "commandExecution",
        itemId,
        command: command?.command ?? tool.title ?? name,
        cwd: command?.cwd ?? this.options.cwd,
        ...(fullOutput
          ? { output, ...(fullOutput.length > limit ? { outputTruncated: true } : {}) }
          : {}),
        ...(terminal ? { exitCode: rawOutputExitCode(tool.rawOutput) ?? (failed ? 1 : 0) } : {}),
      };
    } else if (isSubagentToolCall(name, subagentInput)) {
      const nativeConfiguration = subagentConfiguration(subagentInput);
      const prompt = firstText(
        subagentInput.Prompt,
        subagentInput.prompt,
        subagentInput.Brief,
        subagentInput.brief,
        subagentInput.Message,
        subagentInput.message,
        subagentInput.Task,
        subagentInput.task,
      );
      const roleLabel = firstText(
        subagentInput.Role,
        subagentInput.role,
        subagentInput.Description,
        subagentInput.description,
        subagentInput.Title,
        subagentInput.title,
        subagentInput.Name,
        subagentInput.name,
      );
      const typeName = firstText(
        subagentInput.TypeName,
        subagentInput.typeName,
        subagentInput.type_name,
        subagentInput.subagent_type,
        subagentInput.subagentType,
        subagentInput.agent_type,
        subagentInput.agentType,
      );
      const explicitToolTitle =
        tool.title &&
        compactToolName(tool.title) !== compactName &&
        !(swarmAdd && compactToolName(tool.title) === "runswarm")
          ? tool.title.trim()
          : "";
      const promptHeadline = firstNonEmptyLine(prompt, 80);
      if (swarmAdd) {
        let swarmOutput = parseSwarmAddOutput(tool.rawOutput, fullOutput);
        if (
          swarmOutput.workers.length === 0 &&
          terminal &&
          !failed &&
          this.options.readNativeToolOutput
        ) {
          const fallbackOutput = this.options.readNativeToolOutput(event.toolCallId);
          if (fallbackOutput) {
            tool.rawOutput = fallbackOutput;
            fullOutput = fallbackOutput;
            output = fullOutput.slice(0, limit);
            swarmOutput = parseSwarmAddOutput(fallbackOutput, fullOutput);
          }
        }
        const swarmConfig = resolveSwarmSubagentConfiguration(
          swarmOutput.model,
          nativeConfiguration,
          this.options.parentConfiguration,
        );
        const fallbackDescription =
          roleLabel || explicitToolTitle || promptHeadline || "Antigravity Swarm Worker";
        const continuesInBackground = Boolean(
          this.options.onSubagentSpawned && swarmOutput.workers.length > 0,
        );
        const status: HostSubagentState["status"] = failed
          ? "failed"
          : terminal && !continuesInBackground
            ? "completed"
            : "running";
        const subagents: HostSubagentState[] =
          swarmOutput.workers.length > 0
            ? swarmOutput.workers.map((worker) => ({
                subagentId: worker.nativeSubagentId,
                nativeSubagentId: worker.nativeSubagentId,
                description: worker.name || fallbackDescription,
                role: "worker",
                ...swarmConfig,
                background: true,
                status,
                ...(failed && output ? { resultSummary: output } : {}),
              }))
            : [
                {
                  subagentId: event.toolCallId,
                  description: fallbackDescription,
                  role: "worker",
                  ...swarmConfig,
                  background: true,
                  status,
                  ...(output ? { resultSummary: output } : {}),
                },
              ];
        state.item = {
          type: "subagentDelegation",
          itemId,
          operation: "spawn",
          ...(prompt ? { prompt } : {}),
          subagents,
        };
        for (const worker of swarmOutput.workers) {
          const observationKey = `${event.toolCallId}:${worker.nativeSubagentId}`;
          if (!this.#spawned.has(observationKey)) {
            this.#spawned.add(observationKey);
            this.options.onSubagentSpawned?.(worker.nativeSubagentId, {
              item: state.item,
              outcome,
            });
          }
        }
      } else {
        let nativeId = extractNativeSubagentId(tool.rawOutput, fullOutput, subagentInput);
        if (!nativeId && terminal && !failed && this.options.readNativeToolOutput) {
          const fallbackOutput = this.options.readNativeToolOutput(event.toolCallId);
          if (fallbackOutput) {
            tool.rawOutput = fallbackOutput;
            fullOutput = fallbackOutput;
            output = fullOutput.slice(0, limit);
            nativeId = extractNativeSubagentId(fallbackOutput, fullOutput, subagentInput);
          }
        }
        const description =
          roleLabel || explicitToolTitle || promptHeadline || typeName || "Antigravity Subagent";
        const subagentRole =
          typeName && typeName !== description
            ? typeName
            : firstText(subagentInput.Role, subagentInput.role) !== description
              ? firstText(subagentInput.Role, subagentInput.role)
              : undefined;
        const backgroundLaunch =
          subagentInput.run_in_background === true ||
          subagentInput.RunInBackground === true ||
          (compactName === "invokesubagent" && backgroundSubagentOutputPattern.test(fullOutput));
        const continuesInBackground = Boolean(
          this.options.onSubagentSpawned && nativeId && backgroundLaunch,
        );
        state.item = {
          type: "subagentDelegation",
          itemId,
          operation: compactToolName(name) === "sendmessage" ? "send" : "spawn",
          ...(prompt ? { prompt } : {}),
          subagents: [
            {
              subagentId: nativeId ?? event.toolCallId,
              ...(nativeId ? { nativeSubagentId: nativeId } : {}),
              description,
              ...(subagentRole ? { role: subagentRole } : {}),
              ...this.options.parentConfiguration,
              ...nativeConfiguration,
              background: backgroundLaunch,
              status: failed
                ? "failed"
                : terminal && !continuesInBackground
                  ? "completed"
                  : "running",
              ...(output ? { resultSummary: output } : {}),
            },
          ],
        };
        const observationKey = `${event.toolCallId}:${nativeId}`;
        if (nativeId && !this.#spawned.has(observationKey)) {
          this.#spawned.add(observationKey);
          this.options.onSubagentSpawned?.(nativeId, { item: state.item, outcome });
        }
      }
    } else {
      state.item = {
        type: "toolExecution",
        itemId,
        toolName: name,
        arguments: (args ?? null) as JsonValue,
        ...(fullOutput
          ? {
              output: {
                content: [{ type: "text", text: output }],
                ...(fullOutput.length > limit ? { truncated: true } : {}),
              },
            }
          : {}),
      };
    }
    if (!previous) {
      // Reserve the native call position without publishing unconfirmed steps.
      // Completion supplies either the accepted list or the original tool card.
      this.#emit({
        type: "item.started",
        turnId: this.options.turnId,
        item: state.deferSteps
          ? { type: "toolExecution", itemId, toolName: "TodoWrite", arguments: {} }
          : state.item,
      });
    } else if (
      state.item.type === "commandExecution" &&
      state.item.output &&
      previous.type === "commandExecution"
    ) {
      const delta = state.item.output.startsWith(previous.output ?? "")
        ? state.item.output.slice(previous.output?.length ?? 0)
        : state.item.output;
      if (delta)
        this.#emit({
          type: "item.updated",
          turnId: this.options.turnId,
          itemId,
          update: { type: "output.append", text: delta },
        });
    } else if (!state.deferSteps && state.item.type === "toolExecution" && state.item.output)
      this.#emit({
        type: "item.updated",
        turnId: this.options.turnId,
        itemId,
        update: { type: "output.replace", output: state.item.output },
      });
    else if (state.item.type === "subagentDelegation")
      this.#emit({
        type: "item.updated",
        turnId: this.options.turnId,
        itemId,
        update: { type: "subagents.replace", subagents: state.item.subagents },
      });
    if (!state.deferSteps) this.#diff(state, tool.content, limit);
    if (this.options.replayNativeFileChanges && tool.status === "completed" && !state.diffItem) {
      const change = replayedNativeFileChange(name, args, this.options.cwd, limit);
      if (change) this.#setDiff(state, [change]);
    }
    if (terminal) this.#complete(state, outcome);
  }

  #diff(state: ToolState, content: unknown, limit: number): void {
    if (!Array.isArray(content) || !state.item) return;
    const changes: HostFileChange[] = content.flatMap((value) => {
      const diff = record(value);
      if (diff.type !== "diff") return [];
      const path = displayPath(text(diff.path), this.options.cwd)?.path;
      if (!path) return [];
      const oldText = text(diff.oldText);
      const newText = text(diff.newText);
      const kind = diff.oldText == null ? "add" : diff.newText == null ? "delete" : "update";
      const patch = createTwoFilesPatch(
        kind === "add" ? "/dev/null" : path,
        kind === "delete" ? "/dev/null" : path,
        oldText,
        newText,
        undefined,
        undefined,
        { context: 3 },
      );
      return [
        {
          path,
          kind,
          unifiedDiff:
            patch.length > limit ? `${patch.slice(0, limit)}\n[diff truncated]\n` : patch,
        },
      ];
    });
    this.#setDiff(state, changes);
  }

  #setDiff(state: ToolState, changes: HostFileChange[]): void {
    if (!changes.length || !state.item) return;
    const previous = state.diffItem;
    const byPath = new Map(previous?.changes.map((change) => [change.path, change]));
    for (const change of changes) byPath.set(change.path, change);
    state.diffItem = {
      type: "fileChange",
      itemId: hostItemIdSchema.parse(`${state.item.itemId}-diff`),
      sourceItemIds: [state.item.itemId],
      changes: [...byPath.values()],
    };
    if (!previous)
      this.#emit({ type: "item.started", turnId: this.options.turnId, item: state.diffItem });
    else
      this.#emit({
        type: "item.updated",
        turnId: this.options.turnId,
        itemId: state.diffItem.itemId,
        update: { type: "fileChanges.replace", changes: state.diffItem.changes },
      });
  }

  #emit(event: HostEvent): void {
    this.options.emit(event);
  }
  #complete(state: ToolState, outcome: HostItemOutcome): void {
    if (state.item && !state.snapshot) {
      if (
        state.deferSteps &&
        state.item.type === "toolExecution" &&
        state.event.status === "completed"
      ) {
        const todos = antigravityStepTodos(state.item.arguments);
        if (todos) state.item = { ...state.item, toolName: "TodoWrite", arguments: todos };
      }
      state.snapshot = { item: state.item, outcome };
      this.#emit({ type: "item.completed", turnId: this.options.turnId, snapshot: state.snapshot });
    }
    if (state.diffItem && !state.diffSnapshot) {
      state.diffSnapshot = { item: state.diffItem, outcome };
      this.#emit({
        type: "item.completed",
        turnId: this.options.turnId,
        snapshot: state.diffSnapshot,
      });
    }
  }

  finishPending(outcome: HostItemOutcome): void {
    for (const state of this.#tools.values()) {
      if (state.snapshot || state.detached) continue;
      if (state.item?.type === "subagentDelegation")
        state.item = {
          ...state.item,
          subagents: state.item.subagents.map((child) => ({
            ...child,
            status:
              outcome.status === "succeeded"
                ? "completed"
                : outcome.status === "failed"
                  ? "failed"
                  : "interrupted",
          })),
        };
      this.#complete(state, outcome);
    }
  }

  detachPending(pendingToolCallIds: ReadonlySet<string> = new Set()): Set<string> {
    const detached = new Set<string>();
    for (const state of this.#tools.values()) {
      const compactName = compactToolName(state.event.name ?? state.event.title ?? "");
      const args = state.event.args ?? state.event.rawInput;
      if (
        state.snapshot ||
        state.detached ||
        compactName === "schedule" ||
        (state.item?.type === "commandExecution" && isDaemonToolInput(args)) ||
        (state.item?.type !== "commandExecution" &&
          !(
            state.item?.type === "toolExecution" &&
            (state.item.toolName === "ask_question" ||
              pendingToolCallIds.has(state.event.toolCallId))
          ))
      )
        continue;
      state.detached = true;
      detached.add(state.event.toolCallId);
      this.#emit({ type: "item.detached", turnId: this.options.turnId, itemId: state.item.itemId });
      if (state.diffItem && !state.diffSnapshot)
        this.#emit({
          type: "item.detached",
          turnId: this.options.turnId,
          itemId: state.diffItem.itemId,
        });
    }
    return detached;
  }

  finishDetached(outcome: HostItemOutcome): void {
    for (const state of this.#tools.values()) {
      if (!state.detached || state.snapshot) continue;
      this.#complete(state, outcome);
      state.detached = false;
    }
  }

  completedSnapshots(): HostItemSnapshot[] {
    return [...this.#tools.values()].flatMap((state) => [
      ...(state.snapshot ? [state.snapshot] : []),
      ...(state.diffSnapshot ? [state.diffSnapshot] : []),
    ]);
  }
}

export function compactionItemId(stepIndex: number): HostItemId {
  return hostItemIdSchema.parse(`checkpoint-${stepIndex}`);
}

export function compactionOutcome(event: NativeCompactionEvent): HostItemOutcome {
  if (event.status === "succeeded") return succeeded;
  return {
    status: "failed",
    error: {
      code: "nativeFailure",
      message: event.error ?? "Antigravity context compaction failed",
      retryable: false,
    },
  };
}

export function projectReplayedEventsToTurns(params: {
  nativeSessionId: string;
  cwd: string;
  events: readonly NativeReplayEvent[];
  rawReplyText?: boolean;
  eventTimestamps?: readonly (number | undefined)[];
  outputLimit?: number;
}): HostTurnSnapshot[] {
  const turns: HostTurnSnapshot[] = [];
  const sessionRef = {
    harnessId: "antigravity",
    nativeSessionId: params.nativeSessionId,
    formatVersion: 1,
  };
  const turnRef = (nativeTurnKey: string) =>
    nativeTurnRefSchema.parse({ ...sessionRef, nativeTurnKey });
  const checkpoint = (checkpointId: string) =>
    nativeCheckpointRefSchema.parse({ ...sessionRef, checkpointId });
  let active:
    { turnId: HostTurnId; turn: HostTurnSnapshot; tracker: AntigravityToolTracker } | undefined;
  let userRun = false;
  let textItem: HostItemSnapshot | undefined;
  let reply: HostItemSnapshot | undefined;
  let sequence = 0;
  let nativeTurnIndex: number | undefined;
  const begin = (boundary?: number, wakeStep?: number) => {
    active?.tracker.finishPending({
      status: "cancelled",
      reason: "No terminal tool status in native history",
    });
    const checkpointId =
      wakeStep !== undefined
        ? `wake-${wakeStep}`
        : boundary === undefined
          ? undefined
          : `turn-${boundary}`;
    // Unanchored history has neither a live Turn identity nor a fork boundary.
    const nativeTurnKey = checkpointId ?? `replay-${turns.length}`;
    const turnId = hostTurnIdSchema.parse(nativeTurnKey);
    const turn: HostTurnSnapshot = {
      nativeTurnRef: turnRef(nativeTurnKey),
      ...(checkpointId !== undefined ? { checkpoint: checkpoint(checkpointId) } : {}),
      input: [],
      items: [],
      outcome: { status: "unknown", reason: "Native history does not include prompt stop reasons" },
    };
    turns.push(turn);
    sequence = 0;
    const positions = new Map<string, number>();
    const tracker = new AntigravityToolTracker({
      turnId,
      cwd: params.cwd,
      replayNativeFileChanges: true,
      ...(params.outputLimit !== undefined ? { outputLimit: params.outputLimit } : {}),
      emit(event) {
        if (event.type === "item.started") {
          textItem = undefined;
          reply = undefined;
          positions.set(event.item.itemId, turn.items.length);
          turn.items.push({ item: event.item, outcome: succeeded });
        } else if (event.type === "item.completed") {
          const position = positions.get(event.snapshot.item.itemId);
          if (position !== undefined) turn.items[position] = event.snapshot;
        }
      },
    });
    textItem = undefined;
    reply = undefined;
    nativeTurnIndex = boundary;
    active = { turnId, turn, tracker };
    return active;
  };
  const observeTurnTime = (
    turn: HostTurnSnapshot,
    event: NativeReplayEvent,
    eventIndex: number,
  ) => {
    const ts =
      params.eventTimestamps?.[eventIndex] ??
      (event.type === "history.autonomous" ? event.createdAtMs : undefined);
    if (ts === undefined || !Number.isFinite(ts) || ts < 0) return;
    const ms = Math.floor(ts);
    turn.startedAtMs ??= ms;
    turn.completedAtMs =
      turn.completedAtMs === undefined
        ? Math.max(turn.startedAtMs, ms)
        : Math.max(turn.completedAtMs, turn.startedAtMs, ms);
  };
  for (const [eventIndex, event] of params.events.entries()) {
    if (event.type === "history.reply-boundary") {
      if (reply?.item.type === "agentMessage" && reply.item.text.trim()) {
        reply.item.phase = "final_answer";
      }
      textItem = undefined;
      reply = undefined;
    } else if (event.type === "history.autonomous") {
      const started = begin(undefined, event.stepIndex);
      observeTurnTime(started.turn, event, eventIndex);
      userRun = false;
    } else if (event.type === "user.text") {
      const { turn } = !active || !userRun ? begin(event.nativeTurnIndex) : active;
      observeTurnTime(turn, event, eventIndex);
      if (event.nativeTurnIndex !== undefined && event.nativeTurnIndex !== nativeTurnIndex) {
        // Consecutive unanswered inputs form one Turn at the last native boundary.
        nativeTurnIndex = event.nativeTurnIndex;
        const key = `turn-${nativeTurnIndex}`;
        turn.nativeTurnRef = turnRef(key);
        turn.checkpoint = checkpoint(key);
      }
      const previous = turn.input[0];
      if (previous) previous.text += event.text;
      else turn.input.push({ type: "text", text: event.text });
      userRun = true;
      textItem = undefined;
    } else if (event.type === "agent.text" || event.type === "agent.thought") {
      const { turn, turnId } = active ?? begin();
      observeTurnTime(turn, event, eventIndex);
      userRun = false;
      const type = event.type === "agent.text" ? "agentMessage" : "reasoning";
      if (textItem?.item.type === type) textItem.item.text += event.text;
      else {
        textItem = {
          item: {
            type,
            itemId: hostItemIdSchema.parse(`${turnId}-item-${sequence++}`),
            text: event.text,
          },
          outcome: succeeded,
        };
        turn.items.push(textItem);
      }
      if (type === "agentMessage") reply = textItem;
    } else if (event.type === "tool.call" || event.type === "tool.update") {
      const current = active ?? begin();
      observeTurnTime(current.turn, event, eventIndex);
      userRun = false;
      current.tracker.handleToolEvent(event);
    } else if (event.type === "history.compaction") {
      const { turn } = active ?? begin();
      observeTurnTime(turn, event, eventIndex);
      userRun = false;
      textItem = undefined;
      turn.items.push({
        item: { type: "contextCompaction", itemId: compactionItemId(event.stepIndex) },
        outcome: compactionOutcome(event),
      });
    }
  }
  active?.tracker.finishPending({
    status: "cancelled",
    reason: "No terminal tool status in native history",
  });
  // Only assembled replies have the complete Markdown fences and context headers.
  if (!params.rawReplyText) {
    for (const turn of turns) {
      for (const { item } of turn.items) {
        if (item.type !== "agentMessage") continue;
        item.text = visiblePlannerText(item.text);
        if (!item.text.trim()) delete item.phase;
      }
    }
  }
  return turns;
}

export function buildLiveCommandCatalog(
  commands: readonly AvailableCommand[],
  options?: { discoveredSkills?: DiscoveredAntigravitySkills },
): HarnessCommandCatalog {
  const discoveredSkills = options?.discoveredSkills;
  const filtered = discoveredSkills
    ? commands.filter((command) => !isDiscoveredAntigravitySkill(command, discoveredSkills))
    : commands;
  return mergeLiveHarnessCommands(ANTIGRAVITY_COMMAND_CATALOG, "antigravity.", filtered);
}
