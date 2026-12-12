import {
  subagentConfiguration,
  type HostAgentMessageItem,
  type HostItemOutcome,
  type HostItemSnapshot,
  type HostReasoningItem,
  type HostSubagentDelegationItem,
  type HostSubagentState,
  type HostSubagentStatus,
  type HostThreadSnapshot,
  type HostToolOutput,
  type HistoricalTurnOutcome,
} from "@codexhost/harness-adapter";
import {
  harnessIdSchema,
  hostItemIdSchema,
  jsonValueSchema,
  nativeCheckpointRefSchema,
  nativeTurnRefSchema,
  type HarnessId,
  type JsonObject,
  type JsonValue,
  type NativeCheckpointRef,
} from "@codexhost/shared-contracts";

import { createOmpModelIndex, type OmpNativeModelRef } from "./omp-model-catalog.js";
import { projectOmpToolItem } from "./omp-tool-presentation.js";

export interface OmpSessionHistory {
  entries: JsonObject[];
  leafId: string | null;
  /** The tolerant transcript reader skipped invalid records; usage must not claim completeness. */
  incomplete?: boolean;
}

export interface OmpHistoryState {
  sessionId: string;
  model: OmpNativeModelRef | null;
  models?: readonly OmpNativeModelRef[];
}

interface OmpEntry extends JsonObject {
  id: string;
  parentId: string | null;
  type: string;
}

const ompHarnessId: HarnessId = harnessIdSchema.parse("omp");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .filter(
      (part): part is Record<string, unknown> =>
        isRecord(part) && part.type === "text" && typeof part.text === "string",
    )
    .map((part) => part.text as string)
    .join("");
}

function thinkingContent(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value
    .filter(
      (part): part is Record<string, unknown> =>
        isRecord(part) && part.type === "thinking" && typeof part.thinking === "string",
    )
    .map((part) => part.thinking as string)
    .join("");
}

function validatedEntry(value: JsonObject): OmpEntry {
  if (
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    (value.parentId !== null && typeof value.parentId !== "string") ||
    typeof value.type !== "string"
  ) {
    throw new Error("Omp history contains an invalid Entry identity");
  }
  return value as OmpEntry;
}

export function activeOmpEntries(history: OmpSessionHistory): OmpEntry[] {
  if (history.leafId === null) return [];
  const byId = new Map(
    history.entries.map((value) => {
      const entry = validatedEntry(value);
      return [entry.id, entry] as const;
    }),
  );
  const reversed: OmpEntry[] = [];
  const visited = new Set<string>();
  let current: string | null = history.leafId;
  while (current !== null) {
    if (visited.has(current)) throw new Error("Omp history active branch contains a cycle");
    visited.add(current);
    const entry = byId.get(current);
    if (!entry) throw new Error("Omp history active branch references a missing Entry");
    reversed.push(entry);
    current = entry.parentId;
  }
  return reversed.reverse();
}

function message(entry: OmpEntry): Record<string, unknown> | null {
  return entry.type === "message" && isRecord(entry.message) ? entry.message : null;
}

function messageRole(entry: OmpEntry): string | null {
  const value = message(entry)?.role;
  return typeof value === "string" ? value : null;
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

function entryTimestampRange(
  entries: readonly OmpEntry[],
): { startedAtMs: number; completedAtMs: number } | undefined {
  const lastAssistantIndex = entries.findLastIndex((entry) => messageRole(entry) === "assistant");
  const bounded = lastAssistantIndex >= 0 ? entries.slice(0, lastAssistantIndex + 1) : entries;
  let startedAtMs: number | undefined;
  let completedAtMs: number | undefined;
  for (const entry of bounded) {
    const ts = parseTimestampMs(message(entry)?.timestamp) ?? parseTimestampMs(entry.timestamp);
    if (ts === undefined) continue;
    startedAtMs ??= ts;
    completedAtMs = Math.max(completedAtMs ?? startedAtMs, startedAtMs, ts);
  }
  return startedAtMs !== undefined && completedAtMs !== undefined
    ? { startedAtMs, completedAtMs }
    : undefined;
}

function itemId(entryId: string, kind: string, ordinal: number) {
  return hostItemIdSchema.parse(`omp-item-v1-${entryId}-${kind}-${ordinal}`);
}

function assistantOutcome(entries: OmpEntry[]): HistoricalTurnOutcome {
  const assistants = entries
    .map((entry) => message(entry))
    .filter((value): value is Record<string, unknown> => value?.role === "assistant");
  const final = assistants.at(-1);
  if (!final) return { status: "unknown", reason: "Omp history has no Assistant terminal" };
  const stopReason = final.stopReason;
  if (stopReason === "aborted") {
    return { status: "cancelled", reason: "Omp Assistant was aborted" };
  }
  if (stopReason === "error") {
    return {
      status: "failed",
      error: {
        code: "nativeFailure",
        message:
          typeof final.errorMessage === "string" && final.errorMessage.length > 0
            ? final.errorMessage
            : "Omp Assistant failed",
        retryable: false,
      },
    };
  }
  if (typeof stopReason === "string" || textContent(final.content).length > 0) {
    return { status: "succeeded" };
  }
  return { status: "unknown", reason: "Omp Assistant terminal is not classifiable" };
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

function toolOutput(value: unknown): HostToolOutput | undefined {
  const text = textContent(value);
  return text.length > 0 ? { content: [{ type: "text", text }] } : undefined;
}

function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function historicalSubagentStatus(value: unknown): HostSubagentStatus | undefined {
  if (value === "pending" || value === "running" || value === "completed" || value === "failed") {
    return value;
  }
  if (value === "aborted" || value === "interrupted") return "interrupted";
  return undefined;
}

interface OmpWaitJobState {
  status?: HostSubagentStatus;
  model?: string;
  reasoningEffort?: string;
}

function collectWaitJobStates(entries: readonly OmpEntry[]): Map<string, OmpWaitJobState> {
  const states = new Map<string, OmpWaitJobState>();
  for (const entry of entries) {
    const nativeMessage = message(entry);
    if (
      !nativeMessage ||
      nativeMessage.role !== "toolResult" ||
      nativeMessage.toolName !== "wait" ||
      !isRecord(nativeMessage.details) ||
      !Array.isArray(nativeMessage.details.jobs)
    ) {
      continue;
    }
    for (const job of nativeMessage.details.jobs) {
      if (!isRecord(job) || job.type !== "task") continue;
      const id = nonBlankString(job.id);
      if (!id) continue;
      const previous = states.get(id) ?? {};
      const config = subagentConfiguration(job);
      const status = historicalSubagentStatus(job.status) ?? previous.status;
      const model = nonBlankString(job.resolvedModelIdentity) ?? config.model ?? previous.model;
      const reasoningEffort =
        nonBlankString(job.resolvedThinkingLevel) ??
        config.reasoningEffort ??
        previous.reasoningEffort;
      states.set(id, {
        ...(status ? { status } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });
    }
  }
  return states;
}

function taskSubagentDelegations(
  call: { entryId: string; ordinal: number; name: string; arguments: JsonValue },
  nativeMessage: Record<string, unknown>,
  waitJobs: ReadonlyMap<string, OmpWaitJobState>,
): HostItemSnapshot[] | null {
  if (call.name !== "task" || !isRecord(nativeMessage.details)) return null;
  const details = nativeMessage.details;
  const results = Array.isArray(details.results) ? details.results : [];
  const progress = Array.isArray(details.progress) ? details.progress : [];
  const fromResults = results.length > 0;
  const rows = fromResults ? results : progress;
  if (rows.length === 0) return null;

  const argTasks =
    isRecord(call.arguments) && Array.isArray(call.arguments.tasks) ? call.arguments.tasks : [];
  const background = isRecord(details.async);
  const delegations: HostItemSnapshot[] = [];

  for (const [index, raw] of rows.entries()) {
    if (!isRecord(raw)) continue;
    const nativeSubagentId = nonBlankString(raw.id);
    if (!nativeSubagentId) continue;

    const matchingArg = argTasks.find(
      (candidate): candidate is JsonObject =>
        isRecord(candidate) && candidate.name === nativeSubagentId,
    );
    const fallbackArg = isRecord(argTasks[index]) ? (argTasks[index] as JsonObject) : undefined;
    const argTask = matchingArg ?? fallbackArg;

    const role = nonBlankString(raw.agent) ?? nonBlankString(argTask?.agent);
    const description =
      nonBlankString(raw.description) ??
      nonBlankString(argTask?.description) ??
      (role ? `${role} delegation` : "Subagent delegation");
    const prompt =
      nonBlankString(raw.assignment) ?? nonBlankString(raw.task) ?? nonBlankString(argTask?.task);
    const waitJob = waitJobs.get(nativeSubagentId);
    const resultStatus: HostSubagentStatus | undefined = fromResults
      ? raw.aborted === true
        ? "interrupted"
        : (typeof raw.exitCode === "number" && raw.exitCode !== 0) || nonBlankString(raw.error)
          ? "failed"
          : (historicalSubagentStatus(raw.status) ?? "completed")
      : historicalSubagentStatus(raw.status);
    const status: HostSubagentStatus =
      waitJob?.status ?? resultStatus ?? (nativeMessage.isError === true ? "failed" : "completed");
    const config = subagentConfiguration(raw);
    const model = waitJob?.model ?? nonBlankString(raw.resolvedModelIdentity) ?? config.model;
    const reasoningEffort =
      waitJob?.reasoningEffort ??
      nonBlankString(raw.resolvedThinkingLevel) ??
      config.reasoningEffort;
    const resultSummary = fromResults
      ? (nonBlankString(textContent(raw.output)) ??
        nonBlankString(raw.error) ??
        (rows.length === 1 ? nonBlankString(textContent(nativeMessage.content)) : undefined))
      : undefined;

    const subagent: HostSubagentState = {
      subagentId: nativeSubagentId,
      nativeSubagentId,
      description,
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(resultSummary ? { resultSummary } : {}),
      background,
      status,
    };
    const item: HostSubagentDelegationItem = {
      type: "subagentDelegation",
      itemId: hostItemIdSchema.parse(
        `omp-item-v1-${call.entryId}-subagent-${call.ordinal}-${index}`,
      ),
      operation: "spawn",
      ...(prompt ? { prompt } : {}),
      subagents: [subagent],
    };
    const outcome: HostItemOutcome =
      status === "failed"
        ? {
            status: "failed",
            error: {
              code: "nativeFailure",
              message: "Omp Subagent delegation failed",
              retryable: false,
            },
          }
        : status === "interrupted"
          ? { status: "cancelled", reason: "Cancelled by user" }
          : { status: "succeeded" };
    delegations.push({ item, outcome });
  }

  return delegations.length > 0 ? delegations : null;
}

function snapshotItems(
  entries: OmpEntry[],
  outcome: HistoricalTurnOutcome,
  waitJobs: ReadonlyMap<string, OmpWaitJobState>,
): HostItemSnapshot[] {
  const snapshots: HostItemSnapshot[] = [];
  const toolCalls = new Map<
    string,
    { entryId: string; ordinal: number; name: string; arguments: JsonValue }
  >();
  for (const entry of entries) {
    const nativeMessage = message(entry);
    if (!nativeMessage) continue;
    const content = Array.isArray(nativeMessage.content) ? nativeMessage.content : [];
    if (nativeMessage.role === "assistant") {
      const text = textContent(content);
      const reasoning = thinkingContent(content);
      let projectedText = false;
      let projectedReasoning = false;
      for (const [ordinal, part] of content.entries()) {
        if (!isRecord(part)) continue;
        if (part.type === "thinking" && !projectedReasoning && reasoning.length > 0) {
          const item: HostReasoningItem = {
            type: "reasoning",
            itemId: itemId(entry.id, "reasoning", 0),
            text: reasoning,
          };
          snapshots.push({ item, outcome: itemOutcome(outcome) });
          projectedReasoning = true;
          continue;
        }
        if (part.type === "text" && !projectedText && text.length > 0) {
          const item: HostAgentMessageItem = {
            type: "agentMessage",
            itemId: itemId(entry.id, "assistant", 0),
            text,
          };
          snapshots.push({ item, outcome: itemOutcome(outcome) });
          projectedText = true;
          continue;
        }
        if (
          part.type !== "toolCall" ||
          typeof part.id !== "string" ||
          typeof part.name !== "string"
        ) {
          continue;
        }
        const parsedArguments = jsonValueSchema.safeParse(part.arguments);
        if (!parsedArguments.success) continue;
        toolCalls.set(part.id, {
          entryId: entry.id,
          ordinal,
          name: part.name,
          arguments: parsedArguments.data,
        });
      }
      continue;
    }
    if (
      nativeMessage.role !== "toolResult" ||
      typeof nativeMessage.toolCallId !== "string" ||
      typeof nativeMessage.toolName !== "string"
    ) {
      continue;
    }
    const call = toolCalls.get(nativeMessage.toolCallId);
    if (!call || call.name !== nativeMessage.toolName) continue;
    const delegations = taskSubagentDelegations(call, nativeMessage, waitJobs);
    if (delegations) {
      snapshots.push(...delegations);
      const results = isRecord(nativeMessage.details) ? nativeMessage.details.results : undefined;
      // Preserve the batch output when it cannot be attributed to one result.
      if (!Array.isArray(results) || results.length <= 1 || !textContent(nativeMessage.content))
        continue;
    }
    const output = toolOutput(nativeMessage.content);
    const item = {
      ...projectOmpToolItem({
        itemId: itemId(call.entryId, "tool", call.ordinal),
        toolName: call.name,
        arguments: call.arguments,
      }),
      ...(output ? { output: textContent(output.content) } : {}),
    };
    const toolSucceeded = nativeMessage.isError === false;
    snapshots.push({
      item,
      outcome: toolSucceeded
        ? { status: "succeeded" }
        : {
            status: "failed",
            error: {
              code: "nativeFailure",
              message: `Omp Tool '${call.name}' failed`,
              retryable: false,
            },
          },
    });
  }
  return snapshots;
}

function modelChange(entry: OmpEntry): OmpNativeModelRef | null {
  return entry.type === "model_change" &&
    typeof entry.provider === "string" &&
    typeof entry.modelId === "string"
    ? { provider: entry.provider, id: entry.modelId }
    : null;
}

export function mapOmpSnapshot(
  history: OmpSessionHistory,
  state: OmpHistoryState,
): HostThreadSnapshot {
  const active = activeOmpEntries(history);
  const waitJobs = collectWaitJobStates(active);
  const turns: HostThreadSnapshot["turns"] = [];
  const models = createOmpModelIndex([
    ...(state.models ?? []),
    ...(state.model ? [state.model] : []),
    ...active.map(modelChange).filter((model) => model !== null),
  ]);
  let effectiveModel = state.model;
  for (let index = 0; index < active.length;) {
    const model = modelChange(active[index] as OmpEntry);
    if (model) {
      effectiveModel = model;
      index += 1;
      continue;
    }
    const user = active[index] as OmpEntry;
    if (messageRole(user) !== "user") {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < active.length && messageRole(active[end] as OmpEntry) !== "user") end += 1;
    const entries = active.slice(index, end);
    const outcome = assistantOutcome(entries);
    const userText = textContent(message(user)?.content);
    const nativeTurnRef = nativeTurnRefSchema.parse({
      harnessId: ompHarnessId,
      nativeSessionId: state.sessionId,
      nativeTurnKey: user.id,
      formatVersion: 1,
    });
    const checkpoint = nativeCheckpointRefSchema.parse({
      harnessId: ompHarnessId,
      nativeSessionId: state.sessionId,
      checkpointId: user.id,
      formatVersion: 1,
    }) as NativeCheckpointRef;
    const timing = entryTimestampRange(entries);
    turns.push({
      nativeTurnRef,
      checkpoint,
      ...(timing ? timing : {}),
      input: [{ type: "text", text: userText }],
      items: snapshotItems(entries, outcome, waitJobs),
      outcome,
      ...(effectiveModel ? { model: models.ref(effectiveModel) } : {}),
    });
    for (const entry of entries) {
      const changed = modelChange(entry);
      if (changed) effectiveModel = changed;
    }
    index = end;
  }
  return { turns };
}

export function resolveOmpLastTurnBoundary(
  history: OmpSessionHistory,
): { lastUserEntryId: string; sourceTurnCount: number } | null {
  const users = activeOmpEntries(history).filter((entry) => messageRole(entry) === "user");
  const last = users.at(-1);
  return last ? { lastUserEntryId: last.id, sourceTurnCount: users.length } : null;
}

export function resolveOmpForkBoundary(
  history: OmpSessionHistory,
  checkpointId: string,
): { targetTurnIndex: number; nextUserEntryId: string | null } {
  const active = activeOmpEntries(history);
  const users = active.filter((entry) => messageRole(entry) === "user");
  const targetTurnIndex = users.findIndex((entry) => entry.id === checkpointId);
  if (targetTurnIndex < 0) throw new Error("Omp Checkpoint is not on the active branch");
  return {
    targetTurnIndex,
    nextUserEntryId: users[targetTurnIndex + 1]?.id ?? null,
  };
}
