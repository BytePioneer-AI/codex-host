import {
  configureSubagentEvent,
  configureSubagentSnapshot,
  type SubagentConfiguration,
} from "@codexhost/harness-adapter";
import { createOmpUsageStatistics } from "./omp-usage-statistics.js";
import {
  listOmpModels,
  type OmpModelListInput,
  type OmpModelListResult,
} from "./omp-model-list.js";
import { createTwoFilesPatch, parsePatch } from "diff";
import { createHash, randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";

import {
  HarnessOutputChannel,
  liveHarnessCommandPrompt,
  mergeLiveHarnessCommands,
  validateHostApprovalResponse,
  validateHostQuestionResponse,
  type HarnessAdapter,
  type HarnessCommandAccepted,
  type HarnessCommandCapability,
  type HarnessCommandInvocation,
  type HarnessError,
  type HarnessInspection,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HarnessSubagentCapability,
  type HarnessSessionCapabilities,
  type HarnessSessionState,
  type HarnessThinkingOptionId,
  type InspectHarnessInput,
  type HostAgentMessageItem,
  type HostApprovalAction,
  type HostApprovalInteraction,
  type HostCommand,
  type HostCommandExecutionItem,
  type HostContextCompactionItem,
  type HostEvent,
  type HostFileChange,
  type HostItem,
  type HostItemOutcome,
  type HostQuestion,
  type HostQuestionInteraction,
  type HostReasoningItem,
  type HostSubagentStatus,
  type HostToolOutput,
  type InteractionRespondAccepted,
  type InteractionRespondCommand,
  type ModelSelectCommand,
  type ModelSelectCompleted,
  type OpenSessionInput,
  type PermissionModeSelectCommand,
  type PermissionModeSelectCompleted,
  type ReadThreadSnapshotInput,
  type HostThreadSnapshot,
  type HostUsage,
  type HostUsageRequest,
  type ThinkingSelectCommand,
  type ThinkingSelectCompleted,
  type TurnCancelAccepted,
  type TurnCancelCommand,
  type TurnOutcome,
  type TurnStartAccepted,
  type TurnStartCommand,
  type TurnSteerAccepted,
  type TurnSteerCommand,
} from "@codexhost/harness-adapter";
import {
  harnessCommandCatalogSchema,
  type HarnessCommandCatalog,
  harnessIdSchema,
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostInteractionIdSchema,
  hostItemIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  sameHarnessModelRef,
  type HarnessId,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
  type HarnessPermissionModeId,
  type HostInteractionId,
  type HostItemId,
  type HostTurnId,
  type JsonValue,
  type NativeCheckpointRef,
  type NativeSessionRef,
  type NativeTurnRef,
} from "@codexhost/shared-contracts";

import {
  OMP_LIVE_COMMAND_ID_PREFIX,
  ompLiveCommands,
  type OmpAvailableCommand,
} from "./omp-slash-commands.js";
import { mapOmpSnapshot, resolveOmpForkBoundary, type OmpSessionHistory } from "./omp-history.js";
import { ompUsageHistory, ompUsageRecord, type OmpUsageObservation } from "./omp-usage.js";
import {
  createOmpAccountCredits,
  latestOmpAccount,
  ompMessageAccount,
  ompStreamingAccount,
  type OmpAccountCredits,
} from "./omp-account-credits.js";
import {
  readOmpSessionHeader,
  readOmpSessionHistory,
  verifyOmpSessionCwd,
} from "./omp-session-file.js";
import { OmpSessionImport } from "./session-import.js";
import { rollbackOmpLastTurn } from "./omp-last-turn-rollback.js";
import { readOmpSpeedSelection, writeOmpSpeedSelection } from "./omp-speed-selection.js";
import {
  OmpRpcFaultError,
  OmpRpcSession,
  OmpRpcSteerRejectedError,
  OmpRpcSteerTargetEndedError,
  OmpRpcUnsupportedCommandError,
  type OmpInteractionRequest,
  type OmpInteractionResponse,
  type OmpRpcSessionOptions,
  type OmpSessionState,
  type OmpCompactResult,
  type OmpSubagentMessagesResult,
  type OmpTurnEvent,
  type OmpTurnResult,
} from "./omp-rpc-session.js";
import {
  createOmpModelIndex,
  normalizeOmpModelCatalog,
  normalizeStoredOmpModelRef,
  resolveOmpModelRef,
  normalizeOmpThinkingOptions,
  sameOmpModel,
  supportsOmpChatGptFast,
  type OmpNativeModel,
  type OmpNativeModelRef,
} from "./omp-model-catalog.js";
import {
  decodeOmpPermissionModeId,
  encodeOmpPermissionModeId,
  OMP_DEFAULT_PERMISSION_MODE_ID,
  OMP_PERMISSION_MODE_CATALOG,
  type OmpPermissionMode,
} from "./omp-permission-modes.js";
import { OmpSubagentLifecycle } from "./omp-subagent-lifecycle.js";
import { projectOmpToolItem } from "./omp-tool-presentation.js";
import { OmpAuthController, type OmpAuthDependencies } from "./omp-auth.js";

export interface OmpAdapterOptions {
  command?: string;
  environment?: NodeJS.ProcessEnv;
  commandTimeoutMs?: number;
  compactionTimeoutMs?: number;
  cancelTimeoutMs?: number;
  closeTimeoutMs?: number;
  toolOutputLimit?: number;
  authDependencies?: OmpAuthDependencies;
}

export interface OmpTurnTransport {
  readonly state: OmpSessionState;
  readonly stderrTail?: string;
  start(): Promise<unknown>;
  getAvailableModels(): Promise<OmpNativeModel[]>;
  getAvailableThinkingLevels(): Promise<HarnessThinkingOptionId[] | null>;
  getEntries(): Promise<OmpSessionHistory>;
  getSubagentMessages(input: {
    subagentId?: string;
    sessionFile?: string;
    fromByte?: number;
  }): Promise<OmpSubagentMessagesResult>;
  getSessionUsage(): Promise<HostUsage | null>;
  fork(entryId: string): Promise<OmpSessionState>;
  verifySessionCwd(expectedCwd: string): Promise<void>;
  selectModel(model: OmpNativeModelRef): Promise<OmpSessionState>;
  readonly speedAvailable: boolean;
  selectSpeed(tier: NonNullable<OmpNativeModelRef["serviceTier"]> | null): Promise<OmpSessionState>;
  selectThinkingOption(thinkingOptionId: HarnessThinkingOptionId): Promise<OmpSessionState>;
  compact(
    customInstructions: string | undefined,
    onEvent: (event: OmpTurnEvent) => void,
  ): Promise<OmpCompactResult>;
  runTurn(text: string, onEvent: (event: OmpTurnEvent) => void): Promise<OmpTurnResult>;
  steer(message: string): Promise<void>;
  respondToInteraction(response: OmpInteractionResponse): Promise<void>;
  abort(): Promise<void>;
  close(): Promise<void>;
  /** Latest native command list of the running process; absent on older transports. */
  readonly availableCommands?: readonly OmpAvailableCommand[] | null;
}

export interface OmpAdapterDependencies {
  createTransport(options: OmpRpcSessionOptions): OmpTurnTransport;
  listModels?(input: OmpModelListInput): Promise<OmpModelListResult>;
}

function closedInspection(): HarnessInspection {
  return {
    status: "unavailable",
    error: { code: "invalidState", message: "Omp Adapter is closed", retryable: false },
  };
}

function ompInspectionCapabilities(
  selectThinkingOption: boolean,
): Extract<HarnessInspection, { status: "ready" }>["capabilities"] {
  return {
    configuration: {
      selectModel: true,
      selectThinkingOption,
      selectPermissionMode: true,
      permissionModeScope: "live",
    },
    history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: true },
    subagents: { observe: true, readTranscript: true },
  };
}

interface ActiveTool {
  item: HostCommandExecutionItem;
  nativeName: string;
  arguments: JsonValue;
  startedAtMs: number;
}

function approvalActions(
  request: Extract<OmpInteractionRequest, { method: "select" }>,
): HostApprovalAction[] | undefined {
  const { options, approval } = request;
  const legacy = options.length === 2 && options[0] === "Approve" && options[1] === "Deny";
  if (!(approval ?? legacy)) return;

  // With cached grants "Approve" can persist a choice. Only "Approve Once" is single-use there.
  const once = options.includes("Approve Once") ? "Approve Once" : "Approve";
  if (!options.includes(once) || !options.includes("Deny")) return;
  const actions: HostApprovalAction[] = [];
  for (const [index, label] of options.entries()) {
    if (label === once) actions.push({ id: "allow-once", label, effect: "allowOnce" });
    else if (label === "Deny") actions.push({ id: "deny", label, effect: "deny" });
    else if (
      /^Approve .+ for this session$/u.test(label) ||
      (once === "Approve Once" && /^Approve(?: File| Directory: .+)?$/u.test(label))
    ) {
      actions.push({ id: `session-${index}`, label, effect: "allowForSession" });
    } else if (
      once === "Approve Once" &&
      /^Always Approve(?: File| Directory: .+)?$/u.test(label)
    ) {
      actions.push({ id: `always-${index}`, label, effect: "allowAlways" });
    } else return;
  }
  return actions;
}

function ompQuestions(request: OmpInteractionRequest): HostQuestion[] {
  if (request.method === "form") return request.form.questions;
  const base = { id: "answer", prompt: request.title, optional: false };
  if (request.method === "select") {
    return [
      {
        ...base,
        type: "choice",
        multiple: false,
        allowOther: false,
        options: request.options.map((option, index) => {
          const description = request.optionDetails?.[index]?.description;
          return { value: option, label: option, ...(description ? { description } : {}) };
        }),
      },
    ];
  }
  if (request.method === "confirm") {
    return [
      {
        ...base,
        type: "choice",
        prompt: request.message || request.title,
        options: [
          { value: "yes", label: "Yes" },
          { value: "no", label: "No" },
        ],
        multiple: false,
        allowOther: false,
      },
    ];
  }
  return [
    {
      ...base,
      type: "text",
      multiline: request.method === "editor",
      secret: false,
      ...(request.method === "input" && request.placeholder
        ? { placeholder: request.placeholder }
        : {}),
      ...(request.method === "editor" && request.prefill ? { prefill: request.prefill } : {}),
    },
  ];
}

interface ActiveInteraction {
  interaction: HostApprovalInteraction | HostQuestionInteraction;
  nativeRequest: OmpInteractionRequest;
}

interface ActiveTurn {
  command: TurnStartCommand;
  admission?: Promise<void>;
  agentItem: HostAgentMessageItem | null;
  agentMessageId: string | null;
  compactionItem: HostContextCompactionItem | null;
  sawAssistantMessage: boolean;
  acceptedSteerCount: number;
  acceptingSteers: boolean;
  pendingSteers: Set<Promise<void>>;
  steerFailure?: OmpRpcSteerTargetEndedError;
  reasoningItem: HostReasoningItem | null;
  tools: Map<string, ActiveTool>;
  interactions: Map<HostInteractionId, ActiveInteraction>;
  interactionByNativeId: Map<string, HostInteractionId>;
  subagents: OmpSubagentLifecycle;
  cancellationRequested: boolean;
  beforeNativeTurnKeys: Set<string>;
  completion: Promise<void>;
  resolveCompletion(): void;
}

type SessionPhase = "open" | "closing" | "closed" | "faulted";

const ompHarnessId = harnessIdSchema.parse("omp");
const ompCommandCatalog = harnessCommandCatalogSchema.parse({
  commands: [
    {
      id: "omp.compact",
      invocation: "/compact",
      localizations: { "zh-CN": { label: "压缩上下文", description: "压缩当前对话上下文" } },
      label: "Compact context",
      description: "Compact the current conversation context",
      argumentMode: "text",
    },
  ],
});
const DEFAULT_TOOL_OUTPUT_LIMIT = 64_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class OmpAdapterFaultError extends Error {
  constructor(readonly harnessError: HarnessError) {
    super(harnessError.message);
    this.name = "OmpAdapterFaultError";
  }
}

function normalizedError(error: unknown, fallbackCode: HarnessError["code"]): HarnessError {
  if (isRecord(error) && error.code === "ENOENT") {
    return { code: "notInstalled", message: errorMessage(error), retryable: false };
  }
  if (error instanceof OmpAdapterFaultError) return error.harnessError;
  if (error instanceof OmpRpcUnsupportedCommandError) {
    return {
      code: "unsupported",
      message: error.message,
      retryable: false,
    };
  }
  if (error instanceof OmpRpcFaultError) {
    return {
      code: error.kind,
      message: error.message,
      retryable: error.kind !== "notInstalled",
      ...(error.diagnostic ? { stderrTail: error.diagnostic } : {}),
    };
  }
  return {
    code: fallbackCode,
    message: errorMessage(error),
    retryable: fallbackCode === "unavailable" || fallbackCode === "nativeFailure",
  };
}

function invalidState(message: string): HarnessError {
  return { code: "invalidState", message, retryable: false };
}

function nativeModelForHistory(state: OmpSessionState): OmpNativeModelRef | null {
  if (state.provider === null && state.modelId === null) return null;
  if (state.provider === null || state.modelId === null) {
    throw new OmpRpcFaultError("protocolError", "Omp state contains a partial Model identity");
  }
  return { provider: state.provider, id: state.modelId };
}

function nativeModelFromState(state: OmpSessionState): OmpNativeModelRef | null {
  const model = nativeModelForHistory(state);
  if (model?.provider === "openai-codex" && state.serviceTier) {
    model.serviceTier = state.serviceTier;
  }
  return model;
}

function harnessStateFromOmp(
  state: OmpSessionState,
  thinkingLevels: readonly HarnessThinkingOptionId[] | null,
  index: ReturnType<typeof createOmpModelIndex>,
  permissionModeId: HarnessPermissionModeId,
  speedScope: string | null,
): HarnessSessionState {
  const model = nativeModelFromState(state);
  const effectiveModel = model ? index.ref(model) : undefined;
  const availableThinkingOptions = thinkingLevels
    ? normalizeOmpThinkingOptions(thinkingLevels)
    : undefined;
  if (
    availableThinkingOptions &&
    (!state.thinkingLevel || !thinkingLevels?.includes(state.thinkingLevel))
  ) {
    throw new OmpRpcFaultError(
      "protocolError",
      "Omp effective Thinking level is absent from its available levels",
    );
  }
  return {
    ...(speedScope !== null
      ? {
          nativeRef: nativeSessionRefSchema.parse({
            harnessId: ompHarnessId,
            nativeSessionId: state.sessionId,
            ...(state.sessionFile
              ? { locator: { sessionFile: state.sessionFile, speedScope } }
              : {}),
            formatVersion: 1,
          }) as NativeSessionRef,
        }
      : {}),
    ...(effectiveModel ? { effectiveModel } : {}),
    ...(state.thinkingLevel ? { effectiveThinkingOptionId: state.thinkingLevel } : {}),
    ...(availableThinkingOptions ? { availableThinkingOptions } : {}),
    ...(permissionModeId ? { effectivePermissionModeId: permissionModeId } : {}),
  };
}

/**
 * OMP can retain the previous model's Thinking level when it silently falls
 * back to another model. Normalize that stale value before publishing the
 * Session state so a recoverable Native Session is not rejected by the
 * Host-side state invariant.
 */
async function reconcileThinkingLevel(
  transport: OmpTurnTransport,
  state: OmpSessionState,
  thinkingLevels: HarnessThinkingOptionId[] | null,
): Promise<{ state: OmpSessionState; thinkingLevels: HarnessThinkingOptionId[] | null }> {
  if (
    thinkingLevels === null ||
    (state.thinkingLevel !== null && thinkingLevels.includes(state.thinkingLevel))
  ) {
    return { state, thinkingLevels };
  }

  const fallback = thinkingLevels.find((level) => level === "high") ?? thinkingLevels.at(-1);
  if (!fallback) return { state, thinkingLevels };

  const selectedState = await transport.selectThinkingOption(fallback);
  return {
    state: selectedState,
    thinkingLevels: await transport.getAvailableThinkingLevels(),
  };
}

function validateOmpModel(ref: HarnessModelRef): HarnessModelRef {
  const parsed = harnessModelRefSchema.parse(ref);
  if (parsed.serviceTier !== undefined && parsed.serviceTier !== "priority") {
    throw new Error("Unsupported Omp service tier");
  }
  return parsed;
}

async function selectBaseModel(
  transport: OmpTurnTransport,
  model: OmpNativeModelRef,
): Promise<void> {
  if (!sameOmpModel(nativeModelForHistory(transport.state), model)) {
    await transport.selectModel({ provider: model.provider, id: model.id });
    if (!sameOmpModel(nativeModelForHistory(transport.state), model)) {
      throw new Error("Omp did not activate the requested Model");
    }
  }
}

async function selectOmpSpeed(transport: OmpTurnTransport, fast: boolean): Promise<void> {
  const tier = fast ? "priority" : null;
  const state = await transport.selectSpeed(tier);
  if ((state.serviceTier === "priority") !== fast) {
    throw new Error("Omp did not activate the requested speed");
  }
}

/** Optional on cold open: an old preference must never make native history unreadable. */
async function restoreOmpSpeed(
  transport: OmpTurnTransport,
  fastModelId: string,
): Promise<string | null> {
  if (
    !transport.speedAvailable ||
    transport.state.provider !== "openai-codex" ||
    transport.state.modelId !== fastModelId
  )
    return null;
  try {
    await selectOmpSpeed(transport, true);
    return fastModelId;
  } catch (error) {
    if (error instanceof OmpRpcFaultError) throw error;
    if (transport.state.serviceTier === "priority") await selectOmpSpeed(transport, false);
    return null;
  }
}

/** Changing the base model releases the transport's scoped request overlay. */
async function applyOmpModel(
  transport: OmpTurnTransport,
  requested: OmpNativeModelRef,
  ownedFastModelId: string | null,
  commit: (fastModelId: string | null) => Promise<void>,
): Promise<void> {
  const oldModel = nativeModelForHistory(transport.state);
  const { serviceTier, thinkingLevel, fastScope } = transport.state;
  const fast = requested.serviceTier === "priority";
  if (fast && !transport.speedAvailable) {
    throw new OmpAdapterFaultError({
      code: "unsupported",
      message: "Omp speed selection is unavailable",
      retryable: false,
    });
  }
  const changingModel = !sameOmpModel(oldModel, requested);
  let attemptedSpeed = false;
  try {
    let selection = changingModel ? null : ownedFastModelId;
    await selectBaseModel(transport, requested);
    if ((transport.state.serviceTier === "priority") !== fast) {
      attemptedSpeed = true;
      await selectOmpSpeed(transport, fast);
      selection = fast ? requested.id : null;
    }
    await commit(selection);
  } catch (error) {
    if (error instanceof OmpRpcFaultError) throw error;
    const switched = !sameOmpModel(nativeModelForHistory(transport.state), oldModel);
    if (
      !changingModel &&
      (switched ||
        fastScope !== transport.state.fastScope ||
        (serviceTier === transport.state.serviceTier &&
          thinkingLevel === transport.state.thinkingLevel))
    ) {
      // A denied speed-only edit must not undo an independent native route change.
      throw error;
    }
    try {
      if (switched && oldModel) await selectBaseModel(transport, oldModel);
      if (ownedFastModelId && (switched || attemptedSpeed)) await selectOmpSpeed(transport, true);
      else if (attemptedSpeed && !switched) await selectOmpSpeed(transport, false);
      if (thinkingLevel && thinkingLevel !== transport.state.thinkingLevel) {
        await transport.selectThinkingOption(thinkingLevel);
      }
      if (
        !sameOmpModel(nativeModelForHistory(transport.state), oldModel) ||
        serviceTier !== transport.state.serviceTier ||
        thinkingLevel !== transport.state.thinkingLevel
      ) {
        throw new Error("previous configuration was not restored");
      }
    } catch (rollbackError) {
      throw new OmpRpcFaultError(
        "protocolError",
        `Omp Model selection failed (${errorMessage(error)}) and could not be rolled back: ${errorMessage(rollbackError)}`,
      );
    }
    throw error;
  }
}

function sessionFileFromRef(ref: NativeSessionRef): string {
  if (
    ref.harnessId !== ompHarnessId ||
    !isRecord(ref.locator) ||
    typeof ref.locator.sessionFile !== "string" ||
    ref.locator.sessionFile.length === 0
  ) {
    throw new Error("Omp Native Session Ref has no resumable Session file");
  }
  return ref.locator.sessionFile;
}

const MAX_SUBAGENT_TRANSCRIPT_BYTES = 8 * 1024 * 1024;

/**
 * OMP writes each child transcript next to its parent Session file as `<stem>/<subagentId>.jsonl`.
 * Returns null when the parent Session file does not use that layout, so callers fall back to RPC.
 */
function subagentTranscriptPath(
  parentSessionFile: string,
  nativeSubagentId: string,
): string | null {
  if (
    nativeSubagentId.includes("/") ||
    nativeSubagentId.includes("\\") ||
    nativeSubagentId.includes("\u0000") ||
    nativeSubagentId === "." ||
    nativeSubagentId === ".."
  ) {
    throw new Error("Omp Subagent ID is not a plain transcript file name");
  }
  if (!parentSessionFile.endsWith(".jsonl") || !path.isAbsolute(parentSessionFile)) {
    return null;
  }
  return `${parentSessionFile.slice(0, -".jsonl".length)}/${nativeSubagentId}.jsonl`;
}

type SubagentTranscriptFile =
  { status: "read"; history: OmpSessionHistory } | { status: "missing" };

async function readSubagentTranscriptFile(
  parentSessionFile: string,
  nativeSubagentId: string,
): Promise<SubagentTranscriptFile> {
  const transcriptFile = subagentTranscriptPath(parentSessionFile, nativeSubagentId);
  if (transcriptFile === null) return { status: "missing" };
  const parentDirectory = path.dirname(transcriptFile);
  let metadata;
  try {
    metadata = await stat(transcriptFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    throw error;
  }
  if (!metadata.isFile()) return { status: "missing" };
  if (metadata.size > MAX_SUBAGENT_TRANSCRIPT_BYTES) {
    throw new Error("Omp Subagent transcript exceeds the supported size");
  }
  const [resolvedTranscript, resolvedParentDirectory] = await Promise.all([
    realpath(transcriptFile),
    realpath(parentDirectory),
  ]);
  if (path.dirname(resolvedTranscript) !== resolvedParentDirectory) {
    throw new Error("Omp Subagent transcript resolves outside its parent Session directory");
  }
  return {
    status: "read",
    history: await readOmpSessionHistory(transcriptFile, MAX_SUBAGENT_TRANSCRIPT_BYTES),
  };
}

function toolFailure(toolName: string): HarnessError {
  return {
    code: "nativeFailure",
    message: `Omp Tool '${toolName}' failed`,
    retryable: false,
  };
}

function nativeText(value: JsonValue): string {
  if (typeof value === "string") return value;
  if (!isRecord(value) || !Array.isArray(value.content)) return "";
  return value.content
    .filter(
      (content): content is Record<string, JsonValue> =>
        isRecord(content) && content.type === "text" && typeof content.text === "string",
    )
    .map(({ text }) => text as string)
    .join("");
}

function boundedOutput(value: JsonValue, limit: number): HostToolOutput | undefined {
  const text = nativeText(value);
  if (text.length === 0) return undefined;
  const truncated = text.length > limit;
  return {
    content: [{ type: "text", text: truncated ? text.slice(0, limit) : text }],
    ...(truncated ? { truncated: true } : {}),
  };
}

function outputText(output: HostToolOutput | undefined): string {
  return (
    output?.content
      .filter(
        (content): content is Extract<(typeof output.content)[number], { type: "text" }> =>
          content.type === "text",
      )
      .map(({ text }) => text)
      .join("") ?? ""
  );
}

function stringField(value: JsonValue, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const field = value[key];
  if (typeof field === "string" && field.length > 0) return field;
  if (isRecord(value.input)) {
    const nested = value.input[key];
    if (typeof nested === "string" && nested.length > 0) return nested;
  }
  if (isRecord(value.arguments)) {
    const nested = value.arguments[key];
    if (typeof nested === "string" && nested.length > 0) return nested;
  }
  return undefined;
}

function numberField(value: JsonValue, key: string): number | null | undefined {
  if (!isRecord(value)) return undefined;
  const field = value[key];
  return typeof field === "number" || field === null ? field : undefined;
}

function stripDiffPrefix(pathString: string | undefined): string {
  if (typeof pathString !== "string" || pathString.length === 0) return "";
  return pathString.startsWith("a/") || pathString.startsWith("b/")
    ? pathString.slice(2)
    : pathString;
}

function displayPath(nativePath: string, cwd: string): { path: string; absolute: boolean } | null {
  const resolvedCwd = path.resolve(cwd);
  const resolvedPath = path.isAbsolute(nativePath)
    ? path.resolve(nativePath)
    : path.resolve(cwd, nativePath);
  const relative = path.relative(resolvedCwd, resolvedPath);
  const inside = relative.length > 0 && relative !== ".." && !relative.startsWith(`..${path.sep}`);
  const selected = inside ? relative : resolvedPath;
  const normalized = selected.replaceAll("\\", "/");
  if (normalized.length === 0 || normalized === ".") return null;
  return { path: normalized, absolute: !inside };
}

function fileMutatingKind(toolName: string): "edit" | "write" | null {
  const lower = toolName.toLowerCase().replaceAll(/[_-]/g, "");
  if (
    [
      "edit",
      "editfile",
      "fileedit",
      "strreplace",
      "searchreplace",
      "applypatch",
      "replace",
    ].includes(lower)
  ) {
    return "edit";
  }
  if (["write", "writefile", "filewrite", "create", "createfile"].includes(lower)) return "write";
  return null;
}

function nestedToolString(value: unknown, keys: readonly string[]): string | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of keys) {
    const field = value[key];
    if (typeof field === "string" && field.length > 0) return field;
  }
  for (const wrapper of ["input", "arguments", "params", "details"] as const) {
    const nested = nestedToolString(value[wrapper], keys);
    if (nested) return nested;
  }
  return undefined;
}

function patchFromResult(result: JsonValue): string | undefined {
  if (!isRecord(result)) return undefined;
  for (const key of ["patch", "diff", "unifiedDiff"] as const) {
    const field = result[key];
    if (typeof field === "string" && field.length > 0) return field;
  }
  if (isRecord(result.details)) {
    for (const key of ["patch", "diff", "unifiedDiff"] as const) {
      const field = result.details[key];
      if (typeof field === "string" && field.length > 0) return field;
    }
  }
  return undefined;
}

function fileChangeFromPatch(patch: string, cwd: string): HostFileChange[] | null {
  let parsed: ReturnType<typeof parsePatch>;
  try {
    parsed = parsePatch(patch);
  } catch {
    return null;
  }
  const file = parsed[0];
  if (parsed.length !== 1 || !file) return null;
  const oldFile = typeof file.oldFileName === "string" ? file.oldFileName : undefined;
  const newFile = typeof file.newFileName === "string" ? file.newFileName : undefined;
  if (!oldFile && !newFile) return null;
  const kind =
    oldFile === "/dev/null" || !oldFile
      ? "add"
      : newFile === "/dev/null" || !newFile
        ? "delete"
        : "update";
  const candidate = kind === "delete" ? oldFile : (newFile ?? oldFile);
  const rawPath = stripDiffPrefix(candidate);
  if (!rawPath || rawPath === "/dev/null") return null;
  const displayed = displayPath(rawPath, cwd);
  if (!displayed) return null;
  return [{ path: displayed.path, kind, unifiedDiff: patch }];
}

function synthesizeFileChange(
  kind: "edit" | "write",
  args: unknown,
  cwd: string,
): HostFileChange[] | null {
  const filePath = nestedToolString(args, ["path", "file_path", "filePath", "file"]);
  if (!filePath) return null;
  const displayed = displayPath(filePath, cwd);
  if (!displayed) return null;
  if (kind === "write") {
    const content = nestedToolString(args, [
      "content",
      "new_string",
      "newString",
      "newText",
      "text",
    ]);
    if (content === undefined) return null;
    const oldHeader = "/dev/null";
    const newHeader = displayed.absolute ? displayed.path : `b/${displayed.path}`;
    return [
      {
        path: displayed.path,
        kind: "add",
        unifiedDiff: createTwoFilesPatch(oldHeader, newHeader, "", content, "", "", { context: 3 }),
        diffScope: "fragment",
      },
    ];
  }
  const oldText = nestedToolString(args, ["old_string", "oldString", "oldText", "old_text"]);
  const newText = nestedToolString(args, [
    "new_string",
    "newString",
    "newText",
    "new_text",
    "content",
  ]);
  if (oldText === undefined || newText === undefined) return null;
  const oldHeader = displayed.absolute ? displayed.path : `a/${displayed.path}`;
  const newHeader = displayed.absolute ? displayed.path : `b/${displayed.path}`;
  return [
    {
      path: displayed.path,
      kind: "update",
      unifiedDiff: createTwoFilesPatch(oldHeader, newHeader, oldText, newText, "", "", {
        context: 3,
      }),
      diffScope: "fragment",
    },
  ];
}

function reliableFileChange(
  toolName: string,
  args: unknown,
  result: JsonValue,
  cwd: string,
): HostFileChange[] | null {
  const kind = fileMutatingKind(toolName);
  if (!kind) return null;
  const patch = patchFromResult(result);
  if (patch) {
    const fromPatch = fileChangeFromPatch(patch, cwd);
    if (fromPatch) return fromPatch;
  }
  return synthesizeFileChange(kind, args, cwd) ?? synthesizeFileChange(kind, result, cwd);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

class OmpHarnessSession implements HarnessSession {
  readonly harnessId: HarnessId = ompHarnessId;
  readonly capabilities: HarnessSessionCapabilities;
  readonly commands: HarnessCommandCapability;
  readonly initialState: HarnessSessionState;
  readonly initialUsage: HostUsage | null;
  readonly outputs: AsyncIterable<HarnessOutput>;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly #closeTimeoutMs: number;
  readonly #createTransport: OmpAdapterDependencies["createTransport"];
  readonly #cwd: string;
  readonly #onClosed: () => void;
  #requestedModel: HarnessModelRef | undefined;
  #requestedThinkingOptionId: HarnessThinkingOptionId | undefined;
  #fastModelId: string | null;
  readonly #speedScope: string;
  #hasNativeRef: boolean;
  #mayHaveTurns: boolean;
  readonly #toolOutputLimit: number;
  readonly #accountCredits: OmpAccountCredits;
  #modelIndex: ReturnType<typeof createOmpModelIndex>;
  #permissionMode: OmpPermissionMode;
  #permissionModeId: HarnessPermissionModeId;
  #acceptingTurn = false;
  #active: ActiveTurn | null = null;
  #closePromise: Promise<void> | null = null;
  #configuring = false;
  #modelStateWrites = Promise.resolve();
  #phase: SessionPhase = "open";
  #starting: Promise<OmpTurnTransport> | null = null;
  #restarting: Promise<void> | null = null;
  readonly #retiredTransports = new WeakSet<OmpTurnTransport>();
  #candidateTransport: OmpTurnTransport | null = null;
  #candidateFault: OmpRpcFaultError | null = null;
  #state: HarnessSessionState = {};
  #transport: OmpTurnTransport | null = null;
  #usage: HostUsage | null;
  #accountKey: string | null;
  #streamingAccountKey: string | null | undefined;
  #usageGeneration = 0;
  #usageRefreshSequence = 0;

  constructor(
    cwd: string,
    createTransport: OmpAdapterDependencies["createTransport"],
    onClosed: () => void,
    options: {
      accountCredits: OmpAccountCredits;
      initialAccountKey?: string | null;
      closeTimeoutMs: number;
      model?: HarnessModelRef;
      thinkingOptionId?: HarnessThinkingOptionId;
      toolOutputLimit: number;
      supportsThinkingSelection: boolean;
      permissionMode: OmpPermissionMode;
      permissionModeId: HarnessPermissionModeId;
      startedTransport?: OmpTurnTransport;
      fastModelId?: string | null;
      speedScope?: string;
      startedModels?: readonly OmpNativeModel[];
      startedThinkingLevels?: HarnessThinkingOptionId[] | null;
      initialUsage?: HostUsage | null;
      usageHistory?: { requests: HostUsageRequest[]; complete: boolean };
    },
  ) {
    this.#cwd = cwd;
    this.#createTransport = createTransport;
    this.#onClosed = onClosed;
    this.#closeTimeoutMs = options.closeTimeoutMs;
    this.#requestedModel = options.model;
    this.#requestedThinkingOptionId = options.thinkingOptionId;
    this.#fastModelId = options.fastModelId ?? null;
    this.#speedScope = options.speedScope ?? randomUUID();
    this.#hasNativeRef = !!options.startedTransport;
    this.#mayHaveTurns = this.#hasNativeRef;
    this.#toolOutputLimit = options.toolOutputLimit;
    this.#accountCredits = options.accountCredits;
    this.#accountKey = options.initialAccountKey ?? null;
    this.#permissionMode = options.permissionMode;
    this.#permissionModeId = options.permissionModeId;
    this.capabilities = ((session) => ({
      configuration: {
        selectModel: true,
        selectThinkingOption: options.supportsThinkingSelection,
        selectPermissionMode: true,
        permissionModeScope: "live" as const,
      },
      history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: true },
      subagents: { observe: true, readTranscript: true },
      confirmedSteer: "text" as const,
      get steer(): boolean {
        return session.#canSteerActiveTurn();
      },
    }))(this);
    this.commands = {
      list: async () => ({ ok: true, value: this.#liveCommandCatalog() }),
      execute: (command) => this.#executeHarnessCommand(command),
    };
    this.#transport = options.startedTransport ?? null;
    this.#modelIndex = createOmpModelIndex(options.startedModels ?? []);
    this.initialState = options.startedTransport
      ? harnessStateFromOmp(
          options.startedTransport.state,
          options.startedThinkingLevels ?? null,
          this.#modelIndex,
          this.#permissionModeId,
          this.#speedScope,
        )
      : { effectivePermissionModeId: this.#permissionModeId };
    this.initialUsage = options.initialUsage ?? null;
    this.#usage = this.initialUsage;
    this.#state = this.initialState;
    this.outputs = this.#channel.outputs;
    // A created Session has no native history yet; an opened one replays it for Host metering.
    const usageHistory =
      options.usageHistory ??
      (options.startedTransport
        ? { requests: [], complete: false }
        : { requests: [], complete: true });
    for (const request of usageHistory.requests) this.#event({ type: "usage.request", request });
    this.#event({ type: "usage.history", complete: usageHistory.complete });
  }

  handleAssistantStart(message: unknown): void {
    if (this.#phase !== "open") return;
    const account = ompStreamingAccount(message);
    if (account === undefined) return;
    const previous = this.#displayedAccount();
    this.#streamingAccountKey = account;
    if (previous !== account) this.#event({ type: "session.accountCredits.changed" });
  }

  handleAssistantSummary(messages: readonly unknown[]): void {
    for (let i = messages.length - 1; i >= 0; i--) {
      const key = ompMessageAccount(messages[i]);
      if (key !== undefined) {
        this.#finishAccountAttempt(key);
        return;
      }
    }
    this.#finishAccountAttempt(undefined);
  }

  #finishAccountAttempt(accountKey: string | null | undefined): void {
    if (this.#phase !== "open") return;
    const previous = this.#displayedAccount();
    if (accountKey !== undefined) this.#accountKey = accountKey;
    this.#streamingAccountKey = undefined;
    if (previous !== this.#accountKey) this.#event({ type: "session.accountCredits.changed" });
  }

  handleTransportUsage(observation: OmpUsageObservation): void {
    if (this.#phase !== "open") return;
    this.#finishAccountAttempt(ompMessageAccount(observation.message));
    const record = ompUsageRecord(observation.message, observation);
    if (record?.kind === "request") this.#event({ type: "usage.request", request: record.request });
    else if (record?.kind === "missing") this.#event({ type: "usage.history", complete: false });
  }

  #displayedAccount(): string | null {
    return this.#streamingAccountKey === undefined ? this.#accountKey : this.#streamingAccountKey;
  }

  async readAccountCredits(): Promise<AccountCreditsSnapshot | null> {
    const key = this.#displayedAccount();
    if (this.#phase !== "open" || key === null) return null;
    const credits = await this.#accountCredits.forAccount(key);
    return this.#phase === "open" && key === this.#displayedAccount() ? credits : null;
  }

  handleTransportFault(error: OmpRpcFaultError, transport?: OmpTurnTransport): void {
    if (transport) {
      if (this.#retiredTransports.has(transport)) return;
      if (transport === this.#candidateTransport) {
        this.#candidateFault ??= error;
        return;
      }
    }
    queueMicrotask(() => {
      if (transport && (this.#retiredTransports.has(transport) || this.#transport !== transport)) {
        return;
      }
      this.#fault(error);
    });
  }

  handleTransportEvent(event: OmpTurnEvent): void {
    if (this.#phase !== "open") return;
    if (this.#active) return;
    this.#handleBackgroundSubagentEvent(event);
  }

  #backgroundStatus(
    status: Extract<OmpTurnEvent, { type: "subagent.updated" }>["status"],
  ): HostSubagentStatus {
    return status === "pending" || status === "running"
      ? "running"
      : status === "interrupted"
        ? "interrupted"
        : status;
  }

  #handleBackgroundSubagentEvent(event: OmpTurnEvent): void {
    if (event.type === "subagent.transcript.changed") {
      this.#event({
        type: "subagent.transcript.changed",
        nativeSubagentId: event.nativeSubagentId,
      });
      return;
    }
    if (
      event.type !== "subagent.started" &&
      event.type !== "subagent.updated" &&
      event.type !== "subagent.completed"
    ) {
      return;
    }
    if (event.type === "subagent.started") {
      this.#event({
        type: "subagent.state.changed",
        nativeSubagentId: event.nativeSubagentId,
        status: "running",
      });
      return;
    }
    if (event.type === "subagent.updated") {
      const status = this.#backgroundStatus(event.status);
      this.#event({
        type: "subagent.state.changed",
        nativeSubagentId: event.nativeSubagentId,
        status,
        ...(event.resultSummary ? { resultSummary: event.resultSummary } : {}),
      });
      return;
    }
    const status: HostSubagentStatus = event.isError ? "failed" : "completed";
    this.#event({
      type: "subagent.state.changed",
      nativeSubagentId: event.nativeSubagentId,
      status,
      ...(event.resultSummary ? { resultSummary: event.resultSummary } : {}),
    });
  }

  #subagentConfiguration(): SubagentConfiguration {
    const state = this.#state;
    const model = this.#transport?.state.modelId;
    return {
      ...(model ? { model } : {}),
      ...(state.effectiveThinkingOptionId
        ? { reasoningEffort: state.effectiveThinkingOptionId }
        : {}),
    };
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    const result = await this.#readSnapshot();
    return result.ok
      ? { ok: true, value: configureSubagentSnapshot(result.value, this.#subagentConfiguration()) }
      : result;
  }

  async #readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#phase !== "open" && this.#phase !== "faulted") {
      return { ok: false, error: invalidState("Omp Session is not open") };
    }
    if (this.#active || this.#acceptingTurn || this.#configuring) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Omp Session cannot read history while another operation is active",
          retryable: true,
        },
      };
    }
    try {
      const transport = this.#phase === "faulted" ? this.#transport : await this.#ensureTransport();
      if (!transport)
        return { ok: false, error: invalidState("Omp Session has no history transport") };
      let history: OmpSessionHistory;
      if (this.#phase === "faulted") {
        // A failed writer must stop before its durable history can be forked.
        // Read only: preserve the fault and never restart the source Session.
        await transport.close();
        const sessionFile = transport.state.sessionFile;
        if (!sessionFile) throw new Error("Omp faulted Session has no persisted history");
        await verifyOmpSessionCwd({
          sessionFile,
          sessionId: transport.state.sessionId,
          expectedCwd: this.#cwd,
        });
        history = await readOmpSessionHistory(sessionFile);
      } else {
        history = await transport.getEntries();
      }
      return {
        ok: true,
        value: {
          ...mapOmpSnapshot(history, {
            sessionId: transport.state.sessionId,
            model: nativeModelForHistory(transport.state),
            models: this.#modelIndex.models,
          }),
          state: this.#state,
        },
      };
    } catch (error) {
      return { ok: false, error: normalizedError(error, "nativeFailure") };
    }
  }

  execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>;
  execute(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>>;
  execute(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>>;
  execute(command: InteractionRespondCommand): Promise<HarnessResult<InteractionRespondAccepted>>;
  execute(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>>;
  execute(command: ThinkingSelectCommand): Promise<HarnessResult<ThinkingSelectCompleted>>;
  execute(
    command: PermissionModeSelectCommand,
  ): Promise<HarnessResult<PermissionModeSelectCompleted>>;
  async execute(
    command: HostCommand,
  ): Promise<
    HarnessResult<
      | TurnStartAccepted
      | TurnSteerAccepted
      | TurnCancelAccepted
      | InteractionRespondAccepted
      | ModelSelectCompleted
      | ThinkingSelectCompleted
      | PermissionModeSelectCompleted
    >
  > {
    if (this.#phase !== "open") {
      return { ok: false, error: invalidState("Omp Session is not open") };
    }
    if (command.type === "turn.cancel") return this.#cancel(command);
    if (command.type === "turn.steer") return this.#steer(command);
    if (command.type === "interaction.respond") return this.#respond(command);
    if (command.type === "model.select") return this.#selectModel(command);
    if (command.type === "thinking.select") return this.#selectThinking(command);
    if (command.type === "permissionMode.select") return this.#selectPermissionMode(command);
    if (this.#acceptingTurn || this.#active || this.#configuring) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Omp Session already has an active Turn",
          retryable: true,
        },
      };
    }
    const text = command.input.map((input) => input.text).join("\n");
    if (text.length === 0) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Omp text Turn must not be empty",
          retryable: false,
        },
      };
    }

    this.#acceptingTurn = true;
    try {
      // OMP does not create a journal for configuration or local commands alone.
      const noHistory = !this.#mayHaveTurns;
      let transport: OmpTurnTransport;
      try {
        transport = await this.#ensureTransport();
      } catch (error) {
        return { ok: false, error: normalizedError(error, "unavailable") };
      }
      if (this.#phase !== "open") {
        return { ok: false, error: invalidState("Omp Session became unavailable during startup") };
      }

      let beforeHistory: HostThreadSnapshot;
      if (noHistory) {
        beforeHistory = { turns: [] };
      } else {
        try {
          beforeHistory = mapOmpSnapshot(await transport.getEntries(), {
            sessionId: transport.state.sessionId,
            model: nativeModelForHistory(transport.state),
          });
        } catch (error) {
          return { ok: false, error: normalizedError(error, "protocolError") };
        }
      }

      let resolveCompletion = (): void => undefined;
      const completion = new Promise<void>((resolve) => {
        resolveCompletion = resolve;
      });
      const item: HostAgentMessageItem = {
        type: "agentMessage",
        itemId: this.#newItemId(),
        text: "",
      };
      const active: ActiveTurn = {
        command,
        agentItem: item,
        agentMessageId: null,
        compactionItem: null,
        sawAssistantMessage: false,
        acceptedSteerCount: 0,
        acceptingSteers: true,
        pendingSteers: new Set(),
        reasoningItem: null,
        tools: new Map(),
        interactions: new Map(),
        interactionByNativeId: new Map(),
        subagents: new OmpSubagentLifecycle({
          newItemId: () => this.#newItemId(),
          emit: (event) => this.#event(event),
        }),
        cancellationRequested: false,
        beforeNativeTurnKeys: new Set(
          beforeHistory.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey),
        ),
        completion,
        resolveCompletion,
      };
      this.#active = active;
      this.#event({ type: "turn.started", turnId: command.turnId });
      this.#event({ type: "item.started", turnId: command.turnId, item });

      void transport
        .runTurn(text, (event) => this.#handleTurnEvent(active, event))
        .then(async (result) => {
          if (active.admission) await active.admission;
          if (!result.agentInvoked) {
            await this.#observeTurnState(transport, "unconfirmed");
            this.#completeTurn(
              active,
              result.error !== undefined
                ? { status: "failed", error: normalizedError(result.error, "nativeFailure") }
                : result.cancelled
                  ? { status: "cancelled", reason: "Cancelled by user" }
                  : { status: "succeeded" },
              result.text,
              undefined,
              true,
            );
            return;
          }
          try {
            this.#mayHaveTurns = true;
            const identity = await this.#completedTurnIdentity(active, transport);
            await this.#observeTurnState(transport, "persisted");
            this.#completeTurn(
              active,
              result.cancelled
                ? {
                    status: "cancelled",
                    reason: "Cancelled by user",
                    checkpoint: identity.checkpoint,
                  }
                : { status: "succeeded", checkpoint: identity.checkpoint },
              result.text,
              identity.nativeTurnRef,
            );
          } catch (error) {
            if (this.#phase === "open") await this.#observeTurnState(transport, "unconfirmed");
            this.#completeTurn(active, {
              status: "failed",
              error: normalizedError(error, "protocolError"),
            });
          }
        })
        .catch(async (error: unknown) => {
          if (active.admission) await active.admission;
          let identity:
            { nativeTurnRef: NativeTurnRef; checkpoint: NativeCheckpointRef } | undefined;
          try {
            identity = await this.#completedTurnIdentity(active, transport);
            this.#mayHaveTurns = true;
          } catch {
            // A failed native Turn may not have persisted a stable User Entry.
          }
          if (this.#phase === "open")
            await this.#observeTurnState(transport, identity ? "persisted" : "unconfirmed");
          this.#completeTurn(
            active,
            {
              status: "failed",
              error: normalizedError(error, "nativeFailure"),
              ...(identity ? { checkpoint: identity.checkpoint } : {}),
            },
            undefined,
            identity?.nativeTurnRef,
          );
        });

      return { ok: true, value: { turnId: command.turnId } };
    } finally {
      this.#acceptingTurn = false;
    }
  }

  close(): Promise<void> {
    if (!this.#closePromise) {
      this.#closePromise = this.#close().finally(this.#onClosed);
    }
    return this.#closePromise;
  }

  async #selectModel(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>> {
    if (this.#acceptingTurn || this.#configuring || this.#starting) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Omp Session cannot select a Model while another operation is active",
          retryable: true,
        },
      };
    }
    this.#configuring = true;
    try {
      return await this.#withModelState(() => this.#applyModelSelection(command));
    } finally {
      this.#configuring = false;
    }
  }

  // Turn admission/settlement and the composer both publish the model and persist its preference.
  #withModelState<T>(update: () => Promise<T>): Promise<T> {
    const result = this.#modelStateWrites.then(update);
    this.#modelStateWrites = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #restartTransportForCatalogRefresh(current: OmpTurnTransport): Promise<{
    transport: OmpTurnTransport;
    models: OmpNativeModel[];
    index: ReturnType<typeof createOmpModelIndex>;
    persisted: boolean;
  } | null> {
    const persisted = this.#mayHaveTurns;
    const sessionFile = persisted ? current.state.sessionFile : null;
    if (persisted && !sessionFile) return null;
    const nativeSessionId = current.state.sessionId;
    const createForMode = (mode: OmpPermissionMode, file: string | null): OmpTurnTransport => {
      const next = this.#createTransport({
        cwd: this.#cwd,
        ...(file ? { sessionFile: file } : {}),
        permissionMode: mode,
        onFault: (error) => this.handleTransportFault(error, next),
        onSubagentEvent: (event) => this.handleTransportEvent(event),
        onAssistantStart: (message) => this.handleAssistantStart(message),
        onAssistantSummary: (messages) => this.handleAssistantSummary(messages),
        onUsage: (observation) => this.handleTransportUsage(observation),
      });
      return next;
    };
    let resolveRestart = (): void => undefined;
    let rejectRestart = (_error: unknown): void => undefined;
    const restarting = new Promise<void>((resolve, reject) => {
      resolveRestart = resolve;
      rejectRestart = reject;
    });
    // Prevent unhandled rejection when no concurrent close() is awaiting this restart.
    void restarting.catch(() => undefined);
    this.#restarting = restarting;
    let replacement: OmpTurnTransport | null = null;
    let oldExited = false;
    let replacementExited = true;
    let cleanupError: unknown = null;
    try {
      this.#retiredTransports.add(current);
      try {
        await current.close();
        oldExited = true;
        this.#transport = null;
      } catch (closeError) {
        cleanupError = closeError;
        throw closeError;
      }
      if (this.#phase !== "open") {
        throw new OmpAdapterFaultError(
          invalidState("Omp Session closed during Model catalog reload"),
        );
      }
      replacement = createForMode(this.#permissionMode, sessionFile);
      replacementExited = false;
      this.#candidateTransport = replacement;
      this.#candidateFault = null;
      await replacement.start();
      if (this.#candidateFault) throw this.#candidateFault;
      if (this.#phase !== "open") {
        throw new OmpAdapterFaultError(
          invalidState("Omp Session closed during Model catalog reload"),
        );
      }
      if (persisted && replacement.state.sessionId !== nativeSessionId) {
        throw new Error("Omp Model catalog reload changed the Native Session identity");
      }
      const models = await replacement.getAvailableModels();
      if (this.#candidateFault) throw this.#candidateFault;
      if (this.#phase !== "open") {
        throw new OmpAdapterFaultError(
          invalidState("Omp Session closed during Model catalog reload"),
        );
      }
      const index = createOmpModelIndex(models);
      if (persisted) {
        await this.#restoreAfterRestart(replacement);
        if (this.#candidateFault) throw this.#candidateFault;
        if (this.#phase !== "open") {
          throw new OmpAdapterFaultError(
            invalidState("Omp Session closed during Model catalog reload"),
          );
        }
      }
      this.#candidateTransport = null;
      this.#candidateFault = null;
      this.#transport = replacement;
      this.#modelIndex = index;
      return { transport: replacement, models, index, persisted };
    } catch (error) {
      if (replacement && this.#candidateTransport === replacement) {
        this.#candidateTransport = null;
        this.#candidateFault = null;
      }
      if (replacement) {
        this.#retiredTransports.add(replacement);
        try {
          await replacement.close();
          replacementExited = true;
        } catch (closeError) {
          cleanupError ??= closeError;
          this.#transport = replacement;
        }
      }
      let recovered = false;
      if (this.#phase === "open") {
        if (persisted && sessionFile && oldExited && replacementExited) {
          let recovery: OmpTurnTransport | null = null;
          try {
            recovery = createForMode(this.#permissionMode, sessionFile);
            this.#candidateTransport = recovery;
            this.#candidateFault = null;
            await recovery.start();
            if (this.#candidateFault) throw this.#candidateFault;
            if (recovery.state.sessionId !== nativeSessionId) {
              throw new Error("Omp Model catalog recovery changed the Native Session identity");
            }
            const thinkingLevels = await recovery.getAvailableThinkingLevels();
            await this.#restoreAfterRestart(recovery);
            if (this.#candidateFault) throw this.#candidateFault;
            this.#candidateTransport = null;
            this.#candidateFault = null;
            this.#transport = recovery;
            this.#publishTransportState(recovery.state, thinkingLevels);
            recovered = true;
          } catch (recoveryError) {
            if (recovery && this.#candidateTransport === recovery) {
              this.#candidateTransport = null;
              this.#candidateFault = null;
            }
            if (recovery) {
              this.#retiredTransports.add(recovery);
              try {
                await recovery.close();
              } catch (closeError) {
                cleanupError ??= closeError;
                this.#transport = recovery;
              }
            }
            if (!cleanupError) this.#transport = null;
            this.#fault(
              new OmpAdapterFaultError({
                code: "nativeFailure",
                message: `Omp Model catalog reload failed and the previous Session could not be recovered: ${errorMessage(recoveryError)}`,
                retryable: true,
              }),
            );
          }
        } else {
          if (!cleanupError) this.#transport = null;
          this.#fault(error);
        }
      }
      if (recovered) {
        // Recovery succeeded; do not rethrow raw OmpRpcFaultError to outer handler that faults the Session.
        throw new OmpAdapterFaultError(normalizedError(error, "nativeFailure"));
      }
      throw error;
    } finally {
      if (this.#restarting === restarting) this.#restarting = null;
      if (cleanupError !== null) rejectRestart(cleanupError);
      else resolveRestart();
    }
  }

  async #applyModelSelection(
    command: ModelSelectCommand,
  ): Promise<HarnessResult<ModelSelectCompleted>> {
    try {
      let model: HarnessModelRef;
      try {
        model = validateOmpModel(command.model);
      } catch (error) {
        return { ok: false, error: normalizedError(error, "invalidRequest") };
      }
      const transport = this.#transport;
      if (!transport) {
        await this.#ensureTransport(model, true);
        this.#requestedModel = model;
        return { ok: true, value: { completed: true } };
      }
      let activeTransport = transport;
      const previousNative = nativeModelFromState(activeTransport.state);
      const previousThinking = activeTransport.state.thinkingLevel;
      const previousFastModelId = this.#fastModelId;
      let index: ReturnType<typeof createOmpModelIndex>;
      try {
        index = createOmpModelIndex(await activeTransport.getAvailableModels());
      } catch (error) {
        return { ok: false, error: normalizedError(error, "invalidRequest") };
      }
      let restarted = false;
      let restartedPersisted = false;
      if (!index.byId.has(model.id)) {
        if (this.#active) {
          return {
            ok: false,
            error: {
              code: "sessionBusy",
              message: "Omp Session cannot reload its Model catalog while a Turn is active",
              retryable: true,
            },
          };
        }
        const reloaded = await this.#restartTransportForCatalogRefresh(activeTransport);
        if (reloaded) {
          activeTransport = reloaded.transport;
          index = reloaded.index;
          restarted = true;
          restartedPersisted = reloaded.persisted;
        }
      }
      let requested: OmpNativeModelRef;
      try {
        this.#modelIndex = index;
        requested = resolveOmpModelRef(model, this.#modelIndex);
      } catch (error) {
        if (restarted && this.#phase === "open") {
          if (!restartedPersisted) {
            if (
              previousNative &&
              !sameOmpModel(nativeModelFromState(activeTransport.state), previousNative) &&
              index.byId.has(index.ref(previousNative).id)
            ) {
              await activeTransport.selectModel(previousNative).catch(() => undefined);
            }
            if (previousThinking && activeTransport.state.thinkingLevel !== previousThinking) {
              await activeTransport.selectThinkingOption(previousThinking).catch(() => undefined);
            }
            await this.#restoreAfterRestart(activeTransport).catch(() => undefined);
          }
          const restoredLevels = await activeTransport
            .getAvailableThinkingLevels()
            .catch(() => activeTransport.state.availableThinkingLevels);
          const actualState = this.#projectState(activeTransport.state, restoredLevels);
          if (
            !sameHarnessModelRef(actualState.effectiveModel, this.#state.effectiveModel) ||
            actualState.effectiveThinkingOptionId !== this.#state.effectiveThinkingOptionId ||
            previousFastModelId !== this.#fastModelId
          ) {
            this.#publishState(actualState);
          }
        }
        return { ok: false, error: normalizedError(error, "invalidRequest") };
      }
      const previousModel = nativeModelFromState(activeTransport.state);
      const changingModel = !sameOmpModel(previousModel, requested);
      if (
        this.#active &&
        changingModel &&
        (requested.serviceTier === "priority" ||
          previousModel?.serviceTier === "priority" ||
          this.#fastModelId !== null)
      ) {
        return {
          ok: false,
          error: {
            code: "sessionBusy",
            message: "Omp cannot switch models and Fast mode together during an active Turn",
            retryable: true,
          },
        };
      }
      await applyOmpModel(activeTransport, requested, this.#fastModelId, async (selection) => {
        const current = activeTransport.state;
        const reconciled = changingModel
          ? await reconcileThinkingLevel(
              activeTransport,
              current,
              await activeTransport.getAvailableThinkingLevels(),
            )
          : { state: current, thinkingLevels: current.availableThinkingLevels };
        const state = this.#projectState(reconciled.state, reconciled.thinkingLevels);
        this.#confirmModel(model, state);
        if (this.#hasNativeRef && selection !== this.#fastModelId) {
          await writeOmpSpeedSelection(reconciled.state, this.#speedScope, selection);
        }
        this.#fastModelId = selection;
        this.#requestedModel = model;
        this.#publishState(state);
      });
      if (changingModel) {
        this.#invalidateUsage();
        void this.#refreshUsage();
      }
      return { ok: true, value: { completed: true } };
    } catch (error) {
      if (error instanceof OmpRpcFaultError) {
        this.#fault(error);
        void this.#transport?.close().catch(() => undefined);
      }
      return { ok: false, error: normalizedError(error, "nativeFailure") };
    }
  }

  #confirmModel(requested: HarnessModelRef, state: HarnessSessionState): void {
    if (!sameHarnessModelRef(state.effectiveModel, requested)) {
      throw new OmpAdapterFaultError({
        code: "nativeFailure",
        message: "Omp did not activate the requested Model and speed",
        retryable: false,
      });
    }
  }

  async #selectThinking(
    command: ThinkingSelectCommand,
  ): Promise<HarnessResult<ThinkingSelectCompleted>> {
    if (!this.capabilities.configuration.selectThinkingOption) {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: "Omp Thinking selection is unavailable",
          retryable: false,
        },
      };
    }
    if (this.#acceptingTurn || this.#configuring) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Omp Session cannot select Thinking while another operation is active",
          retryable: true,
        },
      };
    }
    const transport = this.#transport;
    if (!transport) {
      return {
        ok: false,
        error: invalidState("Omp Thinking selection requires a started Native Session"),
      };
    }
    const parsedThinkingOptionId = harnessThinkingOptionIdSchema.safeParse(
      command.thinkingOptionId,
    );
    if (!parsedThinkingOptionId.success) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Omp Thinking option is invalid",
          retryable: false,
        },
      };
    }
    const thinkingOptionId = parsedThinkingOptionId.data;
    this.#configuring = true;
    try {
      let state: OmpSessionState;
      let thinkingLevels: HarnessThinkingOptionId[] | null;
      try {
        state = await transport.selectThinkingOption(thinkingOptionId);
        thinkingLevels = await transport.getAvailableThinkingLevels();
      } catch (error) {
        if (error instanceof OmpRpcFaultError) this.#fault(error);
        return { ok: false, error: normalizedError(error, "nativeFailure") };
      }
      if (!thinkingLevels) {
        return {
          ok: false,
          error: {
            code: "unsupported",
            message: "Omp Thinking discovery became unavailable",
            retryable: false,
          },
        };
      }
      try {
        this.#publishTransportState(state, thinkingLevels);
        this.#requestedThinkingOptionId = thinkingOptionId;
      } catch (error) {
        if (error instanceof OmpRpcFaultError) this.#fault(error);
        return { ok: false, error: normalizedError(error, "protocolError") };
      }
      return { ok: true, value: { completed: true } };
    } finally {
      this.#configuring = false;
    }
  }

  async #selectPermissionMode(
    command: PermissionModeSelectCommand,
  ): Promise<HarnessResult<PermissionModeSelectCompleted>> {
    if (this.#acceptingTurn || this.#active || this.#configuring) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Omp Session cannot select Permission Mode while another operation is active",
          retryable: true,
        },
      };
    }
    let permissionMode: OmpPermissionMode;
    let permissionModeId: HarnessPermissionModeId;
    try {
      permissionModeId = harnessPermissionModeIdSchema.parse(command.permissionModeId);
      permissionMode = decodeOmpPermissionModeId(permissionModeId);
    } catch (error) {
      return { ok: false, error: normalizedError(error, "invalidRequest") };
    }
    if (permissionModeId === this.#permissionModeId) {
      return { ok: true, value: { completed: true } };
    }
    const transport = this.#transport;
    if (!transport || !this.#mayHaveTurns) {
      if (transport) {
        this.#configuring = true;
        try {
          await transport.close();
          this.#transport = null;
        } finally {
          this.#configuring = false;
        }
      }
      this.#permissionMode = permissionMode;
      this.#permissionModeId = permissionModeId;
      this.#state = { ...this.#state, effectivePermissionModeId: permissionModeId };
      this.#event({ type: "session.state.changed", state: this.#state });
      return { ok: true, value: { completed: true } };
    }
    const sessionFile = transport.state.sessionFile;
    if (!sessionFile) {
      return {
        ok: false,
        error: invalidState("Omp Permission Mode selection requires a persisted Native Session"),
      };
    }
    this.#configuring = true;
    const nativeSessionId = transport.state.sessionId;
    const transportOptions = (mode: OmpPermissionMode): OmpRpcSessionOptions => ({
      cwd: this.#cwd,
      sessionFile,
      permissionMode: mode,
      onFault: (error) => queueMicrotask(() => this.#fault(error)),
      onSubagentEvent: (event) => this.handleTransportEvent(event),
      onAssistantStart: (message) => this.handleAssistantStart(message),
      onAssistantSummary: (messages) => this.handleAssistantSummary(messages),
      onUsage: (observation) => this.handleTransportUsage(observation),
    });
    try {
      let replacement: OmpTurnTransport | null = null;
      try {
        replacement = this.#createTransport(transportOptions(permissionMode));
        await transport.close();
        await replacement.start();
        if (replacement.state.sessionId !== nativeSessionId) {
          throw new Error("Omp Permission Mode restart changed the Native Session identity");
        }
        const thinkingLevels = await replacement.getAvailableThinkingLevels();
        await this.#restoreAfterRestart(replacement);
        this.#transport = replacement;
        this.#permissionMode = permissionMode;
        this.#permissionModeId = permissionModeId;
        this.#publishTransportState(replacement.state, thinkingLevels);
        return { ok: true, value: { completed: true } };
      } catch (error) {
        await replacement?.close().catch(() => undefined);
        let recovery: OmpTurnTransport | null = null;
        try {
          recovery = this.#createTransport(transportOptions(this.#permissionMode));
          await recovery.start();
          if (recovery.state.sessionId !== nativeSessionId) {
            throw new Error("Omp Permission Mode recovery changed the Native Session identity");
          }
          const thinkingLevels = await recovery.getAvailableThinkingLevels();
          await this.#restoreAfterRestart(recovery);
          this.#transport = recovery;
          this.#publishTransportState(recovery.state, thinkingLevels);
        } catch (recoveryError) {
          await recovery?.close().catch(() => undefined);
          this.#transport = null;
          this.#fault(
            new OmpAdapterFaultError({
              code: "nativeFailure",
              message: `Omp Permission Mode switch failed and the previous Session could not be recovered: ${errorMessage(recoveryError)}`,
              retryable: true,
            }),
          );
        }
        return { ok: false, error: normalizedError(error, "nativeFailure") };
      }
    } finally {
      this.#configuring = false;
    }
  }

  async #respond(
    command: InteractionRespondCommand,
  ): Promise<HarnessResult<InteractionRespondAccepted>> {
    const active = this.#active;
    const pending = active?.interactions.get(command.interactionId);
    if (!active || !pending) {
      return {
        ok: false,
        error: invalidState("Omp Interaction Response must reference a pending Interaction"),
      };
    }
    const transport = this.#transport;
    if (!transport) return { ok: false, error: invalidState("Omp transport is unavailable") };

    let response: OmpInteractionResponse;
    if (pending.interaction.type === "approval") {
      if (command.response.type !== "approval") {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Omp Approval requires an Approval Response",
            retryable: false,
          },
        };
      }
      const validation = validateHostApprovalResponse(pending.interaction, command.response);
      if (validation) return { ok: false, error: validation };
      const { actionId } = command.response;
      response = {
        requestId: pending.nativeRequest.requestId,
        value: pending.interaction.actions.find((action) => action.id === actionId)!.label,
      };
    } else {
      if (command.response.type !== "question") {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Omp Question requires a Question Response",
            retryable: false,
          },
        };
      }
      const validation = validateHostQuestionResponse(pending.interaction, command.response);
      if (validation) return { ok: false, error: validation };
      const answers = command.response.answers.answer ?? [];
      if (command.response.cancelled) {
        response = { requestId: pending.nativeRequest.requestId, cancelled: true };
      } else if (pending.nativeRequest.method === "form") {
        const data = pending.nativeRequest.form.decode(command.response.answers);
        if (!data) {
          return {
            ok: false,
            error: { code: "invalidRequest", message: "Invalid Omp form answer", retryable: false },
          };
        }
        response = { requestId: pending.nativeRequest.requestId, data };
      } else if (pending.nativeRequest.method === "confirm") {
        response = {
          requestId: pending.nativeRequest.requestId,
          confirmed: answers[0] === "yes",
        };
      } else {
        const value = answers[0];
        if (value === undefined) {
          return {
            ok: false,
            error: {
              code: "invalidRequest",
              message: "Omp Question Response has no answer",
              retryable: false,
            },
          };
        }
        response = { requestId: pending.nativeRequest.requestId, value };
      }
    }
    try {
      await transport.respondToInteraction(response);
      return { ok: true, value: { accepted: true } };
    } catch (error) {
      return { ok: false, error: normalizedError(error, "nativeFailure") };
    }
  }

  #canSteerActiveTurn(): boolean {
    const active = this.#active;
    return Boolean(
      this.#phase === "open" &&
      active &&
      !active.cancellationRequested &&
      active.acceptingSteers &&
      active.tools.size > 0 &&
      this.#transport,
    );
  }

  async #steer(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>> {
    const text = command.input.map((input) => input.text).join("\n");
    if (text.length === 0) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Omp steer text must not be empty",
          retryable: false,
        },
      };
    }
    const active = this.#active;
    const transport = this.#transport;
    if (
      !active ||
      !transport ||
      active.command.turnId !== command.turnId ||
      !this.#canSteerActiveTurn()
    ) {
      return { ok: false, error: invalidState("Omp Turn is not accepting native input") };
    }
    let accepted: Promise<void> | undefined;
    try {
      accepted = transport.steer(text).then(() => {
        active.acceptedSteerCount += 1;
      });
      active.pendingSteers.add(accepted);
      await accepted;
      return { ok: true, value: { accepted: true } };
    } catch (error) {
      if (error instanceof OmpRpcSteerRejectedError) {
        return { ok: false, error: invalidState(error.message) };
      }
      if (error instanceof OmpRpcSteerTargetEndedError) active.steerFailure = error;
      // A missing acknowledgement may follow native acceptance; never invite stop-and-resend.
      throw error;
    } finally {
      if (accepted) active.pendingSteers.delete(accepted);
    }
  }

  async #cancel(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>> {
    const active = this.#active;
    if (!active || active.command.turnId !== command.turnId) {
      return {
        ok: false,
        error: invalidState("Omp Turn Cancel must reference the active Turn"),
      };
    }
    if (active.cancellationRequested) {
      return { ok: true, value: { cancellationRequested: true } };
    }
    const transport = this.#transport;
    if (!transport) return { ok: false, error: invalidState("Omp transport is unavailable") };
    active.cancellationRequested = true;
    try {
      await transport.abort();
      return { ok: true, value: { cancellationRequested: true } };
    } catch (error) {
      const normalized = normalizedError(error, "nativeFailure");
      if (this.#active === active) {
        this.#fault(new OmpAdapterFaultError(normalized));
        void transport.close().catch(() => undefined);
      }
      return { ok: false, error: normalized };
    }
  }

  /**
   * Built-ins plus the skills and extension commands of the running process.
   * Never starts the process just to list commands.
   */
  #liveCommandCatalog(): HarnessCommandCatalog {
    const native = this.#transport?.availableCommands ?? null;
    return mergeLiveHarnessCommands(
      ompCommandCatalog,
      OMP_LIVE_COMMAND_ID_PREFIX,
      native ? ompLiveCommands(native) : null,
    );
  }

  async #executeHarnessCommand(
    command: HarnessCommandInvocation,
  ): Promise<HarnessResult<HarnessCommandAccepted>> {
    const livePrompt = liveHarnessCommandPrompt(
      this.#liveCommandCatalog(),
      OMP_LIVE_COMMAND_ID_PREFIX,
      command.commandId,
      command.arguments?.text,
    );
    if (livePrompt !== null) {
      // OMP expands skill and extension commands from prompt text.
      const started = await this.execute({
        type: "turn.start",
        turnId: command.turnId,
        input: [{ type: "text", text: livePrompt }],
      });
      return started.ok ? { ok: true, value: { turnId: command.turnId } } : started;
    }
    if (command.commandId !== "omp.compact") {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: `Omp does not expose Harness command '${command.commandId}'`,
          retryable: false,
        },
      };
    }
    if (this.#acceptingTurn || this.#active || this.#configuring) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Omp Session already has an active operation",
          retryable: true,
        },
      };
    }
    const arguments_ = command.arguments;
    const customInstructions = arguments_?.text;
    if (customInstructions !== undefined && typeof customInstructions !== "string") {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Omp compact command argument 'text' must be a string",
          retryable: false,
        },
      };
    }
    if (arguments_ && Object.keys(arguments_).some((key) => key !== "text")) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Omp compact command has an unknown argument",
          retryable: false,
        },
      };
    }

    this.#acceptingTurn = true;
    try {
      let transport: OmpTurnTransport;
      try {
        transport = await this.#ensureTransport();
      } catch (error) {
        return { ok: false, error: normalizedError(error, "unavailable") };
      }
      const turnCommand: TurnStartCommand = {
        type: "turn.start",
        turnId: command.turnId,
        input: [],
      };
      let resolveCompletion = (): void => undefined;
      const completion = new Promise<void>((resolve) => {
        resolveCompletion = resolve;
      });
      const active: ActiveTurn = {
        command: turnCommand,
        agentItem: null,
        agentMessageId: null,
        compactionItem: null,
        sawAssistantMessage: false,
        acceptedSteerCount: 0,
        acceptingSteers: false,
        pendingSteers: new Set(),
        reasoningItem: null,
        tools: new Map(),
        interactions: new Map(),
        interactionByNativeId: new Map(),
        subagents: new OmpSubagentLifecycle({
          newItemId: () => this.#newItemId(),
          emit: (event) => this.#event(event),
        }),
        cancellationRequested: false,
        beforeNativeTurnKeys: new Set(),
        completion,
        resolveCompletion,
      };
      this.#active = active;
      this.#event({ type: "turn.started", turnId: command.turnId });
      void transport
        .compact(customInstructions, (event) => this.#handleTurnEvent(active, event))
        .then((result) => {
          if (result.outcome === "succeeded") {
            this.#completeTurn(active, { status: "succeeded" });
          } else if (result.outcome === "cancelled") {
            this.#completeTurn(active, {
              status: "cancelled",
              reason: "Context compaction was cancelled",
            });
          } else {
            this.#completeTurn(active, {
              status: "failed",
              error: {
                code: "nativeFailure",
                message: result.errorMessage ?? "Omp context compaction failed",
                retryable: true,
              },
            });
          }
        })
        .catch((error: unknown) => {
          this.#completeTurn(active, {
            status: "failed",
            error: normalizedError(error, "nativeFailure"),
          });
        });
      return { ok: true, value: { turnId: command.turnId } };
    } finally {
      this.#acceptingTurn = false;
    }
  }

  async #ensureTransport(
    requestedModel = this.#requestedModel,
    configure = false,
  ): Promise<OmpTurnTransport> {
    if (this.#transport) return this.#transport;
    if (this.#starting) return this.#starting;
    const transport = this.#createTransport({
      cwd: this.#cwd,
      onFault: (error) => this.handleTransportFault(error, transport),
      onSubagentEvent: (event) => this.handleTransportEvent(event),
      onAssistantStart: (message) => this.handleAssistantStart(message),
      onAssistantSummary: (messages) => this.handleAssistantSummary(messages),
      onUsage: (observation) => this.handleTransportUsage(observation),
      permissionMode: this.#permissionMode,
    });
    const starting = transport
      .start()
      .then(async () => {
        if (this.#phase !== "open") throw new Error("Omp Session closed during startup");
        const models = await transport.getAvailableModels();
        this.#modelIndex = createOmpModelIndex(models);
        let requested: OmpNativeModelRef | undefined;
        if (requestedModel) {
          try {
            requested = resolveOmpModelRef(requestedModel, this.#modelIndex);
          } catch (error) {
            throw new OmpAdapterFaultError(normalizedError(error, "invalidRequest"));
          }
        }
        const finishStartup = async (selection: string | null) => {
          let state = transport.state;
          let thinkingLevels = await transport.getAvailableThinkingLevels();
          const requestedThinking = this.#requestedThinkingOptionId;
          const changedDraftModel = configure && requestedModel?.id !== this.#requestedModel?.id;
          if (
            requestedThinking &&
            (!changedDraftModel || thinkingLevels?.includes(requestedThinking))
          ) {
            if (thinkingLevels) {
              state = await transport.selectThinkingOption(requestedThinking);
              thinkingLevels = await transport.getAvailableThinkingLevels();
            } else {
              const current = nativeModelFromState(state);
              const thinkingAlreadyOff =
                requestedThinking === "off" &&
                (state.thinkingLevel === "off" ||
                  (current !== null &&
                    models.some(
                      (model) => sameOmpModel(model, current) && model.reasoning === false,
                    )));
              if (!thinkingAlreadyOff) {
                throw new OmpAdapterFaultError({
                  code: "unsupported",
                  message: "Installed Omp does not support Thinking selection",
                  retryable: false,
                });
              }
            }
          }
          const reconciled = await reconcileThinkingLevel(transport, state, thinkingLevels);
          const projected = this.#projectState(reconciled.state, reconciled.thinkingLevels);
          if (requestedModel) this.#confirmModel(requestedModel, projected);
          if (this.#phase !== "open") throw new Error("Omp Session closed during configuration");
          this.#fastModelId = selection;
          if (configure) this.#requestedThinkingOptionId = projected.effectiveThinkingOptionId;
          this.#transport = transport;
          this.#publishState(projected);
        };
        if (requested) await applyOmpModel(transport, requested, null, finishStartup);
        else await finishStartup(null);
        return transport;
      })
      .catch(async (error: unknown) => {
        await transport.close().catch(() => undefined);
        if (this.#phase === "open" && !configure) this.#fault(error);
        throw error;
      })
      .finally(() => {
        if (this.#starting === starting) this.#starting = null;
      });
    this.#starting = starting;
    return starting;
  }

  async #restoreAfterRestart(transport: OmpTurnTransport): Promise<void> {
    if (!this.#fastModelId) return;
    this.#fastModelId = await restoreOmpSpeed(transport, this.#fastModelId);
    if (!this.#fastModelId) {
      await writeOmpSpeedSelection(transport.state, this.#speedScope, null).catch(() => undefined);
    }
  }

  #observeTurnState(
    transport: OmpTurnTransport,
    journal: "unconfirmed" | "admitted" | "persisted",
  ): Promise<void> {
    return this.#withModelState(() => this.#synchronizeTurnState(transport, journal));
  }

  async #synchronizeTurnState(
    transport: OmpTurnTransport,
    journal: "unconfirmed" | "admitted" | "persisted",
  ): Promise<void> {
    const state = transport.state;
    const publishIdentity = journal !== "unconfirmed" && !this.#hasNativeRef;
    const selection = this.#fastModelId;
    const relinquish =
      selection !== null &&
      (state.provider !== "openai-codex" ||
        state.modelId !== selection ||
        state.serviceTier !== "priority");
    if ((publishIdentity && selection && !relinquish) || (this.#hasNativeRef && relinquish)) {
      await writeOmpSpeedSelection(state, this.#speedScope, relinquish ? null : selection).catch(
        () => undefined,
      );
    }
    if (relinquish) {
      this.#fastModelId = null;
      this.#requestedModel = undefined;
    }
    if (journal === "admitted" && this.#phase !== "open") return;
    if (publishIdentity) this.#hasNativeRef = true;
    if (journal === "admitted") {
      const { nativeRef } = this.#projectState(state, null);
      if (nativeRef) this.#publishState({ ...this.#state, nativeRef });
      return;
    }
    const model = nativeModelFromState(state);
    if (
      publishIdentity ||
      !sameHarnessModelRef(
        this.#state.effectiveModel,
        model ? this.#modelIndex.ref(model) : undefined,
      ) ||
      this.#state.effectiveThinkingOptionId !== (state.thinkingLevel ?? undefined)
    ) {
      try {
        const actual = await reconcileThinkingLevel(
          transport,
          state,
          state.availableThinkingLevels,
        );
        this.#publishTransportState(actual.state, actual.thinkingLevels);
      } catch (error) {
        this.#fault(error);
        void transport.close().catch(() => undefined);
      }
    }
  }

  #projectState(
    state: OmpSessionState,
    levels: readonly HarnessThinkingOptionId[] | null,
  ): HarnessSessionState {
    return harnessStateFromOmp(
      state,
      levels,
      this.#modelIndex,
      this.#permissionModeId,
      this.#hasNativeRef ? this.#speedScope : null,
    );
  }

  #publishState(state: HarnessSessionState): void {
    this.#state = state;
    this.#event({ type: "session.state.changed", state });
  }

  #publishTransportState(
    state: OmpSessionState,
    thinkingLevels: readonly HarnessThinkingOptionId[] | null,
  ): void {
    this.#publishState(this.#projectState(state, thinkingLevels));
  }

  #invalidateUsage(): void {
    this.#usageGeneration += 1;
    if (this.#usage === null) return;
    this.#usage = null;
    this.#event({ type: "session.usage.changed", usage: null });
  }

  async #refreshUsage(observedForTurnId?: HostTurnId): Promise<void> {
    const transport = this.#transport;
    if (!transport || this.#phase !== "open") return;
    const generation = this.#usageGeneration;
    const refreshSequence = ++this.#usageRefreshSequence;
    const sessionId = transport.state.sessionId;
    const model = `${transport.state.provider ?? ""}\u0000${transport.state.modelId ?? ""}`;
    let usage: HostUsage | null;
    try {
      usage = await transport.getSessionUsage();
    } catch {
      return;
    }
    if (
      usage === null ||
      this.#phase !== "open" ||
      this.#transport !== transport ||
      this.#usageGeneration !== generation ||
      this.#usageRefreshSequence !== refreshSequence ||
      transport.state.sessionId !== sessionId ||
      `${transport.state.provider ?? ""}\u0000${transport.state.modelId ?? ""}` !== model
    ) {
      return;
    }
    if (JSON.stringify(usage) === JSON.stringify(this.#usage)) return;
    this.#usage = usage;
    this.#event({
      type: "session.usage.changed",
      usage,
      ...(observedForTurnId ? { observedForTurnId } : {}),
    });
  }

  #handleTurnEvent(active: ActiveTurn, event: OmpTurnEvent): void {
    if (this.#active !== active || this.#phase === "closed" || this.#phase === "faulted") return;
    switch (event.type) {
      case "agent.started":
        this.#mayHaveTurns = true;
        if (!this.#hasNativeRef && !active.admission && this.#transport?.state.sessionFile) {
          active.admission = this.#observeTurnState(this.#transport, "admitted").catch(
            (error: unknown) => this.#fault(error),
          );
        }
        return;
      case "text.delta":
        this.#activateAgentMessage(active, event.messageId);
        this.#appendText(active, event.delta);
        return;
      case "reasoning.delta":
        this.#activateAgentMessage(active, event.messageId);
        this.#appendReasoning(active, event.delta);
        return;
      case "reasoning.completed":
        this.#completeReasoning(active, { status: "succeeded" });
        return;
      case "message.completed":
        void this.#refreshUsage(active.command.turnId);
        return;
      case "compaction.started":
        this.#startCompaction(active);
        return;
      case "compaction.completed":
        this.#completeCompaction(active, event);
        return;
      case "interaction.requested":
        this.#startInteraction(active, event.request);
        return;
      case "interaction.closed":
        this.#closeInteraction(active, event.requestId, event.reason);
        return;
      case "tool.started":
        this.#completeReasoning(active, { status: "succeeded" });
        this.#completeAgentItem(active, { status: "succeeded" }, false);
        this.#startTool(active, event);
        return;
      case "tool.updated":
        this.#updateTool(active, event);
        return;
      case "tool.completed":
        this.#completeTool(active, event);
        return;
      case "subagent.started":
        {
          const subagent = active.subagents.start(active.command.turnId, event);
          this.#event({
            type: "subagent.state.changed",
            nativeSubagentId: subagent.nativeSubagentId ?? subagent.subagentId,
            status: subagent.status,
          });
        }
        return;
      case "subagent.updated":
        {
          const subagent = active.subagents.update(active.command.turnId, event);
          if (subagent) {
            this.#event({
              type: "subagent.state.changed",
              nativeSubagentId: subagent.nativeSubagentId ?? subagent.subagentId,
              status: subagent.status,
              ...(subagent.resultSummary ? { resultSummary: subagent.resultSummary } : {}),
            });
          }
        }
        return;
      case "subagent.completed":
        {
          const subagent = active.subagents.complete(
            active.command.turnId,
            event,
            active.cancellationRequested,
          );
          this.#event({
            type: "subagent.state.changed",
            nativeSubagentId: subagent.nativeSubagentId ?? subagent.subagentId,
            status: subagent.status,
            ...(subagent.resultSummary ? { resultSummary: subagent.resultSummary } : {}),
          });
        }
        return;
      case "subagent.transcript.changed":
        this.#event({
          type: "subagent.transcript.changed",
          nativeSubagentId: event.nativeSubagentId,
        });
    }
  }

  #startInteraction(active: ActiveTurn, request: OmpInteractionRequest): void {
    if (active.interactionByNativeId.has(request.requestId)) {
      throw new Error("Omp Interaction started more than once");
    }
    const interactionId = hostInteractionIdSchema.parse(randomUUID());
    const base = {
      interactionId,
      turnId: active.command.turnId,
      ...(request.timeoutMs !== undefined
        ? { expiresAt: new Date(Date.now() + request.timeoutMs).toISOString() }
        : {}),
    };
    const actions = request.method === "select" ? approvalActions(request) : undefined;
    let interaction: HostApprovalInteraction | HostQuestionInteraction;
    if (request.method === "select" && actions) {
      interaction = {
        ...base,
        type: "approval",
        title: request.title,
        subject: { type: "nativeAction" },
        actions,
      };
    } else {
      const associatedTool = active.tools.size === 1 ? [...active.tools.values()][0] : undefined;
      interaction = {
        ...base,
        type: "question",
        ...(associatedTool ? { itemId: associatedTool.item.itemId } : {}),
        title: "OMP",
        questions: ompQuestions(request),
      };
    }
    active.interactions.set(interactionId, { interaction, nativeRequest: request });
    active.interactionByNativeId.set(request.requestId, interactionId);
    this.#channel.emit({ kind: "interaction", interaction });
  }

  #closeInteraction(
    active: ActiveTurn,
    nativeRequestId: string,
    reason: "responded" | "cancelled" | "expired" | "superseded",
  ): void {
    const interactionId = active.interactionByNativeId.get(nativeRequestId);
    if (!interactionId) throw new Error("Omp Interaction close references an unknown request");
    active.interactionByNativeId.delete(nativeRequestId);
    active.interactions.delete(interactionId);
    this.#event({
      type: "interaction.closed",
      interactionId,
      turnId: active.command.turnId,
      reason,
    });
  }

  #startCompaction(active: ActiveTurn): void {
    if (active.compactionItem) throw new Error("Omp Compaction started more than once");
    const item: HostContextCompactionItem = {
      type: "contextCompaction",
      itemId: this.#newItemId(),
    };
    active.compactionItem = item;
    this.#event({ type: "item.started", turnId: active.command.turnId, item });
  }

  #completeCompaction(
    active: ActiveTurn,
    event: Extract<OmpTurnEvent, { type: "compaction.completed" }>,
  ): void {
    const item = active.compactionItem;
    if (!item) throw new Error("Omp Compaction completed without starting");
    active.compactionItem = null;
    const outcome: HostItemOutcome =
      event.outcome === "succeeded"
        ? { status: "succeeded" }
        : event.outcome === "cancelled"
          ? { status: "cancelled", reason: "Context compaction was cancelled" }
          : {
              status: "failed",
              error: {
                code: "nativeFailure",
                message: event.errorMessage ?? "Omp context compaction failed",
                retryable: true,
              },
            };
    this.#completeItem(active, item, outcome);
    if (event.outcome === "succeeded") void this.#refreshUsage(active.command.turnId);
  }

  #activateAgentMessage(active: ActiveTurn, messageId: string): void {
    if (active.agentMessageId === messageId) return;
    if (active.agentMessageId !== null) {
      this.#completeReasoning(active, { status: "succeeded" });
      this.#completeAgentItem(active, { status: "succeeded" }, false);
    }
    if (!active.agentItem) {
      active.agentItem = {
        type: "agentMessage",
        itemId: this.#newItemId(),
        text: "",
      };
      this.#event({
        type: "item.started",
        turnId: active.command.turnId,
        item: active.agentItem,
      });
    }
    active.agentMessageId = messageId;
    active.sawAssistantMessage = true;
  }

  #appendText(active: ActiveTurn, text: string): void {
    if (active.agentMessageId === null || !active.agentItem) {
      throw new Error("Omp Assistant text arrived outside an active message");
    }
    active.agentItem = { ...active.agentItem, text: active.agentItem.text + text };
    this.#event({
      type: "item.updated",
      turnId: active.command.turnId,
      itemId: active.agentItem.itemId,
      update: { type: "text.append", text },
    });
  }

  #completeAgentItem(active: ActiveTurn, outcome: HostItemOutcome, completeEmpty: boolean): void {
    active.agentMessageId = null;
    const item = active.agentItem;
    if (!item || (!completeEmpty && item.text.length === 0)) return;
    active.agentItem = null;
    this.#completeItem(active, item, outcome);
  }

  #appendReasoning(active: ActiveTurn, text: string): void {
    if (text.length === 0) return;
    if (!active.reasoningItem) {
      active.reasoningItem = {
        type: "reasoning",
        itemId: this.#newItemId(),
        text: "",
      };
      this.#event({
        type: "item.started",
        turnId: active.command.turnId,
        item: active.reasoningItem,
      });
    }
    active.reasoningItem = {
      ...active.reasoningItem,
      text: active.reasoningItem.text + text,
    };
    this.#event({
      type: "item.updated",
      turnId: active.command.turnId,
      itemId: active.reasoningItem.itemId,
      update: { type: "text.append", text },
    });
  }

  #completeReasoning(active: ActiveTurn, outcome: HostItemOutcome): void {
    const item = active.reasoningItem;
    if (!item) return;
    active.reasoningItem = null;
    this.#completeItem(active, item, outcome);
  }

  #startTool(active: ActiveTurn, event: Extract<OmpTurnEvent, { type: "tool.started" }>): void {
    if (active.tools.has(event.callId)) throw new Error("Omp Tool started more than once");
    const item = projectOmpToolItem({
      itemId: this.#newItemId(),
      toolName: event.toolName,
      arguments: event.arguments,
      cwd: stringField(event.arguments, "cwd") ?? this.#cwd,
    });
    active.tools.set(event.callId, {
      item,
      nativeName: event.toolName,
      arguments: event.arguments,
      startedAtMs: Date.now(),
    });
    this.#event({ type: "item.started", turnId: active.command.turnId, item });
  }

  #updateTool(active: ActiveTurn, event: Extract<OmpTurnEvent, { type: "tool.updated" }>): void {
    const tool = active.tools.get(event.callId);
    if (!tool) throw new Error("Omp Tool update references an unknown Tool Call");
    const output = boundedOutput(event.output, this.#toolOutputLimit);
    if (!output) return;
    const previous = tool.item.output ?? "";
    const next = outputText(output);
    tool.item = {
      ...tool.item,
      output: next,
      outputTruncated: output.truncated === true,
    };
    if (next.startsWith(previous)) {
      const delta = next.slice(previous.length);
      if (delta.length > 0) {
        this.#event({
          type: "item.updated",
          turnId: active.command.turnId,
          itemId: tool.item.itemId,
          update: { type: "output.append", text: delta },
        });
      }
    }
  }

  #completeTool(
    active: ActiveTurn,
    event: Extract<OmpTurnEvent, { type: "tool.completed" }>,
  ): void {
    const tool = active.tools.get(event.callId);
    if (!tool || tool.nativeName !== event.toolName) {
      throw new Error("Omp Tool completion references an unknown Tool Call");
    }
    active.tools.delete(event.callId);
    const durationMs = Math.max(0, Date.now() - tool.startedAtMs);
    const output = boundedOutput(event.result, this.#toolOutputLimit);
    const exitCode = numberField(event.result, "exitCode");
    tool.item = {
      ...tool.item,
      ...(output
        ? {
            output: outputText(output),
            outputTruncated: output.truncated === true,
          }
        : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      durationMs,
    };
    const outcome: HostItemOutcome = active.cancellationRequested
      ? { status: "cancelled", reason: "Cancelled by user" }
      : event.isError
        ? { status: "failed", error: toolFailure(event.toolName) }
        : { status: "succeeded" };
    this.#completeItem(active, tool.item, outcome);

    if (!event.isError) {
      try {
        const kind = fileMutatingKind(event.toolName);
        const args = tool.arguments;
        if (kind && !patchFromResult(event.result) && synthesizeFileChange(kind, args, this.#cwd)) {
          return;
        }
        const changes = reliableFileChange(event.toolName, args, event.result, this.#cwd);
        if (changes) {
          const fileItem: HostItem = {
            type: "fileChange",
            itemId: this.#newItemId(),
            sourceItemIds: [tool.item.itemId],
            changes,
          };
          this.#event({ type: "item.started", turnId: active.command.turnId, item: fileItem });
          this.#completeItem(active, fileItem, { status: "succeeded" });
        }
      } catch {
        // Native Edit/Write results are often numbered snippets, not unified diffs.
        // Never let file-change projection fault the live Session.
      }
    }
  }

  #completeItem(active: ActiveTurn, item: HostItem, outcome: HostItemOutcome): void {
    this.#event({
      type: "item.completed",
      turnId: active.command.turnId,
      snapshot: { item, outcome },
    });
  }

  async #completedTurnIdentity(
    active: ActiveTurn,
    transport: OmpTurnTransport,
  ): Promise<{ nativeTurnRef: NativeTurnRef; checkpoint: NativeCheckpointRef }> {
    active.acceptingSteers = false;
    await Promise.allSettled([...active.pendingSteers]);
    const history = active.steerFailure?.history ?? (await transport.getEntries());
    const snapshot = mapOmpSnapshot(history, {
      sessionId: transport.state.sessionId,
      model: nativeModelForHistory(transport.state),
    });
    const created = snapshot.turns.filter(
      (turn) => !active.beforeNativeTurnKeys.has(turn.nativeTurnRef.nativeTurnKey),
    );
    const expected = 1 + active.acceptedSteerCount;
    if (created.length !== expected) {
      const countText = expected === 1 ? "one" : `${expected}`;
      throw new Error(
        `Omp Turn persisted ${created.length} new User Entries; exactly ${countText} is required`,
      );
    }
    const turn = created[0];
    if (!turn?.checkpoint) throw new Error("Omp Turn has no terminal Checkpoint identity");
    return { nativeTurnRef: turn.nativeTurnRef, checkpoint: turn.checkpoint };
  }

  #completeTurn(
    active: ActiveTurn,
    outcome: TurnOutcome,
    finalText?: string,
    nativeTurnRef?: NativeTurnRef,
    ephemeral?: true,
  ): void {
    if (this.#active !== active) return;
    this.#active = null;
    this.#finishAccountAttempt(undefined);
    const itemOutcome: HostItemOutcome =
      outcome.status === "failed"
        ? { status: "failed", error: outcome.error }
        : outcome.status === "cancelled"
          ? { status: "cancelled", ...(outcome.reason ? { reason: outcome.reason } : {}) }
          : { status: "succeeded" };
    this.#completeReasoning(active, itemOutcome);
    if (active.compactionItem) {
      this.#completeItem(active, active.compactionItem, itemOutcome);
      active.compactionItem = null;
    }
    for (const interactionId of active.interactions.keys()) {
      this.#event({
        type: "interaction.closed",
        interactionId,
        turnId: active.command.turnId,
        reason: outcome.status === "cancelled" ? "cancelled" : "superseded",
      });
    }
    active.interactions.clear();
    active.interactionByNativeId.clear();
    for (const tool of active.tools.values()) this.#completeItem(active, tool.item, itemOutcome);
    active.tools.clear();
    active.subagents.finalize(active.command.turnId, itemOutcome);
    if (!active.sawAssistantMessage && finalText !== undefined && active.agentItem) {
      active.agentItem = { ...active.agentItem, text: finalText };
    }
    this.#completeAgentItem(active, itemOutcome, true);
    this.#event({
      type: "turn.completed",
      turnId: active.command.turnId,
      outcome,
      ...(nativeTurnRef ? { nativeTurnRef } : {}),
      ...(ephemeral ? { ephemeral } : {}),
    });
    active.resolveCompletion();
    if (active.steerFailure) {
      // Fault only after publishing the Turn's outcome, so the Host can resume safely.
      this.#fault(active.steerFailure);
      return;
    }
    queueMicrotask(() => {
      if (this.#phase === "open") void this.#refreshUsage(active.command.turnId);
    });
  }

  #fault(error: unknown): void {
    if (this.#phase === "closed" || this.#phase === "faulted") return;
    const normalized = normalizedError(error, "internalError");
    if (this.#active) {
      this.#completeTurn(this.#active, { status: "failed", error: normalized });
    }
    this.#phase = "faulted";
    this.#event({ type: "session.faulted", error: normalized });
    this.#channel.end();
  }

  async #close(): Promise<void> {
    if (this.#phase === "closed") return;
    const wasFaulted = this.#phase === "faulted";
    if (!wasFaulted) this.#phase = "closing";
    if (this.#restarting) {
      try {
        await this.#restarting;
      } catch (error) {
        this.#fault(error);
        throw error;
      }
    }
    const transport =
      this.#transport ?? (this.#starting ? await this.#starting.catch(() => null) : null);
    const active = this.#active;
    if (transport && active) {
      active.cancellationRequested = true;
      await transport.abort().catch(() => undefined);
      await Promise.race([active.completion, delay(this.#closeTimeoutMs)]);
    }
    try {
      if (transport) await transport.close();
    } catch (error) {
      this.#fault(error);
      throw error;
    }
    if (this.#active) {
      const error = invalidState("Omp Session closed before active Turn cancellation settled");
      this.#completeTurn(this.#active, { status: "failed", error });
    }
    if (!wasFaulted) {
      this.#phase = "closed";
      this.#channel.end();
    }
  }

  #event(event: HostEvent): void {
    event = configureSubagentEvent(event, this.#subagentConfiguration());
    this.#channel.emit({ kind: "event", event });
  }

  #newItemId(): HostItemId {
    return hostItemIdSchema.parse(randomUUID());
  }
}

export class OmpAdapter implements HarnessAdapter {
  readonly normalizeStoredModelRef = normalizeStoredOmpModelRef;
  readonly commandCatalog = ompCommandCatalog;
  readonly liveCommandCatalog = true;
  readonly harnessId: HarnessId = ompHarnessId;
  readonly sessionImport: OmpSessionImport;
  readonly usageStatistics: ReturnType<typeof createOmpUsageStatistics>;
  async readSnapshot(input: ReadThreadSnapshotInput): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#closePromise) {
      return { ok: false, error: invalidState("Omp Adapter is closed") };
    }
    const parsedRef = nativeSessionRefSchema.safeParse(input.nativeRef);
    if (!parsedRef.success || parsedRef.data.harnessId !== this.harnessId) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Omp Native Session reference is invalid",
          retryable: false,
        },
      };
    }
    const sourceRef = parsedRef.data as NativeSessionRef;
    if (
      !isRecord(sourceRef.locator) ||
      typeof sourceRef.locator.sessionFile !== "string" ||
      sourceRef.locator.sessionFile.length === 0
    ) {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: "Omp Native Session Ref has no resumable Session file",
          retryable: false,
        },
      };
    }
    try {
      const sessionFile = sourceRef.locator.sessionFile;
      const header = await readOmpSessionHeader(sessionFile);
      if (header.id !== sourceRef.nativeSessionId) {
        throw new OmpAdapterFaultError({
          code: "sessionNotFound",
          message: "Omp Session header identity does not match the persisted Native Session Ref",
          retryable: false,
        });
      }
      const history = await readOmpSessionHistory(sessionFile);
      return {
        ok: true,
        value: mapOmpSnapshot(history, {
          sessionId: sourceRef.nativeSessionId,
          model: null,
        }),
      };
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") {
        return {
          ok: false,
          error: {
            code: "sessionNotFound",
            message: "Omp Native Session is unavailable",
            retryable: false,
          },
        };
      }
      return { ok: false, error: normalizedError(error, "nativeFailure") };
    }
  }

  readonly subagents: HarnessSubagentCapability = {
    supportsAvailableOnly: true,
    readSnapshot: async (input) => {
      if (
        input.parent.harnessId !== this.harnessId ||
        input.nativeSubagentId.trim().length === 0 ||
        input.cwd.length === 0
      ) {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Omp Subagent reference is invalid",
            retryable: false,
          },
        };
      }
      let transport: OmpTurnTransport | undefined;
      try {
        // OMP's RPC subagent registry is in-memory and only populated by live
        // task events, so a resumed cold process cannot resolve completed
        // children by ID. Read the on-disk transcript next to the parent
        // Session file first; fall back to the RPC path for layouts without
        // a readable transcript file.
        const transcriptFile = await readSubagentTranscriptFile(
          sessionFileFromRef(input.parent),
          input.nativeSubagentId,
        );
        if (transcriptFile.status === "read") {
          const snapshot = mapOmpSnapshot(transcriptFile.history, {
            sessionId: input.parent.nativeSessionId,
            model: null,
          });
          return { ok: true, value: snapshot };
        }
        if (input.availableOnly)
          return {
            ok: false,
            error: {
              code: "unsupported",
              message: "Omp Subagent transcript is not available on disk",
              retryable: false,
            },
          };
        transport = this.#createTransport({
          cwd: input.cwd,
          sessionFile: sessionFileFromRef(input.parent),
          subscribeSubagentEvents: false,
          onFault: () => undefined,
        });
        await transport.start();
        const transcript = await transport.getSubagentMessages({
          subagentId: input.nativeSubagentId,
        });
        const entries = transcript.entries;
        const leafId = entries.at(-1)?.id;
        const snapshot = mapOmpSnapshot(
          { entries, leafId: typeof leafId === "string" ? leafId : null },
          {
            sessionId: input.parent.nativeSessionId,
            model: nativeModelForHistory(transport.state),
          },
        );
        return { ok: true, value: snapshot };
      } catch (error) {
        return { ok: false, error: normalizedError(error, "protocolError") };
      } finally {
        await transport?.close().catch(() => undefined);
      }
    },
  };
  readonly #closeTimeoutMs: number;
  readonly auth: OmpAuthController;
  readonly #accountCredits: OmpAccountCredits;
  readonly #accountCommand: string | undefined;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #sessionQuota = new Map<string, { credits: OmpAccountCredits; sessions: number }>();
  readonly #createTransport: OmpAdapterDependencies["createTransport"];
  readonly #inspectionCache = new Map<string, Extract<HarnessInspection, { status: "ready" }>>();
  readonly #inspectionInFlight = new Map<string, Promise<HarnessInspection>>();
  readonly #inspections = new Set<OmpTurnTransport>();
  readonly #availabilityInFlight = new Map<string, Promise<HarnessInspection | null>>();
  readonly #availabilityListings = new Set<AbortController>();
  readonly #listModels: (input: {
    cwd: string;
    signal: AbortSignal;
  }) => Promise<OmpModelListResult>;
  readonly #sessions = new Set<OmpHarnessSession>();
  readonly #toolOutputLimit: number;
  #closePromise: Promise<void> | null = null;
  #thinkingSelectionSupported: boolean | null = null;

  constructor(
    options: OmpAdapterOptions = {},
    dependencies: OmpAdapterDependencies = {
      createTransport: (sessionOptions) => new OmpRpcSession({ ...options, ...sessionOptions }),
    },
  ) {
    this.#createTransport = dependencies.createTransport;
    this.#accountCommand = options.command;
    this.#environment = { ...process.env, ...options.environment };
    this.#accountCredits = createOmpAccountCredits(options.command, this.#environment);
    const listModels = dependencies.listModels ?? listOmpModels;
    this.#listModels = ({ cwd, signal }) =>
      listModels({
        cwd,
        signal,
        ...(options.command ? { command: options.command } : {}),
        ...(options.environment ? { environment: options.environment } : {}),
      });
    this.sessionImport = new OmpSessionImport({ ...process.env, ...options.environment });
    this.usageStatistics = createOmpUsageStatistics({ ...process.env, ...options.environment });
    this.auth = new OmpAuthController({
      command: options.command,
      environment: this.#environment,
      dependencies: options.authDependencies,
      onAuthChanged: () => {
        this.#inspectionCache.clear();
        this.#inspectionInFlight.clear();
        this.#availabilityInFlight.clear();
      },
    });
    this.#closeTimeoutMs = options.closeTimeoutMs ?? 2_000;
    this.#toolOutputLimit = options.toolOutputLimit ?? DEFAULT_TOOL_OUTPUT_LIMIT;
  }

  async inspectAccounts(): Promise<HarnessAccountSnapshot[]> {
    return this.#closePromise ? [] : this.#accountCredits.inspectAccounts();
  }

  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    if (this.#closePromise) return closedInspection();
    const cwd = input.cwd ?? process.cwd();
    if (input.refresh) {
      const catalog =
        input.purpose === "availability" ? undefined : this.#inspectionInFlight.get(cwd);
      const availability =
        input.purpose === "availability" ? this.#availabilityInFlight.get(cwd) : undefined;
      this.#inspectionCache.clear();
      this.#inspectionInFlight.clear();
      this.#availabilityInFlight.clear();
      if (catalog) this.#inspectionInFlight.set(cwd, catalog);
      if (availability) this.#availabilityInFlight.set(cwd, availability);
    }
    const inFlight = this.#inspectionInFlight.get(cwd);
    if (inFlight) return inFlight;
    const cached = this.#inspectionCache.get(cwd);
    if (cached) return cached;
    if (input.purpose === "availability") return this.#inspectAvailability(cwd);
    return this.#startFullInspection(cwd);
  }

  /**
   * Availability without a Session: a Session startup runs OMP's own startup work, including
   * Provider connection prewarm, for a Harness the user may never select. The listed result
   * carries no native default Model or Thinking option, so it is neither cached nor used to
   * update `#thinkingSelectionSupported`. When the list cannot answer, a full inspection answers
   * instead, reusing one that is in flight or finished meanwhile.
   */
  async #inspectAvailability(cwd: string): Promise<HarnessInspection> {
    let pending = this.#availabilityInFlight.get(cwd);
    if (!pending) {
      const listing = this.#listAvailability(cwd);
      pending = listing.finally(() => {
        if (this.#availabilityInFlight.get(cwd) === pending) this.#availabilityInFlight.delete(cwd);
      });
      this.#availabilityInFlight.set(cwd, pending);
    }
    const listed = await pending;
    if (listed) return listed;
    if (this.#closePromise) return closedInspection();
    // A full inspection may have started or finished while the list ran; it is newer than this check.
    return (
      this.#inspectionInFlight.get(cwd) ??
      this.#inspectionCache.get(cwd) ??
      this.#startFullInspection(cwd)
    );
  }

  #startFullInspection(cwd: string): Promise<HarnessInspection> {
    const inspection = this.#inspectCwd(cwd).then((result) => {
      if (result.status === "ready" && this.#inspectionInFlight.get(cwd) === inspection) {
        this.#inspectionCache.set(cwd, result);
        this.#thinkingSelectionSupported = result.capabilities.configuration.selectThinkingOption;
      }
      return result;
    });
    this.#inspectionInFlight.set(cwd, inspection);
    return inspection.finally(() => {
      if (this.#inspectionInFlight.get(cwd) === inspection) {
        this.#inspectionInFlight.delete(cwd);
      }
    });
  }

  /** Returns null when a Session must answer: this OMP cannot list Models, or lists none. */
  async #listAvailability(cwd: string): Promise<HarnessInspection | null> {
    const startedAt = Date.now();
    const stage = "model-list";
    const controller = new AbortController();
    this.#availabilityListings.add(controller);
    let listed: OmpModelListResult;
    try {
      listed = await this.#listModels({ cwd, signal: controller.signal });
    } finally {
      this.#availabilityListings.delete(controller);
    }
    if (listed.kind === "unanswered") return null;
    if (listed.kind === "notInstalled") {
      return {
        status: "notInstalled",
        error: {
          code: "notInstalled",
          message: listed.message,
          retryable: false,
          stage,
          durationMs: Date.now() - startedAt,
        },
      };
    }
    if (listed.kind === "timedOut") {
      return {
        status: "error",
        error: {
          code: "unavailable",
          message: "Oh My Pi did not list its models in time",
          retryable: true,
          stage,
          durationMs: Date.now() - startedAt,
        },
      };
    }
    // An empty list alone does not prove missing configuration; the Session reports the cause.
    if (listed.models.length === 0) return null;
    let catalog: HarnessModelCatalog;
    try {
      catalog = normalizeOmpModelCatalog(listed.models, null, null, null);
    } catch {
      return null;
    }
    return {
      status: "ready",
      catalog,
      permissionModes: OMP_PERMISSION_MODE_CATALOG,
      capabilities: ompInspectionCapabilities(false),
    };
  }

  async #inspectCwd(cwd: string): Promise<HarnessInspection> {
    const startedAt = Date.now();
    let stage = "spawn";
    const transport = this.#createTransport({
      cwd,
      subscribeSubagentEvents: false,
      onFault: () => undefined,
    });
    this.#inspections.add(transport);
    try {
      stage = "startup";
      await transport.start();
      stage = "model-catalog";
      const models = await transport.getAvailableModels();
      stage = "capabilities";
      const thinkingLevels = await transport.getAvailableThinkingLevels();
      const catalog = normalizeOmpModelCatalog(
        models,
        nativeModelFromState(transport.state),
        thinkingLevels,
        transport.state.thinkingLevel,
        transport.speedAvailable,
      );
      await transport.close();
      return {
        status: "ready",
        catalog,
        permissionModes: OMP_PERMISSION_MODE_CATALOG,
        capabilities: ompInspectionCapabilities(thinkingLevels !== null),
      };
    } catch (error) {
      await transport.close().catch(() => undefined);
      const normalized =
        stage === "startup" &&
        /No (?:models available|default model selected)\.\s*Use \/login(?:,|\s+or)\s+set an API key environment variable/i.test(
          transport.stderrTail ?? "",
        )
          ? ({
              code: "configurationRequired",
              message:
                "No models are configured for use in Oh My Pi. Configure a Provider and its API key or models.yml, then run `omp` and use `/model` to select a model. For Providers that support it, `/login` configures Provider authentication, not an Oh My Pi account.",
              retryable: false,
            } satisfies HarnessError)
          : normalizedError(error, "unavailable");
      return {
        status: normalized.code === "notInstalled" ? "notInstalled" : "error",
        error: {
          ...normalized,
          stage,
          durationMs: Date.now() - startedAt,
          ...(normalized.stderrTail || !transport.stderrTail
            ? {}
            : { stderrTail: transport.stderrTail }),
        },
      };
    } finally {
      this.#inspections.delete(transport);
    }
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closePromise) {
      return { ok: false, error: invalidState("Omp Adapter is closed") };
    }
    if (input.cwd.length === 0) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Omp Adapter requires cwd",
          retryable: false,
        },
      };
    }
    const modelHint = "model" in input ? input.model : undefined;
    if (modelHint && input.kind === "create") {
      try {
        validateOmpModel(modelHint);
      } catch (error) {
        return { ok: false, error: normalizedError(error, "invalidRequest") };
      }
    }
    const environment = input.environment
      ? { ...this.#environment, ...input.environment }
      : this.#environment;
    if (input.kind === "create") {
      let permissionModeId =
        input.permissionModeId ??
        (input.executionPolicy === "unattended-full-access"
          ? encodeOmpPermissionModeId("yolo")
          : OMP_DEFAULT_PERMISSION_MODE_ID);
      let permissionMode: OmpPermissionMode;
      try {
        permissionModeId = harnessPermissionModeIdSchema.parse(permissionModeId);
        permissionMode = decodeOmpPermissionModeId(permissionModeId);
      } catch (error) {
        return { ok: false, error: normalizedError(error, "invalidRequest") };
      }
      const thinkingOptionId = input.thinkingOptionId
        ? harnessThinkingOptionIdSchema.safeParse(input.thinkingOptionId)
        : null;
      if (thinkingOptionId && !thinkingOptionId.success) {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Omp create Thinking option is invalid",
            retryable: false,
          },
        };
      }
      return {
        ok: true,
        value: this.#trackSession(input.cwd, {
          environment,
          ...(input.model ? { model: input.model } : {}),
          ...(thinkingOptionId?.success ? { thinkingOptionId: thinkingOptionId.data } : {}),
          supportsThinkingSelection: this.#thinkingSelectionSupported === true,
          permissionMode,
          permissionModeId,
        }),
      };
    }

    const sourceRef = nativeSessionRefSchema.parse(
      input.kind === "resume" ? input.nativeRef : input.sourceRef,
    ) as NativeSessionRef;
    let session: OmpHarnessSession | undefined;
    let transport: OmpTurnTransport | undefined;
    try {
      if (sourceRef.harnessId !== this.harnessId) {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Omp Adapter cannot open another Harness's Native Session",
            retryable: false,
          },
        };
      }
      const sourceSessionFile = sessionFileFromRef(sourceRef);
      if (input.kind === "fork") {
        const checkpoint = nativeCheckpointRefSchema.parse(input.checkpoint);
        if (
          checkpoint.harnessId !== this.harnessId ||
          checkpoint.nativeSessionId !== sourceRef.nativeSessionId
        ) {
          throw new OmpAdapterFaultError({
            code: "checkpointNotFound",
            message: "Omp Checkpoint does not belong to the source Native Session",
            retryable: false,
          });
        }
      }
      const callbacks = {
        cwd: input.cwd,
        environment,
        onFault: (error: OmpRpcFaultError) => session?.handleTransportFault(error, openedTransport),
        onSubagentEvent: (event: OmpTurnEvent) => session?.handleTransportEvent(event),
        onAssistantStart: (message: unknown) => session?.handleAssistantStart(message),
        onAssistantSummary: (messages: readonly unknown[]) =>
          session?.handleAssistantSummary(messages),
        onUsage: (observation: OmpUsageObservation) => session?.handleTransportUsage(observation),
      };
      const openedTransport = this.#createTransport({
        ...callbacks,
        ...(input.kind === "resume"
          ? { sessionFile: sourceSessionFile }
          : { forkSessionFile: sourceSessionFile }),
      });
      transport = openedTransport;
      await transport.start();

      if (input.kind === "resume") {
        if (transport.state.sessionId !== sourceRef.nativeSessionId) {
          throw new OmpAdapterFaultError({
            code: "sessionNotFound",
            message: "Omp resumed Session identity does not match the persisted Native Session Ref",
            retryable: false,
          });
        }
      } else if (input.kind === "fork") {
        const checkpoint = nativeCheckpointRefSchema.parse(input.checkpoint);
        const startupSessionId = transport.state.sessionId;
        if (startupSessionId === sourceRef.nativeSessionId) {
          throw new Error("Omp Fork startup did not create a distinct Native Session identity");
        }
        const copiedHistory = await transport.getEntries();
        let boundary: ReturnType<typeof resolveOmpForkBoundary>;
        try {
          boundary = resolveOmpForkBoundary(copiedHistory, checkpoint.checkpointId);
        } catch {
          throw new OmpAdapterFaultError({
            code: "checkpointNotFound",
            message: "Omp Checkpoint is not on the source Session's active branch",
            retryable: false,
          });
        }
        const derivedState = boundary.nextUserEntryId
          ? await transport.fork(boundary.nextUserEntryId)
          : transport.state;
        if (
          derivedState.sessionId === sourceRef.nativeSessionId ||
          (boundary.nextUserEntryId && derivedState.sessionId === startupSessionId)
        ) {
          throw new Error("Omp Fork did not create the required Native Session identity");
        }
        const derivedSnapshot = mapOmpSnapshot(await transport.getEntries(), {
          sessionId: derivedState.sessionId,
          model: nativeModelForHistory(derivedState),
        });
        const terminal = derivedSnapshot.turns.at(-1);
        if (
          derivedSnapshot.turns.length !== boundary.targetTurnIndex + 1 ||
          terminal?.nativeTurnRef.nativeTurnKey !== checkpoint.checkpointId
        ) {
          throw new Error("Omp Fork derived history does not match the requested Checkpoint");
        }
        await transport.verifySessionCwd(input.cwd);
      } else {
        const rolledBack = await rollbackOmpLastTurn(
          transport,
          sourceRef.nativeSessionId,
          input.cwd,
        );
        if (!rolledBack.ok) {
          throw new OmpAdapterFaultError({
            code: "invalidState",
            message: "Omp Native Session has no Turn to roll back",
            retryable: false,
          });
        }
      }
      const startedModels = await transport.getAvailableModels();
      const current = nativeModelForHistory(transport.state);
      const locator = sourceRef.locator;
      // Older Host bindings have no scope in their immutable locator.
      let sourceScope: string | undefined;
      if (isRecord(locator) && typeof locator.speedScope === "string")
        sourceScope = locator.speedScope;
      else if (environment.CODEXHOST_THREAD_ID)
        sourceScope = `legacy:${environment.CODEXHOST_DATA_DIR ?? ""}`;
      const speedScope = input.kind === "resume" && sourceScope ? sourceScope : randomUUID();
      let fastModelId: string | null = null;
      const stored = sourceScope
        ? await readOmpSpeedSelection(sourceSessionFile, sourceRef.nativeSessionId, sourceScope)
        : null;
      if (stored) {
        const eligible =
          current?.id === stored &&
          startedModels.some((m) => sameOmpModel(m, current) && supportsOmpChatGptFast(m));
        // A Host model hint alone never authorizes restoring (or changing) a request overlay.
        const consistent =
          !modelHint ||
          (current &&
            createOmpModelIndex(startedModels).ref(current).id === modelHint.id &&
            modelHint.serviceTier === "priority");
        if (eligible && consistent) fastModelId = await restoreOmpSpeed(transport, stored);
        const previous = input.kind === "resume" ? stored : null;
        if (previous !== fastModelId) {
          await writeOmpSpeedSelection(transport.state, speedScope, fastModelId).catch(
            () => undefined,
          );
        }
      }

      let startedThinkingLevels = await transport.getAvailableThinkingLevels();
      const reconciled = await reconcileThinkingLevel(
        transport,
        transport.state,
        startedThinkingLevels,
      );
      startedThinkingLevels = reconciled.thinkingLevels;
      this.#thinkingSelectionSupported = startedThinkingLevels !== null;
      const initialUsage = await transport.getSessionUsage().catch(() => null);
      const history = await transport.getEntries().catch(() => null);
      const usageHistory = history ? ompUsageHistory(history) : { requests: [], complete: false };
      let initialAccountKey: string | null = null;
      try {
        if (history) initialAccountKey = latestOmpAccount(history);
      } catch {
        // Broken branch ancestry must not attribute an account or prevent resume.
      }
      session = this.#trackSession(input.cwd, {
        usageHistory,
        initialAccountKey,
        environment,
        startedTransport: transport,
        startedModels,
        fastModelId,
        speedScope,
        startedThinkingLevels,
        initialUsage,
        supportsThinkingSelection: startedThinkingLevels !== null,
        permissionMode: "yolo",
        permissionModeId: OMP_DEFAULT_PERMISSION_MODE_ID,
      });
      if (input.kind === "resume" && input.permissionModeId) {
        const restored = await session.execute({
          type: "permissionMode.select",
          permissionModeId: input.permissionModeId,
        });
        if (!restored.ok) {
          await session.close();
          return restored;
        }
      }
      return { ok: true, value: session };
    } catch (error) {
      await transport?.close().catch(() => undefined);
      return { ok: false, error: normalizedError(error, "nativeFailure") };
    }
  }

  #trackSession(
    cwd: string,
    options: {
      initialAccountKey?: string | null;
      environment: NodeJS.ProcessEnv;
      model?: HarnessModelRef;
      thinkingOptionId?: HarnessThinkingOptionId;
      supportsThinkingSelection: boolean;
      permissionMode: OmpPermissionMode;
      permissionModeId: HarnessPermissionModeId;
      startedTransport?: OmpTurnTransport;
      fastModelId?: string | null;
      speedScope?: string;
      startedModels?: readonly OmpNativeModel[];
      startedThinkingLevels?: HarnessThinkingOptionId[] | null;
      initialUsage?: HostUsage | null;
      usageHistory?: { requests: HostUsageRequest[]; complete: boolean };
    },
  ): OmpHarnessSession {
    const environment = options.environment;
    // OMP loads project dotenv files from its working directory. Only the Host's
    // per-thread delegation marker can be ignored when sharing a quota probe.
    const entries = Object.entries(environment)
      .filter(([name]) => name !== "CODEXHOST_THREAD_ID")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const key = createHash("sha256")
      .update(JSON.stringify([cwd, entries]))
      .digest("hex");
    let quota = this.#sessionQuota.get(key);
    if (!quota) {
      quota = {
        credits: createOmpAccountCredits(this.#accountCommand, environment, cwd),
        sessions: 0,
      };
      this.#sessionQuota.set(key, quota);
    }
    const shared = quota;
    shared.sessions++;
    const session = new OmpHarnessSession(
      cwd,
      (input) => this.#createTransport({ ...input, environment }),
      () => {
        this.#sessions.delete(session);
        if (--shared.sessions === 0) this.#sessionQuota.delete(key);
      },
      {
        closeTimeoutMs: this.#closeTimeoutMs,
        accountCredits: shared.credits,
        ...(options.initialAccountKey !== undefined
          ? { initialAccountKey: options.initialAccountKey }
          : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.thinkingOptionId ? { thinkingOptionId: options.thinkingOptionId } : {}),
        toolOutputLimit: this.#toolOutputLimit,
        supportsThinkingSelection: options.supportsThinkingSelection,
        permissionMode: options.permissionMode,
        permissionModeId: options.permissionModeId,
        ...(options.startedTransport ? { startedTransport: options.startedTransport } : {}),
        ...(options.fastModelId ? { fastModelId: options.fastModelId } : {}),
        ...(options.speedScope ? { speedScope: options.speedScope } : {}),
        ...(options.startedModels ? { startedModels: options.startedModels } : {}),
        ...(options.startedThinkingLevels !== undefined
          ? { startedThinkingLevels: options.startedThinkingLevels }
          : {}),
        ...(options.initialUsage !== undefined ? { initialUsage: options.initialUsage } : {}),
        ...(options.usageHistory ? { usageHistory: options.usageHistory } : {}),
      },
    );
    this.#sessions.add(session);
    return session;
  }

  close(): Promise<void> {
    if (!this.#closePromise) {
      for (const listing of this.#availabilityListings) listing.abort();
      this.auth.dispose();
      this.#closePromise = Promise.all([
        this.sessionImport.close(),
        ...[...this.#inspections].map((transport) => transport.close()),
        ...[...this.#sessions].map((session) => session.close()),
      ]).then(() => undefined);
    }
    return this.#closePromise;
  }
}
