import type { SessionNotification, ToolCallUpdate } from "@agentclientprotocol/sdk";
import type { HostEvent, HostItem, HostItemOutcome } from "@codexhost/harness-adapter";
import {
  hostItemIdSchema,
  jsonValueSchema,
  type HostItemId,
  type HostTurnId,
} from "@codexhost/shared-contracts";
import { acpFileChanges } from "./file-diff.js";

type TextItem = Extract<HostItem, { type: "agentMessage" | "reasoning" }>;
type ToolItem = Extract<HostItem, { type: "toolExecution" | "commandExecution" | "fileChange" }>;
export type AcpToolState = Readonly<ToolCallUpdate>;

type WithoutItemId<T> = T extends { itemId: HostItemId } ? Omit<T, "itemId"> : never;
export type AcpToolProjection = WithoutItemId<ToolItem>;

export interface AcpTurnOutputOptions {
  turnId: HostTurnId;
  emit: (event: HostEvent) => void;
  /** Projects accumulated native state. The first projection fixes the Item type and ID. */
  classifyTool: (state: AcpToolState) => AcpToolProjection;
}

const OUTPUT_LIMIT = 100_000;

type NormalizedPlanStatus = "pending" | "in_progress" | "completed";
type NormalizedPlanEntry = { content: string; status: NormalizedPlanStatus };

function normalizePlanStatus(value: unknown): NormalizedPlanStatus {
  if (value === "in_progress" || value === "completed" || value === "pending") return value;
  if (typeof value !== "string") return "pending";
  const compact = value.toLowerCase().replaceAll(/[_\s-]/gu, "");
  if (["inprogress", "doing", "current", "active", "started", "working"].includes(compact)) {
    return "in_progress";
  }
  if (["completed", "complete", "done", "finished", "x", "yes", "checked"].includes(compact)) {
    return "completed";
  }
  return "pending";
}

function normalizePlanEntries(entries: readonly unknown[]): NormalizedPlanEntry[] | undefined {
  if (entries.length === 0) return [];
  const normalized: NormalizedPlanEntry[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.content !== "string") continue;
    const content = record.content.trim();
    if (!content) continue;
    normalized.push({ content, status: normalizePlanStatus(record.status) });
  }
  return normalized.length > 0 ? normalized : undefined;
}

function parsePlanMarkdown(markdown: string): NormalizedPlanEntry[] | undefined {
  const entries: NormalizedPlanEntry[] = [];
  for (const line of markdown.split(/\r?\n/u)) {
    const match = /^\s*[-*]\s*\[([^\]]+)\]\s*(.+?)\s*$/u.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const content = match[2].trim();
    if (!content) continue;
    entries.push({ content, status: normalizePlanStatus(match[1]) });
  }
  return entries.length > 0 ? entries : undefined;
}

function extractPlanEntries(
  update: SessionNotification["update"],
): NormalizedPlanEntry[] | undefined {
  if (update.sessionUpdate === "plan_removed") return [];
  if (update.sessionUpdate === "plan") {
    return Array.isArray(update.entries) ? normalizePlanEntries(update.entries) : undefined;
  }
  if (update.sessionUpdate === "plan_update") {
    const plan = update.plan as Record<string, unknown> | undefined;
    if (plan && typeof plan === "object") {
      if (plan.type === "items" && Array.isArray(plan.entries)) {
        return normalizePlanEntries(plan.entries);
      }
      if (plan.type === "markdown" && typeof plan.content === "string") {
        return parsePlanMarkdown(plan.content);
      }
      return undefined;
    }
    const flatEntries = (update as Record<string, unknown>).entries;
    return Array.isArray(flatEntries) ? normalizePlanEntries(flatEntries) : undefined;
  }
  return undefined;
}

export function defaultClassifyAcpTool(state: AcpToolState): AcpToolProjection {
  if (state.kind === "execute")
    return { type: "commandExecution", command: state.title ?? "Command" };
  if (state.kind === "edit")
    return { type: "fileChange", changes: acpFileChanges(state.content ?? []) };
  const args = jsonValueSchema.safeParse(state.rawInput ?? {});
  return {
    type: "toolExecution",
    toolName: state.title ?? state.kind ?? "Tool",
    arguments: args.success ? args.data : {},
  };
}

function mergeTool(state: ToolCallUpdate | undefined, update: ToolCallUpdate): ToolCallUpdate {
  const next = { ...state, toolCallId: update.toolCallId };
  // ACP tool updates replace supplied fields. Null and omitted fields carry no new value.
  for (const key of [
    "title",
    "name",
    "kind",
    "status",
    "rawInput",
    "rawOutput",
    "locations",
    "content",
  ] as const) {
    const value = update[key];
    if (value != null) Object.assign(next, { [key]: value });
  }
  if (update._meta != null) next._meta = { ...state?._meta, ...update._meta };
  return next;
}

function nativeOutput(state: AcpToolState): string | undefined {
  return state.content
    ?.flatMap((entry) => {
      if (entry.type === "diff") return [`${entry.path}\n${entry.newText}`];
      return entry.type === "content" && entry.content.type === "text" ? [entry.content.text] : [];
    })
    .join("\n");
}

function updateProjection(
  previous: ToolItem,
  projection: AcpToolProjection,
  content: ToolCallUpdate["content"],
): ToolItem {
  if (previous.type === "fileChange") {
    if (projection.type === "fileChange") return { ...previous, ...projection };
    return content == null ? previous : { ...previous, changes: acpFileChanges(content) };
  }
  if (previous.type === "commandExecution" && projection.type === "commandExecution")
    return { ...previous, ...projection };
  if (previous.type === "toolExecution" && projection.type === "toolExecution")
    return { ...previous, ...projection };
  return previous;
}

function toolFailure(message: string, code: "protocolError" | "nativeFailure"): HostItemOutcome {
  return { status: "failed", error: { code, message, retryable: false } };
}

export class AcpTurnOutput {
  #index = 0;
  #text: TextItem | undefined;
  #finished = false;
  readonly #tools = new Map<
    string,
    { state: ToolCallUpdate; item: ToolItem; emittedOutput: string }
  >();
  readonly #finishedTools = new Set<string>();

  constructor(readonly options: AcpTurnOutputOptions) {}

  update({ update }: SessionNotification): void {
    if (this.#finished) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk":
        if (update.content.type === "text") {
          this.#appendText(
            update.sessionUpdate === "agent_message_chunk" ? "agentMessage" : "reasoning",
            update.content.text,
          );
        }
        break;
      case "tool_call":
      case "tool_call_update":
        this.#updateTool(update);
        break;
      case "plan":
      case "plan_update":
      case "plan_removed": {
        const entries = extractPlanEntries(update);
        if (entries !== undefined) this.#emitPlan(entries);
        break;
      }
    }
  }

  finish(outcome: HostItemOutcome): void {
    if (this.#finished) return;
    this.#finished = true;
    this.#finishText(outcome);
    for (const { item } of this.#tools.values()) {
      this.#complete(
        item,
        outcome.status === "succeeded"
          ? toolFailure("ACP tool did not report completion", "protocolError")
          : outcome,
      );
    }
    this.#tools.clear();
    this.#finishedTools.clear();
  }

  #nextId(): HostItemId {
    return hostItemIdSchema.parse(`${this.options.turnId}:acp:${++this.#index}`);
  }

  #start(item: HostItem): void {
    this.options.emit({ type: "item.started", turnId: this.options.turnId, item });
  }

  #complete(item: HostItem, outcome: HostItemOutcome): void {
    this.options.emit({
      type: "item.completed",
      turnId: this.options.turnId,
      snapshot: { item, outcome },
    });
  }

  #finishText(outcome: HostItemOutcome = { status: "succeeded" }): void {
    if (this.#text) this.#complete(this.#text, outcome);
    this.#text = undefined;
  }

  #emitPlan(todos: NormalizedPlanEntry[]): void {
    this.#finishText();
    const item: ToolItem = {
      type: "toolExecution",
      itemId: this.#nextId(),
      toolName: "TodoWrite",
      arguments: { todos },
    };
    this.#start(item);
    this.#complete(item, { status: "succeeded" });
  }

  #appendText(type: TextItem["type"], text: string): void {
    if (!text) return;
    const previous = this.#text;
    if (previous?.type === type) {
      this.#text = { ...previous, text: previous.text + text };
    } else {
      this.#finishText();
      const itemId = this.#nextId();
      const item: TextItem =
        type === "agentMessage"
          ? { type: "agentMessage", itemId, text: "" }
          : { type: "reasoning", itemId, text: "" };
      this.#start(item);
      this.#text = { ...item, text };
    }
    this.options.emit({
      type: "item.updated",
      turnId: this.options.turnId,
      itemId: this.#text.itemId,
      update: { type: "text.append", text },
    });
  }

  #updateTool(update: ToolCallUpdate): void {
    const id = update.toolCallId;
    if (this.#finishedTools.has(id)) return;
    const previous = this.#tools.get(id);
    const state = mergeTool(previous?.state, update);
    const projection = this.options.classifyTool(state);
    let item: ToolItem;
    let emittedOutput: string;
    if (previous) {
      item = updateProjection(previous.item, projection, update.content);
      emittedOutput = previous.emittedOutput;
    } else {
      this.#finishText();
      item = { ...projection, itemId: this.#nextId() };
      emittedOutput = item.type === "commandExecution" ? (item.output ?? "") : "";
      this.#start(item);
    }
    const updated = this.#updateToolOutput(
      item,
      previous?.item,
      emittedOutput,
      state,
      update.content != null,
    );
    item = updated.item;
    emittedOutput = updated.emittedOutput;
    if (state.status === "completed" || state.status === "failed") {
      this.#tools.delete(id);
      this.#finishedTools.add(id);
      const outcome: HostItemOutcome =
        state.status === "completed"
          ? { status: "succeeded" }
          : toolFailure("ACP tool failed", "nativeFailure");
      this.#complete(item, outcome);
      if (outcome.status === "succeeded" && item.type !== "fileChange") {
        const changes = acpFileChanges(state.content ?? []);
        if (changes.length) {
          const change: HostItem = {
            type: "fileChange",
            itemId: this.#nextId(),
            changes,
            sourceItemIds: [item.itemId],
          };
          this.#start(change);
          this.#complete(change, outcome);
        }
      }
    } else {
      this.#tools.set(id, { state, item, emittedOutput });
    }
  }

  #updateToolOutput(
    item: ToolItem,
    previous: ToolItem | undefined,
    priorEmittedOutput: string,
    state: AcpToolState,
    contentChanged: boolean,
  ): { item: ToolItem; emittedOutput: string } {
    const { turnId, emit } = this.options;
    const { itemId } = item;
    if (item.type === "fileChange") {
      if (previous?.type === "fileChange" && item.changes !== previous.changes) {
        emit({
          type: "item.updated",
          turnId,
          itemId,
          update: { type: "fileChanges.replace", changes: item.changes },
        });
      }
      return { item, emittedOutput: priorEmittedOutput };
    }
    const text = contentChanged ? nativeOutput(state) : undefined;
    if (item.type === "toolExecution") {
      const output =
        text !== undefined
          ? {
              content: [{ type: "text" as const, text: text.slice(0, OUTPUT_LIMIT) }],
              truncated: text.length > OUTPUT_LIMIT,
            }
          : item.output;
      if (output && output !== (previous?.type === "toolExecution" ? previous.output : undefined)) {
        emit({ type: "item.updated", turnId, itemId, update: { type: "output.replace", output } });
      }
      return { item: output ? { ...item, output } : item, emittedOutput: priorEmittedOutput };
    }
    const output = text?.slice(0, OUTPUT_LIMIT) ?? item.output;
    let emittedOutput = priorEmittedOutput;
    if (output?.startsWith(emittedOutput) && output.length > emittedOutput.length) {
      emit({
        type: "item.updated",
        turnId,
        itemId,
        update: { type: "output.append", text: output.slice(emittedOutput.length) },
      });
      emittedOutput = output;
    }
    // The final snapshot carries replacements that append-only command updates cannot express.
    return {
      item:
        text === undefined
          ? item
          : {
              ...item,
              output: text.slice(0, OUTPUT_LIMIT),
              outputTruncated: text.length > OUTPUT_LIMIT,
            },
      emittedOutput,
    };
  }
}
