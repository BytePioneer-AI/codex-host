import { subagentConfiguration } from "@codexhost/harness-adapter";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";

import { parseHostUsage, sanitizeDiagnosticTail, type HostUsage } from "@codexhost/harness-adapter";
import {
  harnessThinkingOptionIdSchema,
  jsonValueSchema,
  type HarnessThinkingOptionId,
  type JsonObject,
  type JsonValue,
} from "@codexhost/shared-contracts";

import { parseOmpAvailableCommands, type OmpAvailableCommand } from "./omp-slash-commands.js";
import { resolveOmpExecutable, withNodeRuntimeOnPath } from "./command.js";
import type { OmpSessionHistory } from "./omp-history.js";

export type { OmpSessionHistory } from "./omp-history.js";
import {
  latestOmpCacheHitRatePercent,
  optionalOmpCacheHitRatePercent,
  optionalOmpStateContextUsage,
  parseOmpSessionUsage,
  parseOmpStateContextUsage,
  type OmpUsageObservation,
} from "./omp-usage.js";
import {
  supportsOmpChatGptFast,
  type OmpNativeModel,
  type OmpNativeModelRef,
} from "./omp-model-catalog.js";
import {
  eligibleWireRoute,
  ensureOmpHook,
  hookKeyEnv,
  hookStatus,
  proof,
  requestScope,
} from "./omp-native-extension.js";
import type { OmpPermissionMode } from "./omp-permission-modes.js";
import { readOmpSessionHistory, verifyOmpSessionCwd } from "./omp-session-file.js";
import { OmpFrameDecoder } from "./omp-protocol.js";
import { parseOmpForm, type OmpForm, type OmpFormData } from "./omp-form.js";

export interface OmpSessionState {
  sessionId: string;
  sessionFile: string | null;
  provider: string | null;
  modelId: string | null;
  api?: string;
  serviceTiers?: readonly string[];
  fastEligible?: false;
  /** Opaque identity of the exact native request route for this process. */
  fastScope?: string;
  serviceTier?: "priority";
  fastModeEnabled?: boolean;
  thinkingLevel: HarnessThinkingOptionId | null;
  contextUsage: Pick<HostUsage, "contextUsedTokens" | "contextWindowTokens"> | null;
  availableThinkingLevels: HarnessThinkingOptionId[] | null;
}

export type OmpInteractionRequest =
  | {
      requestId: string;
      method: "form";
      form: OmpForm;
      timeoutMs?: number;
    }
  | {
      requestId: string;
      method: "select";
      title: string;
      options: string[];
      approval?: boolean;
      optionDetails?: Array<{ description?: string }>;
      timeoutMs?: number;
    }
  | {
      requestId: string;
      method: "confirm";
      title: string;
      message: string;
      timeoutMs?: number;
    }
  | {
      requestId: string;
      method: "input";
      title: string;
      placeholder?: string;
      timeoutMs?: number;
    }
  | {
      requestId: string;
      method: "editor";
      title: string;
      prefill?: string;
      timeoutMs?: number;
    };

export type OmpInteractionResponse =
  | { requestId: string; cancelled: true }
  | { requestId: string; data: OmpFormData }
  | { requestId: string; value: string }
  | { requestId: string; confirmed: boolean };

export type OmpTurnEvent =
  | { type: "agent.started" }
  | { type: "text.delta"; messageId: string; delta: string }
  | { type: "reasoning.delta"; messageId: string; delta: string }
  | { type: "reasoning.completed"; messageId: string }
  | { type: "message.completed"; messageId: string }
  | { type: "compaction.started" }
  | {
      type: "compaction.completed";
      outcome: "succeeded" | "cancelled" | "failed";
      errorMessage?: string;
    }
  | { type: "interaction.requested"; request: OmpInteractionRequest }
  | {
      type: "interaction.closed";
      requestId: string;
      reason: "responded" | "cancelled" | "expired" | "superseded";
    }
  | { type: "tool.started"; callId: string; toolName: string; arguments: JsonValue }
  | { type: "tool.updated"; callId: string; output: JsonValue }
  | {
      type: "tool.completed";
      callId: string;
      toolName: string;
      result: JsonValue;
      isError: boolean;
    }
  | {
      type: "subagent.started";
      model?: string;
      reasoningEffort?: string;
      callId: string;
      nativeSubagentId: string;
      description: string;
      role?: string;
      prompt?: string;
      background: boolean;
      sessionFile?: string;
    }
  | {
      type: "subagent.updated";
      model?: string;
      reasoningEffort?: string;
      callId: string;
      nativeSubagentId: string;
      status: OmpSubagentTurnStatus;
      description?: string;
      resultSummary?: string;
      sessionFile?: string;
    }
  | {
      type: "subagent.completed";
      callId: string;
      nativeSubagentId: string;
      isError: boolean;
      resultSummary?: string;
      sessionFile?: string;
    }
  | { type: "subagent.transcript.changed"; callId: string; nativeSubagentId: string };

export type OmpTurnResult = {
  text: string;
  cancelled: boolean;
} & ({ agentInvoked: true } | { agentInvoked: false; error?: string });

export interface OmpCompactResult {
  outcome: "succeeded" | "cancelled" | "failed";
  errorMessage?: string;
}

export type OmpSubagentTurnStatus = "pending" | "running" | "completed" | "failed" | "interrupted";

export interface OmpSubagentMessagesResult {
  sessionFile: string;
  fromByte: number;
  nextByte: number;
  reset: boolean;
  entries: JsonObject[];
  messages: JsonObject[];
}

export type OmpRpcFaultKind = "notInstalled" | "unavailable" | "protocolError" | "processExited";

export class OmpRpcFaultError extends Error {
  constructor(
    readonly kind: OmpRpcFaultKind,
    message: string,
    readonly diagnostic?: string,
  ) {
    super(message);
    this.name = "OmpRpcFaultError";
  }
}

/** A correlated native response explicitly refused steer before acceptance. */
export class OmpRpcSteerRejectedError extends Error {}

export class OmpRpcSteerTargetEndedError extends OmpRpcFaultError {
  constructor(readonly history: OmpSessionHistory) {
    super(
      "protocolError",
      "Omp Turn ended before steer admission could be confirmed. Delivery is unknown; do not automatically resend the input",
    );
  }
}

export class OmpRpcUnsupportedCommandError extends Error {
  constructor(readonly command: string) {
    super(`Omp RPC does not support '${command}'`);
    this.name = "OmpRpcUnsupportedCommandError";
  }
}

export interface OmpRpcSessionOptions {
  cwd: string;
  command?: string;
  environment?: NodeJS.ProcessEnv;
  sessionFile?: string;
  forkSessionFile?: string;
  model?: OmpNativeModelRef;
  permissionMode?: OmpPermissionMode;
  commandTimeoutMs?: number;
  compactionTimeoutMs?: number;
  cancelTimeoutMs?: number;
  closeTimeoutMs?: number;
  onSubagentEvent?: (event: OmpTurnEvent) => void;
  /** First assistant frame of an attempt, including a restarted stream after fallback. */
  onAssistantStart?: (message: unknown) => void;
  /** Run summary messages, used for account attribution without metering. */
  onAssistantSummary?: (messages: readonly unknown[]) => void;
  /** Finished assistant messages, for Host usage metering. */
  onUsage?: (observation: OmpUsageObservation) => void;
  /**
   * Subscribe to native subagent frames during startup (default true). Short-lived
   * transports that never run Turns, such as inspection or transcript reads, opt out.
   */
  subscribeSubagentEvents?: boolean;
  onFault?: (error: OmpRpcFaultError) => void;
}

export interface OmpRpcProcessOptions {
  cwd: string;
  command?: string;
  environment: NodeJS.ProcessEnv;
  extensionFile?: string;
  sessionFile?: string;
  forkSessionFile?: string;
  model?: OmpNativeModelRef;
  permissionMode?: OmpPermissionMode;
}

export interface OmpRpcProcessAdapter {
  spawn(options: OmpRpcProcessOptions): ChildProcessWithoutNullStreams;
}

interface PendingCommand {
  command: string;
  resolve(value: Record<string, unknown>): void;
  reject(error: Error): void;
  timeout: NodeJS.Timeout | null;
}

interface ManualCompaction {
  onEvent(event: OmpTurnEvent): void;
  resolve(result: OmpCompactResult): void;
  reject(error: Error): void;
}

interface ActiveTurn {
  promptId: string;
  fastScope: string | undefined;
  nativeSpeedMutation: boolean;
  localResult: { cancelled: boolean; error?: string } | null;
  text: string;
  assistantMessageId: string | null;
  sawStreamedMessageText: boolean;
  sawStreamedMessageReasoning: boolean;
  lastFinalizedMessageText: string | null;
  lastFinalizedMessageReasoning: string | null;
  reasoningMessageOpen: boolean;
  onEvent(event: OmpTurnEvent): void;
  resolve(value: OmpTurnResult): void;
  reject(error: Error): void;
  failure: Error | "aborted" | null;
  sawTool: boolean;
  tools: Map<string, string>;
  interactions: Map<string, { request: OmpInteractionRequest; timeout?: NodeJS.Timeout }>;
  settlement: "pending" | "confirming" | "confirmed";
  settledNotice: boolean;
  settlementRecheck: NodeJS.Timeout | null;
  terminalEnd: boolean;
  sawAgentStart: boolean;
  cancellation: "none" | "requesting" | "accepted";
  cancellationTimeout: NodeJS.Timeout | null;
  cancellationRecheck: NodeJS.Timeout | null;
  cancellationChecking: boolean;
  cancellationReloaded: boolean;
  abortPromise: Promise<void> | null;
}

function hasTurnCompletion(active: ActiveTurn): boolean {
  // Local results retain their payload and identity, but cannot complete a
  // native run that started afterwards; that run needs its own terminal end.
  return active.terminalEnd || (active.localResult !== null && !active.sawAgentStart);
}

const textDecoder = new TextDecoder("utf-8", { fatal: true });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function message(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function nonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseNativeModel(value: unknown, context: string): OmpNativeModelRef | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value) || !nonBlankString(value.provider) || !nonBlankString(value.id)) {
    throw new OmpRpcFaultError("protocolError", `Omp RPC returned an invalid ${context} Model`);
  }
  return { provider: value.provider, id: value.id };
}

function sessionStateData(response: Record<string, unknown>): Record<string, unknown> {
  const data = isRecord(response.data) ? response.data : null;
  if (!data) throw new OmpRpcFaultError("protocolError", "Omp RPC state response has no data");
  return data;
}

function fastMetadata(
  model: Record<string, unknown>,
): Pick<OmpNativeModel, "api" | "serviceTiers" | "fastEligible"> {
  const { serviceTiers } = model;
  if (
    serviceTiers != null &&
    !(Array.isArray(serviceTiers) && serviceTiers.every(nonBlankString))
  ) {
    throw new OmpRpcFaultError("protocolError", "Omp RPC Model contains invalid service tiers");
  }
  return {
    ...(nonBlankString(model.api) && { api: model.api }),
    ...(serviceTiers != null && { serviceTiers }),
    ...(model.provider === "openai-codex" &&
      !eligibleWireRoute(model) && { fastEligible: false as const }),
  };
}

function parseModelThinkingOptions(model: unknown): HarnessThinkingOptionId[] | null {
  const thinking = isRecord(model) && isRecord(model.thinking) ? model.thinking : null;
  if (!thinking || !Array.isArray(thinking.efforts)) return null;
  // OMP prepends Off to the advertised efforts in get_available_thinking_levels.
  const options = new Set([harnessThinkingOptionIdSchema.parse("off")]);
  for (const level of thinking.efforts) {
    const parsed = harnessThinkingOptionIdSchema.safeParse(level);
    if (parsed.success) options.add(parsed.data);
  }
  return [...options];
}

function parseSessionState(response: Record<string, unknown>, key: string): OmpSessionState {
  const data = sessionStateData(response);
  const model = parseNativeModel(data.model, "state");
  if (!nonBlankString(data.sessionId)) {
    throw new OmpRpcFaultError("protocolError", "Omp RPC state has no stable Session identity");
  }
  const thinkingLevel =
    data.thinkingLevel === undefined
      ? null
      : harnessThinkingOptionIdSchema.safeParse(data.thinkingLevel);
  if (thinkingLevel !== null && !thinkingLevel.success) {
    throw new OmpRpcFaultError("protocolError", "Omp RPC state has an invalid Thinking level");
  }
  const availableThinkingLevels = parseModelThinkingOptions(data.model);
  const metadata = isRecord(data.model) ? fastMetadata(data.model) : {};
  const file = typeof data.sessionFile === "string" ? data.sessionFile : null;
  const eligible = model && supportsOmpChatGptFast({ ...model, ...metadata });
  return {
    sessionId: data.sessionId,
    sessionFile: file,
    provider: model?.provider ?? null,
    modelId: model?.id ?? null,
    ...metadata,
    ...(eligible &&
      isRecord(data.model) && { fastScope: requestScope(key, data.sessionId, file, data.model) }),
    ...(eligible &&
      typeof data.fastModeEnabled === "boolean" && { fastModeEnabled: data.fastModeEnabled }),
    thinkingLevel: thinkingLevel?.data ?? null,
    contextUsage: optionalOmpStateContextUsage(data.contextUsage),
    availableThinkingLevels,
  };
}

/** User control of the native lane revokes the Host's last explicit Fast selection. */
export function isOmpNativeSpeedMutation(text: string): boolean {
  return /^\s*\/(?:fast|ultrafast)(?=$|[:\s])(?![\s:]+status\s*$)|^\s*\/switch(?=$|[:\s])/iu.test(
    text,
  );
}

function parseSessionStreaming(response: Record<string, unknown>): boolean {
  const isStreaming = sessionStateData(response).isStreaming;
  if (typeof isStreaming !== "boolean") {
    throw new OmpRpcFaultError("protocolError", "Omp RPC state has no Streaming status");
  }
  return isStreaming;
}

function sessionSettled(response: Record<string, unknown>, completed: boolean): boolean {
  const data = sessionStateData(response);
  return (
    !parseSessionStreaming(response) &&
    (data.isSettled === true || (data.isSettled === undefined && completed)) &&
    data.isCompacting !== true &&
    data.hasPendingAsyncWork !== true &&
    !(typeof data.queuedMessageCount === "number" && data.queuedMessageCount > 0)
  );
}

function parseAvailableModels(response: Record<string, unknown>): OmpNativeModel[] {
  const data = isRecord(response.data) ? response.data : null;
  if (!data || !Array.isArray(data.models)) {
    throw new OmpRpcFaultError("protocolError", "Omp RPC Model catalog response has no models");
  }
  return data.models.map((model) => {
    const parsed = parseNativeModel(model, "catalog");
    if (!parsed || !isRecord(model) || typeof model.reasoning !== "boolean") {
      throw new OmpRpcFaultError(
        "protocolError",
        "Omp RPC catalog contains a Model without reasoning capability",
      );
    }
    const supportedThinkingOptionIds = model.reasoning ? parseModelThinkingOptions(model) : null;
    return {
      ...parsed,
      reasoning: model.reasoning,
      ...fastMetadata(model),
      ...(supportedThinkingOptionIds !== null ? { supportedThinkingOptionIds } : {}),
    };
  });
}

function parseSubagentMessages(response: Record<string, unknown>): OmpSubagentMessagesResult {
  const data = isRecord(response.data) ? response.data : null;
  if (
    !data ||
    !nonBlankString(data.sessionFile) ||
    !Number.isSafeInteger(data.fromByte) ||
    !Number.isSafeInteger(data.nextByte) ||
    (data.fromByte as number) < 0 ||
    (data.nextByte as number) < (data.fromByte as number) ||
    typeof data.reset !== "boolean" ||
    !Array.isArray(data.entries) ||
    !Array.isArray(data.messages)
  ) {
    throw new OmpRpcFaultError("protocolError", "Omp RPC Subagent transcript response is invalid");
  }
  const entries = data.entries.flatMap((value) => (isRecord(value) ? [value as JsonObject] : []));
  const messages = data.messages.flatMap((value) => (isRecord(value) ? [value as JsonObject] : []));
  if (entries.length !== data.entries.length || messages.length !== data.messages.length) {
    throw new OmpRpcFaultError(
      "protocolError",
      "Omp RPC Subagent transcript contains invalid data",
    );
  }
  return {
    sessionFile: data.sessionFile,
    fromByte: data.fromByte as number,
    nextByte: data.nextByte as number,
    reset: data.reset,
    entries,
    messages,
  };
}

function subagentStatus(value: unknown): OmpSubagentTurnStatus {
  if (value === "pending" || value === "running" || value === "completed") return value;
  if (value === "failed" || value === "aborted" || value === "interrupted") return "failed";
  throw new OmpRpcFaultError("protocolError", "Omp RPC Subagent status is invalid");
}

function assistantText(value: unknown): string | null {
  if (!isRecord(value) || value.role !== "assistant" || !Array.isArray(value.content)) return null;
  return value.content
    .filter(
      (content): content is Record<string, unknown> =>
        isRecord(content) && content.type === "text" && typeof content.text === "string",
    )
    .map((content) => content.text as string)
    .join("");
}

function assistantMessageId(value: unknown): string | null {
  if (!isRecord(value) || value.role !== "assistant") return null;
  return nonBlankString(value.responseId) ? value.responseId : null;
}

function extractReasoningText(content: unknown): string | null {
  if (!isRecord(content)) return null;
  const type = String(content.type ?? "");
  if (type === "thinking" || type === "reasoning" || type === "thought") {
    const text = content.thinking ?? content.reasoning ?? content.text ?? content.delta;
    return typeof text === "string" ? text : null;
  }
  return null;
}

function assistantReasoning(value: unknown): string | null {
  if (!isRecord(value) || value.role !== "assistant" || !Array.isArray(value.content)) return null;
  return value.content
    .map(extractReasoningText)
    .filter((text): text is string => typeof text === "string")
    .join("");
}

function assistantFailure(value: unknown): ActiveTurn["failure"] | undefined {
  if (!isRecord(value) || value.role !== "assistant") return undefined;
  if (value.stopReason === "aborted") return "aborted";
  if (value.stopReason !== "error") return null;
  return new Error(
    nonBlankString(value.errorMessage) ? value.errorMessage : "Omp assistant message failed",
  );
}

/** Signals the whole process tree; on Windows this also reaches OMP behind a `.cmd` shim. */
export function signalProcessTree(
  child: { readonly pid?: number | undefined },
  signal: NodeJS.Signals,
): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (!isRecord(error) || error.code !== "ESRCH") throw error;
  }
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return Promise.race([
    new Promise<boolean>((resolve) => child.once("exit", () => resolve(true))),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ]);
}

interface OmpProcessCommandDependencies {
  platform: NodeJS.Platform;
  homeDirectory: string;
  isExecutable(filePath: string): boolean;
}

export function ompRpcProcessCommand(
  options: OmpRpcProcessOptions,
  dependencies: Partial<OmpProcessCommandDependencies> = {},
): {
  command: string;
  arguments: string[];
  windowsVerbatimArguments: boolean;
} {
  if (options.sessionFile && options.forkSessionFile) {
    throw new Error("Omp RPC cannot combine Session resume and Fork startup");
  }
  if (options.model && (options.sessionFile || options.forkSessionFile)) {
    throw new Error("Omp RPC cannot combine a startup Model with Session restore or Fork");
  }
  const platform = dependencies.platform ?? process.platform;
  const command = resolveOmpExecutable(
    {
      ...(options.command ? { command: options.command } : {}),
      environment: options.environment,
    },
    {
      platform,
      ...(dependencies.homeDirectory ? { homeDirectory: dependencies.homeDirectory } : {}),
      ...(dependencies.isExecutable ? { isExecutable: dependencies.isExecutable } : {}),
    },
  );
  const sessionArguments = options.forkSessionFile
    ? ["--fork", options.forkSessionFile]
    : options.sessionFile
      ? ["--resume", options.sessionFile]
      : [];
  const modelArguments = options.model
    ? ["--provider", options.model.provider, "--model", options.model.id]
    : [];
  const permissionArguments = options.permissionMode
    ? ["--approval-mode", options.permissionMode]
    : [];
  const arguments_ = [
    "--mode",
    // OMP only creates ask and connects its tool UI in rpc-ui mode.
    "rpc-ui",
    ...(options.extensionFile ? ["--extension", options.extensionFile] : []),
    ...permissionArguments,
    ...modelArguments,
    ...sessionArguments,
  ];
  const extension = path.win32.extname(command).toLowerCase();
  if (platform !== "win32" || ![".cmd", ".bat"].includes(extension)) {
    return { command, arguments: arguments_, windowsVerbatimArguments: false };
  }
  const quoteCommand = (value: string): string =>
    `"${value.replaceAll('"', '""').replaceAll("%", '"^%"')}"`;
  const quoteArgument = (value: string): string =>
    `"${value
      .replace(/(\\*)"/gu, '$1$1""')
      .replace(/(\\*)%/gu, '$1$1"^%"')
      .replace(/(\\+)$/u, "$1$1")}"`;
  const commandLine = [quoteCommand(command), ...arguments_.map(quoteArgument)].join(" ");
  return {
    command: options.environment?.ComSpec ?? options.environment?.COMSPEC ?? "cmd.exe",
    arguments: ["/d", "/v:off", "/s", "/c", `"${commandLine}"`],
    windowsVerbatimArguments: true,
  };
}

const nodeProcessAdapter: OmpRpcProcessAdapter = {
  spawn(options) {
    const invocation = ompRpcProcessCommand(options);
    return spawn(invocation.command, invocation.arguments, {
      cwd: options.cwd,
      env: options.environment,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
  },
};

export class OmpRpcSession {
  readonly #options: Required<
    Pick<
      OmpRpcSessionOptions,
      "commandTimeoutMs" | "compactionTimeoutMs" | "cancelTimeoutMs" | "closeTimeoutMs"
    >
  > &
    OmpRpcSessionOptions;
  readonly #processAdapter: OmpRpcProcessAdapter;
  #activeTurn: ActiveTurn | null = null;
  #buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  #child: ChildProcessWithoutNullStreams | null = null;
  #closed = false;
  #closePromise: Promise<void> | null = null;
  #compactionActive = false;
  #compactionTurn: ActiveTurn | null = null;
  #compactionTimeout: NodeJS.Timeout | null = null;
  #failed = false;
  #started = false;
  #pending = new Map<string, PendingCommand>();
  #state: OmpSessionState | null = null;
  #availableCommands: OmpAvailableCommand[] | null = null;
  #settingFast = false;
  readonly #hookKey = randomUUID();
  readonly #hookTitle = proof(this.#hookKey, "select");
  #hookReady = false;
  #durableProof: string | null = null;
  #fastScope: string | undefined;
  #latestCacheHitRatePercent: number | null | undefined;
  #manualCompaction: ManualCompaction | null = null;
  #usageRequestStartedAtMs: number | null = null;
  #usageRequestTimingUnavailable = false;
  #stderrTail = "";
  #frameDecoder = new OmpFrameDecoder();
  #startupFaultResolve: ((error: OmpRpcFaultError) => void) | null = null;
  readonly #startupFault = new Promise<OmpRpcFaultError>((resolve) => {
    this.#startupFaultResolve = resolve;
  });
  #readyResolve: (() => void) | null = null;
  readonly #ready = new Promise<void>((resolve) => {
    this.#readyResolve = resolve;
  });

  constructor(
    options: OmpRpcSessionOptions,
    processAdapter: OmpRpcProcessAdapter = nodeProcessAdapter,
  ) {
    if (options.sessionFile && options.forkSessionFile) {
      throw new Error("Omp RPC cannot combine Session resume and Fork startup");
    }
    if (options.model && (options.sessionFile || options.forkSessionFile)) {
      throw new Error("Omp RPC cannot combine a startup Model with Session restore or Fork");
    }
    this.#options = {
      commandTimeoutMs: 30_000,
      compactionTimeoutMs: 300_000,
      // Native Abort waits for tools, persistence and deferred work to unwind.
      // Stable cancellation must outlast the Host's 20s steering wait.
      cancelTimeoutMs: 30_000,
      closeTimeoutMs: 2_000,
      ...options,
    };
    this.#processAdapter = processAdapter;
  }

  get state(): OmpSessionState {
    if (!this.#state) throw new Error("Omp RPC Session has not started");
    return this.#state;
  }

  get stderrTail(): string {
    return this.#stderrTail;
  }

  get speedAvailable(): boolean {
    return this.#hookReady && !this.#closed && !this.#failed;
  }

  async start(): Promise<this> {
    if (this.#started || this.#closed) throw new Error("Omp RPC Session cannot be started twice");
    this.#started = true;
    const environment = withNodeRuntimeOnPath({
      ...process.env,
      ...this.#options.environment,
      [hookKeyEnv]: this.#hookKey,
      OMP_SKIP_VERSION_CHECK: "1",
      OMP_TELEMETRY: "0",
    });
    const extensionFile =
      this.#processAdapter === nodeProcessAdapter ? await ensureOmpHook(environment) : undefined;
    if (this.#closed) throw new Error("Omp RPC Session closed during startup");
    const child = this.#processAdapter.spawn({
      cwd: this.#options.cwd,
      ...(this.#options.command ? { command: this.#options.command } : {}),
      environment,
      ...(extensionFile && { extensionFile }),
      ...(this.#options.sessionFile ? { sessionFile: this.#options.sessionFile } : {}),
      ...(this.#options.forkSessionFile ? { forkSessionFile: this.#options.forkSessionFile } : {}),
      ...(this.#options.model ? { model: this.#options.model } : {}),
      ...(this.#options.permissionMode ? { permissionMode: this.#options.permissionMode } : {}),
    });
    this.#child = child;
    child.stdout.on("data", (chunk: Buffer) => this.#push(chunk));
    child.stdout.on("end", () => {
      if (this.#buffer.length !== 0) {
        this.#fail(new OmpRpcFaultError("protocolError", "Omp RPC stdout ended mid-frame"));
      }
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      this.#stderrTail = sanitizeDiagnosticTail(`${this.#stderrTail}${chunk.toString()}`);
    });
    // A child that exits before reading closes the pipe; without a listener the
    // EPIPE becomes an uncaught exception and stops the shared Host.
    child.stdin.on("error", (error) => {
      this.#fail(
        new OmpRpcFaultError(
          "processExited",
          `Omp RPC stdin closed: ${error.message}`,
          this.stderrTail,
        ),
      );
    });
    child.once("error", (error) => {
      const kind = isRecord(error) && error.code === "ENOENT" ? "notInstalled" : "unavailable";
      this.#fail(
        new OmpRpcFaultError(kind, `Omp RPC failed to start: ${error.message}`, this.stderrTail),
      );
    });
    child.once("exit", (code, signal) => {
      if (!this.#closed) {
        this.#fail(
          new OmpRpcFaultError(
            "processExited",
            `Omp RPC exited (code=${code}, signal=${signal})`,
            this.stderrTail,
          ),
        );
      }
    });
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      }),
      new Promise<never>((_resolve, reject) =>
        setTimeout(
          () => reject(new Error("Omp RPC start timed out")),
          this.#options.commandTimeoutMs,
        ),
      ),
    ]);
    let readyTimeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.#ready,
        this.#startupFault.then((error) => {
          throw error;
        }),
        new Promise<never>((_resolve, reject) => {
          readyTimeout = setTimeout(
            () => reject(new Error("Omp RPC ready signal timed out")),
            this.#options.commandTimeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(readyTimeout);
    }
    await this.#send("negotiate_protocol", { protocolVersion: 2 }).catch(() => undefined);
    // OMP servers gate subagent lifecycle/progress/event frames behind an explicit
    // subscription that defaults to "off". Subscribe during startup so native
    // subagent delegations reach the Host; OMP builds without the command reject
    // it and this degrades gracefully.
    if (this.#options.subscribeSubagentEvents !== false) {
      await this.#send("set_subagent_subscription", { level: "events" }).catch(() => undefined);
    }
    try {
      this.#state = parseSessionState(await this.#send("get_state", {}), this.#hookKey);
    } catch (error) {
      const fault =
        error instanceof OmpRpcFaultError
          ? error
          : new OmpRpcFaultError("unavailable", `Omp RPC state unavailable: ${message(error)}`);
      this.#fail(fault);
      throw fault;
    }
    return this;
  }

  async getEntries(): Promise<OmpSessionHistory> {
    try {
      if (this.state.sessionFile) {
        try {
          return await readOmpSessionHistory(this.state.sessionFile);
        } catch (error) {
          if (
            !isRecord(error) ||
            error.code !== "ENOENT" ||
            this.#options.sessionFile ||
            this.#options.forkSessionFile
          )
            throw error;
          // New OMP Sessions allocate the path before the first Agent Turn writes it.
          const response = await this.#send("get_messages", {});
          const data = isRecord(response.data) ? response.data : null;
          if (data && Array.isArray(data.messages) && data.messages.length === 0) {
            return { entries: [], leafId: null };
          }
          throw error;
        }
      }
      const response = await this.#send("get_messages", {});
      const data = isRecord(response.data) ? response.data : null;
      if (!data || !Array.isArray(data.messages)) {
        throw new OmpRpcFaultError("protocolError", "Omp RPC messages response has no messages");
      }
      let branchEntryIds: string[] | null = null;
      try {
        const branchResponse = await this.#send("get_branch_messages", {});
        const branchData = isRecord(branchResponse.data) ? branchResponse.data : null;
        if (branchData && Array.isArray(branchData.messages)) {
          const parsed = branchData.messages.flatMap((entry) => {
            if (!isRecord(entry) || !nonBlankString(entry.entryId)) return [];
            return [entry.entryId];
          });
          if (parsed.length === branchData.messages.length) branchEntryIds = parsed;
        }
      } catch (error) {
        if (!(error instanceof OmpRpcUnsupportedCommandError)) throw error;
      }
      let userIndex = 0;
      let parentId: string | null = null;
      const entries = data.messages.map((nativeMessage, index) => {
        const role = isRecord(nativeMessage) ? nativeMessage.role : undefined;
        const branchId = role === "user" ? branchEntryIds?.[userIndex] : undefined;
        if (branchId) userIndex += 1;
        const id =
          branchId ??
          (isRecord(nativeMessage) && nonBlankString(nativeMessage.id)
            ? nativeMessage.id
            : `omp-message-${index}`);
        const entry = { id, parentId, type: "message", message: nativeMessage } as JsonObject;
        parentId = id;
        return entry;
      });
      return { entries, leafId: parentId };
    } catch (error) {
      if (error instanceof OmpRpcFaultError) this.#fail(error);
      throw error;
    }
  }

  async getSubagentMessages(input: {
    subagentId?: string;
    sessionFile?: string;
    fromByte?: number;
  }): Promise<OmpSubagentMessagesResult> {
    if (
      (input.subagentId === undefined || !nonBlankString(input.subagentId)) &&
      (input.sessionFile === undefined || !nonBlankString(input.sessionFile))
    ) {
      throw new Error("Omp Subagent transcript requires a Subagent ID or Session file");
    }
    if (
      input.fromByte !== undefined &&
      (!Number.isSafeInteger(input.fromByte) || input.fromByte < 0)
    ) {
      throw new Error("Omp Subagent transcript offset is invalid");
    }
    const response = await this.#send("get_subagent_messages", {
      ...(input.subagentId ? { subagentId: input.subagentId } : {}),
      ...(input.sessionFile ? { sessionFile: input.sessionFile } : {}),
      ...(input.fromByte !== undefined ? { fromByte: input.fromByte } : {}),
    });
    return parseSubagentMessages(response);
  }

  async compact(
    customInstructions: string | undefined,
    onEvent: (event: OmpTurnEvent) => void,
  ): Promise<OmpCompactResult> {
    if (!this.#child || !this.#state || this.#closed || this.#failed) {
      throw new Error("Omp RPC Session is unavailable");
    }
    if (this.#activeTurn || this.#settingFast || this.#manualCompaction || this.#compactionActive) {
      throw new Error("Omp RPC Session already has an active operation");
    }

    const result = new Promise<OmpCompactResult>((resolve, reject) => {
      this.#manualCompaction = { onEvent, resolve, reject };
    });
    try {
      await this.#send("compact", customInstructions ? { customInstructions } : {});
    } catch (error) {
      const pending = this.#manualCompaction as ManualCompaction | null;
      this.#manualCompaction = null;
      pending?.reject(error instanceof Error ? error : new Error(message(error)));
    }
    return result;
  }

  async getSessionUsage(): Promise<HostUsage | null> {
    try {
      const usage = parseOmpSessionUsage(await this.#send("get_session_stats", {}));
      await this.#ensureLatestCacheHitRate();
      return this.#withLatestCacheHitRate(usage);
    } catch (error) {
      if (!(error instanceof OmpRpcUnsupportedCommandError)) throw error;
      const response = await this.#send("get_state", {});
      const observedState = parseSessionState(response, this.#hookKey);
      if (
        !this.#state ||
        observedState.sessionId !== this.#state.sessionId ||
        observedState.provider !== this.#state.provider ||
        observedState.modelId !== this.#state.modelId
      ) {
        throw new Error("Omp RPC Usage fallback does not match the confirmed Session state");
      }
      await this.#ensureLatestCacheHitRate();
      const usage = parseOmpStateContextUsage(response);
      return usage ? this.#withLatestCacheHitRate(usage) : null;
    }
  }

  async #ensureLatestCacheHitRate(): Promise<void> {
    if (this.#latestCacheHitRatePercent !== undefined) return;
    try {
      this.#latestCacheHitRatePercent = latestOmpCacheHitRatePercent(await this.getEntries());
    } catch {
      this.#latestCacheHitRatePercent = null;
    }
  }

  #withLatestCacheHitRate(usage: HostUsage): HostUsage {
    return this.#latestCacheHitRatePercent === null || this.#latestCacheHitRatePercent === undefined
      ? usage
      : parseHostUsage({ ...usage, cacheHitRatePercent: this.#latestCacheHitRatePercent });
  }

  async fork(entryId: string): Promise<OmpSessionState> {
    if (this.#settingFast) throw new Error("Omp RPC Session already has an active operation");
    if (!nonBlankString(entryId)) throw new Error("Omp RPC Fork requires an Entry identity");
    try {
      const response = await this.#send("branch", { entryId });
      const data = isRecord(response.data) ? response.data : null;
      if (!data || data.cancelled === true) {
        throw new OmpRpcFaultError("unavailable", "Omp RPC Fork was cancelled");
      }
      this.#releaseOverlay();
      this.#state = parseSessionState(await this.#send("get_state", {}), this.#hookKey);
      return this.#state;
    } catch (error) {
      if (error instanceof OmpRpcFaultError) this.#fail(error);
      throw error;
    }
  }

  verifySessionCwd(expectedCwd: string): Promise<void> {
    return verifyOmpSessionCwd({
      sessionFile: this.state.sessionFile,
      sessionId: this.state.sessionId,
      expectedCwd,
    });
  }

  async getAvailableModels(): Promise<OmpNativeModel[]> {
    try {
      return parseAvailableModels(await this.#send("get_available_models", {}));
    } catch (error) {
      if (error instanceof OmpRpcFaultError) this.#fail(error);
      throw error;
    }
  }

  async getAvailableThinkingLevels(): Promise<HarnessThinkingOptionId[] | null> {
    return this.state.availableThinkingLevels;
  }

  async selectModel(model: OmpNativeModelRef): Promise<OmpSessionState> {
    if (this.#settingFast) throw new Error("Omp RPC Session already has an active operation");
    await this.#send("set_model", { provider: model.provider, modelId: model.id });
    this.#releaseOverlay();
    return this.#refreshState("Model");
  }

  async selectThinkingOption(thinkingOptionId: HarnessThinkingOptionId): Promise<OmpSessionState> {
    if (this.#settingFast) throw new Error("Omp RPC Session already has an active operation");
    const level = harnessThinkingOptionIdSchema.parse(thinkingOptionId);
    await this.#send("set_thinking_level", { level });
    return this.#refreshState("Thinking");
  }

  async selectSpeed(tier: "priority" | null): Promise<OmpSessionState> {
    if (tier !== "priority" && tier !== null) throw new Error("Unsupported Omp speed");
    if (this.#manualCompaction || this.#compactionActive || this.#settingFast) {
      throw new Error("Omp RPC Session already has an active operation");
    }
    this.#settingFast = true;
    try {
      const active = this.#activeTurn;
      const previousScope = this.state.fastScope;
      const snapshot = await this.#send("get_state", {});
      if (this.state.fastScope !== previousScope)
        throw new Error("Omp Fast selection target changed");
      const state = this.#acceptState(parseSessionState(snapshot, this.#hookKey));
      const settled = sessionSettled(snapshot, true);
      if (
        this.#compactionActive ||
        sessionStateData(snapshot).isCompacting === true ||
        (!this.#activeTurn && !settled)
      ) {
        throw new Error("Omp RPC Session is not idle");
      }
      if (active && (active.nativeSpeedMutation || active.cancellation !== "none")) {
        throw new Error("Omp RPC Session already has an active operation");
      }
      // Idle Off can always release a stale selection. During a Turn, both directions
      // must address the same confirmed route without changing the admitted request lane.
      if (tier !== null || active) {
        if (state.fastScope !== previousScope) throw new Error("Omp Fast selection target changed");
        if (!state.fastScope) throw new Error("Omp Fast requires an eligible ChatGPT Codex Model");
        if (!this.speedAvailable) throw new Error("Omp request-scoped Fast hook is unavailable");
      }
      if (tier === null) {
        this.#clearSelectedSpeed();
        return this.state;
      }

      this.#fastScope = state.fastScope;
      this.#state = { ...state, serviceTier: "priority" };
      return this.#state;
    } finally {
      this.#settingFast = false;
    }
  }

  #releaseOverlay(): void {
    if (this.#activeTurn) this.#activeTurn.fastScope = undefined;
    this.#clearSelectedSpeed();
  }

  #clearSelectedSpeed(): void {
    this.#fastScope = undefined;
    if (this.#state?.serviceTier) {
      const { serviceTier: _, ...native } = this.#state;
      this.#state = native;
    }
  }

  #acceptState(state: OmpSessionState): OmpSessionState {
    const eligibleScope = this.speedAvailable ? state.fastScope : undefined;
    if (this.#fastScope !== eligibleScope) this.#fastScope = undefined;
    if (this.#activeTurn && this.#activeTurn.fastScope !== eligibleScope) {
      this.#activeTurn.fastScope = undefined;
    }
    this.#state = this.#fastScope ? { ...state, serviceTier: "priority" } : state;
    return this.#state;
  }

  async #refreshState(operation: string): Promise<OmpSessionState> {
    try {
      return this.#acceptState(parseSessionState(await this.#send("get_state", {}), this.#hookKey));
    } catch (error) {
      const fault =
        error instanceof OmpRpcFaultError
          ? error
          : new OmpRpcFaultError(
              "protocolError",
              `Omp RPC ${operation} state could not be confirmed: ${message(error)}`,
            );
      this.#fail(fault);
      throw fault;
    }
  }

  async steer(message: string): Promise<void> {
    if (!this.#child || !this.#state || this.#closed || this.#failed) {
      throw new Error("Omp RPC Session is unavailable");
    }
    if (message.length === 0) throw new Error("Omp steer text must not be empty");
    const target = this.#activeTurn;
    let targetEnded = false;
    if (isOmpNativeSpeedMutation(message)) {
      if (target) target.nativeSpeedMutation = true;
      this.#releaseOverlay();
    }
    const response = await this.#send("steer", { message }, undefined, () => {
      // Check at the receipt frame: the Turn may settle before the await resumes.
      targetEnded = target !== null && this.#activeTurn !== target;
    });
    if (
      isRecord(response.data) &&
      response.data.disposition !== undefined &&
      response.data.disposition !== "queued"
    ) {
      // An input hook may have handled it already; retrying could repeat its effects.
      throw new Error("Omp steer was handled without confirming same-Turn queue admission");
    }
    if (targetEnded) {
      // Retain the terminal history before closing the runtime and its idle queue.
      let history: OmpSessionHistory;
      try {
        history = await this.getEntries();
      } finally {
        await this.close().catch(() => undefined);
      }
      throw new OmpRpcSteerTargetEndedError(history);
    }
  }

  async runTurn(text: string, onEvent: (event: OmpTurnEvent) => void): Promise<OmpTurnResult> {
    if (!this.#child || !this.#state || this.#closed || this.#failed) {
      throw new Error("Omp RPC Session is unavailable");
    }
    if (this.#activeTurn || this.#settingFast) {
      throw new Error("Omp RPC Session already has an active operation");
    }
    if (text.length === 0) throw new Error("Omp text Turn must not be empty");
    const nativeSpeedMutation = isOmpNativeSpeedMutation(text);
    if (nativeSpeedMutation) this.#releaseOverlay();
    const promptId = `codexhost-${randomUUID()}`;

    const settled = new Promise<OmpTurnResult>((resolve, reject) => {
      this.#activeTurn = {
        promptId,
        fastScope: this.#fastScope,
        nativeSpeedMutation,
        localResult: null,
        text: "",
        assistantMessageId: null,
        sawStreamedMessageText: false,
        sawStreamedMessageReasoning: false,
        lastFinalizedMessageText: null,
        lastFinalizedMessageReasoning: null,
        reasoningMessageOpen: false,
        onEvent,
        resolve,
        reject,
        failure: null,
        sawTool: false,
        tools: new Map(),
        interactions: new Map(),
        settlement: "pending",
        settledNotice: false,
        settlementRecheck: null,
        terminalEnd: false,
        sawAgentStart: false,
        cancellation: "none",
        cancellationTimeout: null,
        cancellationRecheck: null,
        cancellationChecking: false,
        cancellationReloaded: false,
        abortPromise: null,
      };
    });
    try {
      await this.#send("prompt", { message: text }, promptId);
    } catch (error) {
      this.#rejectActiveTurn(error instanceof Error ? error : new Error(message(error)));
    }
    return settled;
  }

  respondToInteraction(response: OmpInteractionResponse): Promise<void> {
    return this.#resolveInteraction(response, "cancelled" in response ? "cancelled" : "responded");
  }

  async #resolveInteraction(
    response: OmpInteractionResponse,
    reason: "responded" | "cancelled" | "expired",
  ): Promise<void> {
    const active = this.#activeTurn;
    const pending = active?.interactions.get(response.requestId);
    if (!active || !pending || this.#closed || this.#failed) {
      throw new Error("Omp RPC interaction is not pending");
    }
    const { method } = pending.request;
    if (
      ("value" in response && !["select", "input", "editor"].includes(method)) ||
      ("confirmed" in response && method !== "confirm") ||
      ("data" in response && method !== "form")
    ) {
      throw new Error("Omp RPC interaction response type does not match the request");
    }
    this.#closeInteraction(active, response.requestId, reason);
    const { requestId, ...answer } = response;
    try {
      await this.#write({
        type: "extension_ui_response",
        id: requestId,
        ...answer,
        ...(reason === "expired" ? { timedOut: true } : {}),
      });
    } catch (error) {
      const fault = new OmpRpcFaultError(
        "protocolError",
        `Omp RPC interaction response failed: ${message(error)}`,
      );
      this.#fail(fault);
      throw fault;
    }
  }

  abort(): Promise<void> {
    const active = this.#activeTurn;
    if (!active || this.#closed || this.#failed) {
      return Promise.reject(new Error("Omp RPC Session has no cancellable Turn"));
    }
    if (active.abortPromise) return active.abortPromise;
    active.cancellation = "requesting";
    active.cancellationTimeout = setTimeout(() => {
      this.#terminateFailedCancellation(
        active,
        new OmpRpcFaultError(
          "protocolError",
          "Omp Turn cancellation did not settle within its bound",
        ),
      );
    }, this.#options.cancelTimeoutMs);
    const aborting = this.#send("abort", {})
      .then(async () => {
        if (this.#activeTurn !== active) return;
        active.cancellation = "accepted";
        // Aborting an idle/yielded run need not publish another agent_end.
        // The acknowledgement alone is not proof that background work drained.
        await this.#confirmCancelledTurn(active);
      })
      .catch((error: unknown) => {
        if (this.#activeTurn !== active) throw error;
        const fault =
          error instanceof OmpRpcFaultError
            ? error
            : new OmpRpcFaultError("protocolError", `Omp RPC Abort failed: ${message(error)}`);
        this.#terminateFailedCancellation(active, fault);
        throw fault;
      });
    active.abortPromise = aborting;
    return aborting;
  }

  #terminateFailedCancellation(active: ActiveTurn, fault: OmpRpcFaultError): void {
    if (this.#activeTurn !== active) return;
    if (active.cancellationTimeout) clearTimeout(active.cancellationTimeout);
    active.cancellationTimeout = null;
    this.#fail(fault);
    void this.close().catch(() => undefined);
  }

  close(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true;
      this.#rejectAll(new Error("Omp RPC Session closed"));
    }
    // Closing admission is not process exit; cancellation and recovery callers
    // must await the same cleanup, including after a timed-out Prompt.
    this.#closePromise ??= this.#stopProcess();
    return this.#closePromise;
  }

  async #stopProcess(): Promise<void> {
    const child = this.#child;
    if (!child) return;
    if (child.stdin.writable) child.stdin.end();
    if (await waitForExit(child, this.#options.closeTimeoutMs)) return;
    signalProcessTree(child, "SIGTERM");
    if (await waitForExit(child, this.#options.closeTimeoutMs)) return;
    signalProcessTree(child, "SIGKILL");
    if (!(await waitForExit(child, this.#options.closeTimeoutMs))) {
      throw new Error("Omp RPC process tree did not exit within cleanup bounds");
    }
  }

  #push(chunk: Buffer<ArrayBufferLike>): void {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    let newline = this.#buffer.indexOf(0x0a);
    while (newline >= 0) {
      const frame = this.#buffer.subarray(0, newline);
      this.#buffer = this.#buffer.subarray(newline + 1);
      let parsed: unknown;
      try {
        parsed = JSON.parse(textDecoder.decode(frame));
      } catch (error) {
        this.#fail(
          new OmpRpcFaultError(
            "protocolError",
            `Omp RPC returned invalid JSONL: ${message(error)}`,
          ),
        );
        newline = this.#buffer.indexOf(0x0a);
        continue;
      }
      try {
        const decoded = this.#frameDecoder.push(parsed);
        if (decoded === null) {
          newline = this.#buffer.indexOf(0x0a);
          continue;
        }
        const value = decoded;
        if (!isRecord(value) || typeof value.type !== "string") {
          throw new OmpRpcFaultError("protocolError", "Omp RPC returned an invalid envelope");
        }
        this.#handle(value);
      } catch (error) {
        this.#fail(
          error instanceof OmpRpcFaultError
            ? error
            : new OmpRpcFaultError(
                "protocolError",
                `Omp RPC frame handling failed: ${message(error)}`,
              ),
        );
      }
      newline = this.#buffer.indexOf(0x0a);
    }
  }

  /** Latest `available_commands_update` of the running process, if any. */
  get availableCommands(): readonly OmpAvailableCommand[] | null {
    return this.#availableCommands;
  }

  #handle(value: Record<string, unknown>): void {
    if (this.#closed || this.#failed) return;
    if (value.type === "available_commands_update") {
      // Command catalog state, not Turn content.
      this.#availableCommands = parseOmpAvailableCommands(value.commands);
      return;
    }
    if (value.type === "ready") {
      this.#readyResolve?.();
      this.#readyResolve = null;
      return;
    }
    if (value.type === "extension_ui_request") {
      const scope = this.#activeTurn ? this.#activeTurn.fastScope : this.#fastScope;
      if (value.method === "setStatus" && value.statusKey === hookStatus) {
        if (value.statusText === proof(this.#hookKey, "ready")) this.#hookReady = true;
        else if (value.statusText === proof(this.#hookKey, "shutdown")) this.#hookReady = false;
        else if (scope && value.statusText === proof(this.#hookKey, "missed", scope)) {
          this.#releaseOverlay();
          this.#fail(
            new OmpRpcFaultError("protocolError", "Omp Fast request could not be confirmed"),
          );
        } else if (
          this.#state?.sessionFile &&
          value.statusText ===
            proof(this.#hookKey, "durable", this.#state.sessionId, this.#state.sessionFile)
        ) {
          this.#durableProof = value.statusText;
        }
        return;
      }
      if (value.method === "input" && value.title === this.#hookTitle && nonBlankString(value.id)) {
        const lane =
          this.speedAvailable && scope && value.placeholder === scope ? "priority" : "native";
        void this.#write({ type: "extension_ui_response", id: value.id, value: lane }).catch(
          (error) =>
            this.#fail(
              new OmpRpcFaultError(
                "processExited",
                `Omp request hook disconnected: ${message(error)}`,
              ),
            ),
        );
        return;
      }
    }
    if (value.type === "response") {
      this.#handleResponse(value);
      return;
    }
    if (value.type === "auto_compaction_start" || value.type === "compaction_start") {
      this.#compactionActive = true;
      this.#compactionTurn = this.#activeTurn;
      this.#compactionTimeout ??= setTimeout(() => {
        this.#compactionTimeout = null;
        this.#fail(
          new OmpRpcFaultError(
            "protocolError",
            `Omp RPC compaction timed out after ${this.#options.compactionTimeoutMs}ms`,
          ),
        );
      }, this.#options.compactionTimeoutMs);
      const onEvent = this.#activeTurn?.onEvent ?? this.#manualCompaction?.onEvent;
      onEvent?.({ type: "compaction.started" });
      for (const pending of this.#pending.values()) {
        if ((pending.command !== "prompt" && pending.command !== "compact") || !pending.timeout)
          continue;
        clearTimeout(pending.timeout);
        pending.timeout = null;
      }
      return;
    }
    if (value.type === "auto_compaction_end" || value.type === "compaction_end") {
      this.#compactionActive = false;
      if (this.#compactionTimeout) clearTimeout(this.#compactionTimeout);
      this.#compactionTimeout = null;
      const compactionTurn = this.#compactionTurn;
      this.#compactionTurn = null;
      for (const [id, pending] of this.#pending) {
        if (pending.command === "prompt" || pending.command === "compact") {
          this.#armCommandTimeout(id, pending);
        }
      }
      const outcome =
        value.aborted === true ? "cancelled" : isRecord(value.result) ? "succeeded" : "failed";
      const event: OmpTurnEvent = {
        type: "compaction.completed",
        outcome,
        ...(nonBlankString(value.errorMessage) ? { errorMessage: value.errorMessage } : {}),
      };
      compactionTurn?.onEvent(event);
      const manual = this.#manualCompaction;
      this.#manualCompaction = null;
      manual?.onEvent(event);
      manual?.resolve({
        outcome,
        ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
      });
      return;
    }
    const active = this.#activeTurn;
    if (this.#handleSubagentFrame(active, value)) return;
    this.#observeUsage(value);
    if (value.type === "agent_start" && active) {
      active.terminalEnd = false;
      if (
        !active.sawAgentStart &&
        (!this.#hookReady ||
          (this.state.sessionFile &&
            this.#durableProof ===
              proof(this.#hookKey, "durable", this.state.sessionId, this.state.sessionFile)))
      ) {
        active.onEvent({ type: "agent.started" });
      }
      active.sawAgentStart = true;
    }
    if (
      (value.type === "session_settled" || value.type === "agent_start") &&
      active?.cancellation === "accepted"
    ) {
      void this.#confirmCancelledTurn(active);
      return;
    }
    if (value.type === "session_settled") {
      // The notice has no Turn identity; only this Turn's completion fact can
      // authorize confirmation. Latch it even while a state query is in flight.
      if (active && hasTurnCompletion(active)) {
        active.settledNotice = true;
        void this.#confirmSettledTurn(active);
      }
      return;
    }
    if (!active) {
      if (value.type === "extension_ui_request" && this.#isBlockingInteraction(value)) {
        this.#fail(
          new OmpRpcFaultError(
            "protocolError",
            "Omp RPC requested blocking Extension UI outside an active Turn",
          ),
        );
      }
      return;
    }
    if (value.type === "command_output") {
      if (active.settlement !== "pending") return;
      if (typeof value.text !== "string") {
        throw new OmpRpcFaultError("protocolError", "Omp RPC returned invalid command output");
      }
      active.text += value.text;
      // The side channel has no native message identity. The request ID groups
      // its display text only; it is never used as a native history reference.
      active.onEvent({ type: "text.delta", messageId: active.promptId, delta: value.text });
      return;
    }
    if (value.type === "prompt_result") {
      if (value.id !== active.promptId || value.agentInvoked !== false) return;
      if (value.status === "completed" || value.status === "aborted") {
        this.#settleLocalTurn(active, { cancelled: value.status === "aborted" });
      } else if (
        value.status === "error" &&
        isRecord(value.error) &&
        typeof value.error.message === "string"
      ) {
        this.#settleLocalTurn(active, { cancelled: false, error: value.error.message });
      } else {
        throw new OmpRpcFaultError(
          "protocolError",
          "Omp RPC returned an invalid local prompt result",
        );
      }
      return;
    }
    if (value.type === "extension_ui_request") {
      this.#startInteraction(active, value);
      return;
    }
    if (value.type === "message_start" && assistantText(value.message) !== null) {
      this.#startAssistantMessage(active, value.message);
      return;
    }
    if (value.type === "message_update" && isRecord(value.assistantMessageEvent)) {
      const event = value.assistantMessageEvent;
      const eventType = String(event.type ?? "");
      const isThinking =
        eventType === "thinking_delta" ||
        eventType === "reasoning_delta" ||
        eventType === "thought_delta" ||
        eventType === "thinking" ||
        eventType === "reasoning";
      const isText =
        eventType === "text_delta" || eventType === "text" || eventType === "content_block_delta";

      const delta =
        typeof event.delta === "string"
          ? event.delta
          : typeof event.thinking === "string"
            ? event.thinking
            : typeof event.reasoning === "string"
              ? event.reasoning
              : typeof event.text === "string"
                ? event.text
                : isRecord(event.delta) && typeof event.delta.thinking === "string"
                  ? event.delta.thinking
                  : isRecord(event.delta) && typeof event.delta.text === "string"
                    ? event.delta.text
                    : null;

      if (isThinking && delta !== null && delta.length > 0) {
        const messageId = this.#ensureAssistantMessage(active, value.message);
        active.reasoningMessageOpen = true;
        active.sawStreamedMessageReasoning = true;
        active.onEvent({ type: "reasoning.delta", messageId, delta });
      } else if (isText && delta !== null && delta.length > 0) {
        const messageId = this.#ensureAssistantMessage(active, value.message);
        active.text += delta;
        active.sawStreamedMessageText = true;
        active.onEvent({ type: "text.delta", messageId, delta });
      } else if (event.type === "error") {
        this.#ensureAssistantMessage(active, value.message);
        active.failure =
          assistantFailure(event.error) ??
          assistantFailure(value.message) ??
          new Error("Omp assistant message failed");
      }
      return;
    }
    if (value.type === "message_end") {
      this.#finalizeAssistantMessage(active, value.message);
      return;
    }
    if (value.type === "turn_end") {
      this.#finalizeAssistantMessage(active, value.message);
      return;
    }
    if (value.type === "tool_execution_start") {
      this.#startTool(active, value);
      return;
    }
    if (value.type === "tool_execution_update") {
      this.#updateTool(active, value);
      return;
    }
    if (value.type === "tool_execution_end") {
      this.#completeTool(active, value);
      return;
    }
    if (value.type === "agent_end" && Array.isArray(value.messages)) {
      for (let index = value.messages.length - 1; index >= 0; index -= 1) {
        const message = value.messages[index];
        if (!isRecord(message) || message.role !== "assistant") continue;
        this.#finalizeAssistantMessage(active, message);
        break;
      }
    }
    if (value.type === "agent_end" && value.isTerminal !== false) {
      active.terminalEnd = true;
      if (active.cancellation !== "none") {
        if (active.cancellation === "accepted") void this.#confirmCancelledTurn(active);
        return;
      }
      void this.#confirmSettledTurn(active);
    }
  }

  /** Every finished assistant message is one model request, with or without an active Turn. */
  #observeUsage(value: Record<string, unknown>): void {
    if (value.type === "agent_end" && Array.isArray(value.messages)) {
      this.#options.onAssistantSummary?.(value.messages);
      return;
    }
    if (value.type === "message_start") {
      this.#usageRequestStartedAtMs = null;
      this.#usageRequestTimingUnavailable = false;
      this.#options.onAssistantStart?.(value.message);
      return;
    }
    if (value.type === "message_update") {
      const event = value.assistantMessageEvent;
      if (isRecord(event) && event.type === "start")
        this.#options.onAssistantStart?.(event.partial ?? value.message);
      if (
        this.#usageRequestStartedAtMs === null &&
        !this.#usageRequestTimingUnavailable &&
        isRecord(event) &&
        typeof event.type === "string"
      ) {
        if (
          // Native thinking starts can precede visible text by seconds; output usage includes it.
          /^(thinking|reasoning|thought)_start$/u.test(event.type) ||
          (/^(text|thinking|reasoning|thought)_delta$/u.test(event.type) &&
            typeof event.delta === "string" &&
            event.delta.length > 0)
        )
          this.#usageRequestStartedAtMs = Date.now();
        else if (
          event.type === "toolcall_delta" &&
          typeof event.delta === "string" &&
          event.delta.length > 0
        ) {
          // Some providers synthesize start/delta/end after assembling the entire arguments.
          try {
            JSON.parse(event.delta);
            this.#usageRequestTimingUnavailable = true;
          } catch {
            this.#usageRequestStartedAtMs = Date.now();
          }
        } else if (event.type === "toolcall_end") this.#usageRequestTimingUnavailable = true;
      }
      return;
    }
    if (value.type === "message_end" && isRecord(value.message)) {
      if (value.message.role !== "assistant") return;
      const startedAtMs = this.#usageRequestStartedAtMs;
      this.#usageRequestStartedAtMs = null;
      this.#options.onUsage?.({
        message: value.message,
        startedAtMs,
        completedAtMs: Date.now(),
      });
    }
  }

  #handleSubagentFrame(active: ActiveTurn | null, value: Record<string, unknown>): boolean {
    if (
      value.type !== "subagent_lifecycle" &&
      value.type !== "subagent_progress" &&
      value.type !== "subagent_event"
    ) {
      return false;
    }
    const payload = isRecord(value.payload) ? value.payload : null;
    const progressPayload =
      value.type === "subagent_progress" && payload && isRecord(payload.progress)
        ? payload.progress
        : null;
    const nativeIdValue = progressPayload?.id ?? payload?.id;
    if (!payload || !nonBlankString(nativeIdValue)) {
      throw new OmpRpcFaultError("protocolError", "Omp RPC Subagent frame has no stable ID");
    }
    const nativeSubagentId = nativeIdValue;
    // A task batch shares one parentToolCallId across all of its children.
    // Delegate lifecycle identity must follow the stable native child ID.
    const callId = nativeSubagentId;
    const emit = active?.onEvent ?? this.#options.onSubagentEvent;
    if (value.type === "subagent_event") {
      emit?.({ type: "subagent.transcript.changed", callId, nativeSubagentId });
      return true;
    }
    if (value.type === "subagent_lifecycle") {
      const status = payload.status;
      if (status === "started") {
        const description = nonBlankString(payload.description)
          ? payload.description
          : nonBlankString(payload.agent)
            ? `${payload.agent} delegation`
            : "Subagent delegation";
        emit?.({
          type: "subagent.started",
          ...subagentConfiguration(payload),
          callId,
          nativeSubagentId,
          description,
          ...(nonBlankString(payload.agent) ? { role: payload.agent } : {}),
          ...(nonBlankString(payload.task) ? { prompt: payload.task } : {}),
          background: payload.detached === true,
          ...(typeof payload.sessionFile === "string" ? { sessionFile: payload.sessionFile } : {}),
        });
        return true;
      }
      if (status !== "completed" && status !== "failed" && status !== "aborted") {
        throw new OmpRpcFaultError("protocolError", "Omp RPC Subagent lifecycle status is invalid");
      }
      emit?.({
        type: "subagent.completed",
        callId,
        nativeSubagentId,
        isError: status !== "completed",
        ...(nonBlankString(payload.resultSummary) ? { resultSummary: payload.resultSummary } : {}),
        ...(typeof payload.sessionFile === "string" ? { sessionFile: payload.sessionFile } : {}),
      });
      return true;
    }
    const progress = progressPayload;
    if (!progress || !nonBlankString(progress.id) || progress.id !== nativeSubagentId) {
      throw new OmpRpcFaultError("protocolError", "Omp RPC Subagent progress is invalid");
    }
    const status = subagentStatus(progress.status);
    const recentOutput = Array.isArray(progress.recentOutput)
      ? progress.recentOutput.filter((item): item is string => typeof item === "string")
      : [];
    const resultSummary = recentOutput.at(-1);
    emit?.({
      type: "subagent.updated",
      ...subagentConfiguration(payload),
      ...subagentConfiguration(progress),
      callId,
      nativeSubagentId,
      status,
      ...(nonBlankString(progress.description)
        ? { description: progress.description }
        : nonBlankString(payload.task)
          ? { description: payload.task }
          : {}),
      ...(resultSummary !== undefined ? { resultSummary } : {}),
      ...(typeof payload.sessionFile === "string" ? { sessionFile: payload.sessionFile } : {}),
    });
    return true;
  }

  #isBlockingInteraction(value: Record<string, unknown>): boolean {
    return ["select", "confirm", "input", "editor", "form"].includes(String(value.method));
  }

  #startInteraction(active: ActiveTurn, value: Record<string, unknown>): void {
    if (value.method === "cancel") {
      // OMP already settled this dialog. Acknowledge locally, never echo a second answer.
      if (nonBlankString(value.targetId))
        this.#closeInteraction(active, value.targetId, "cancelled");
      return;
    }
    if (!this.#isBlockingInteraction(value)) return;
    const requestId = value.id;
    const method = value.method;
    const title = method === "form" ? "OMP" : value.title;
    const timeoutMs = value.timeout;
    if (
      typeof requestId !== "string" ||
      requestId.length === 0 ||
      typeof method !== "string" ||
      typeof title !== "string" ||
      title.length === 0 ||
      (timeoutMs !== undefined &&
        (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0)) ||
      active.interactions.has(requestId)
    ) {
      throw new OmpRpcFaultError(
        "protocolError",
        "Omp RPC returned an invalid Interaction request",
      );
    }

    let request: OmpInteractionRequest;
    if (method === "form") {
      if (!nonBlankString(value.html)) {
        throw new OmpRpcFaultError("protocolError", "Omp RPC form request has no HTML");
      }
      const form = parseOmpForm(value.html);
      if (!form) {
        void this.#write({ type: "extension_ui_response", id: requestId, cancelled: true }).catch(
          (error) => this.#fail(new OmpRpcFaultError("processExited", message(error))),
        );
        return;
      }
      request = {
        requestId,
        method,
        form,
        ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
      };
    } else if (method === "select") {
      if (
        (value.approval !== undefined && typeof value.approval !== "boolean") ||
        !Array.isArray(value.options) ||
        value.options.length === 0 ||
        !value.options.every(
          (option): option is string => typeof option === "string" && option.length > 0,
        )
      ) {
        throw new OmpRpcFaultError("protocolError", "Omp RPC select request has invalid options");
      }
      let optionDetails: Array<{ description?: string }> | undefined;
      if (value.optionDetails !== undefined) {
        if (
          !Array.isArray(value.optionDetails) ||
          value.optionDetails.length !== value.options.length ||
          !value.optionDetails.every(
            (detail): detail is { description?: string } =>
              typeof detail === "object" &&
              detail !== null &&
              !Array.isArray(detail) &&
              (detail.description === undefined || typeof detail.description === "string"),
          )
        ) {
          throw new OmpRpcFaultError("protocolError", "Omp RPC select option details are invalid");
        }
        optionDetails = value.optionDetails.map(({ description }) =>
          description === undefined ? {} : { description },
        );
      }
      request = {
        requestId,
        method,
        title,
        options: [...value.options],
        ...(typeof value.approval === "boolean" ? { approval: value.approval } : {}),
        ...(optionDetails ? { optionDetails } : {}),
        ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
      };
    } else if (method === "confirm") {
      if (typeof value.message !== "string") {
        throw new OmpRpcFaultError("protocolError", "Omp RPC confirm request has no message");
      }
      request = {
        requestId,
        method,
        title,
        message: value.message,
        ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
      };
    } else if (method === "input") {
      if (value.placeholder !== undefined && typeof value.placeholder !== "string") {
        throw new OmpRpcFaultError("protocolError", "Omp RPC input placeholder is invalid");
      }
      request = {
        requestId,
        method,
        title,
        ...(typeof value.placeholder === "string" ? { placeholder: value.placeholder } : {}),
        ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
      };
    } else {
      if (value.prefill !== undefined && typeof value.prefill !== "string") {
        throw new OmpRpcFaultError("protocolError", "Omp RPC editor prefill is invalid");
      }
      request = {
        requestId,
        method: "editor",
        title,
        ...(typeof value.prefill === "string" ? { prefill: value.prefill } : {}),
        ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
      };
    }

    const pending: { request: OmpInteractionRequest; timeout?: NodeJS.Timeout } = { request };
    if (request.timeoutMs !== undefined) {
      pending.timeout = setTimeout(() => {
        if (this.#activeTurn !== active || !active.interactions.has(requestId)) return;
        void this.#resolveInteraction({ requestId, cancelled: true }, "expired").catch((error) => {
          if (this.#closed || this.#failed) return;
          this.#fail(
            new OmpRpcFaultError(
              "protocolError",
              `Omp RPC Interaction timeout handling failed: ${message(error)}`,
            ),
          );
        });
      }, request.timeoutMs);
    }
    active.interactions.set(requestId, pending);
    active.onEvent({ type: "interaction.requested", request });
  }

  #handleResponse(value: Record<string, unknown>): void {
    const id = value.id;
    if (typeof id !== "string") {
      this.#fail(new OmpRpcFaultError("protocolError", "Omp RPC response has no id"));
      return;
    }
    const pending = this.#pending.get(id);
    const active = this.#activeTurn;
    if (!pending) {
      // OMP reports asynchronous pre-agent failures twice: a legacy prompt
      // error response after its admission ACK, then the correlated result.
      if (active?.promptId === id && value.command === "prompt" && value.success === false) {
        active.failure = new Error(
          typeof value.error === "string" ? value.error : "Omp RPC command failed",
        );
        return;
      }
      this.#fail(new OmpRpcFaultError("protocolError", "Omp RPC response id is not pending"));
      return;
    }
    if (pending.timeout) clearTimeout(pending.timeout);
    this.#pending.delete(id);
    if (value.success === true) {
      if (
        pending.command === "prompt" &&
        active?.promptId === id &&
        isRecord(value.data) &&
        value.data.agentInvoked === false
      ) {
        this.#settleLocalTurn(active, { cancelled: false });
      }
      pending.resolve(value);
    } else {
      const error = typeof value.error === "string" ? value.error : "Omp RPC command failed";
      if (pending.command === "steer" && value.command === "steer" && value.success === false) {
        pending.reject(new OmpRpcSteerRejectedError(error));
      } else if (
        value.command === pending.command &&
        error === `Unknown command: ${pending.command}`
      ) {
        pending.reject(new OmpRpcUnsupportedCommandError(pending.command));
      } else {
        pending.reject(new Error(error));
      }
    }
  }

  #startTool(active: ActiveTurn, value: Record<string, unknown>): void {
    const callId = value.toolCallId;
    const toolName = value.toolName;
    const argumentsResult = jsonValueSchema.safeParse(value.args);
    if (
      typeof callId !== "string" ||
      callId.length === 0 ||
      typeof toolName !== "string" ||
      toolName.length === 0 ||
      !argumentsResult.success ||
      active.tools.has(callId)
    ) {
      throw new OmpRpcFaultError("protocolError", "Omp RPC returned an invalid Tool start");
    }
    active.sawTool = true;
    active.tools.set(callId, toolName);
    active.onEvent({
      type: "tool.started",
      callId,
      toolName,
      arguments: argumentsResult.data,
    });
  }

  #updateTool(active: ActiveTurn, value: Record<string, unknown>): void {
    const callId = value.toolCallId;
    if (typeof callId !== "string" || callId.length === 0) {
      throw new OmpRpcFaultError("protocolError", "Omp RPC returned an invalid Tool update");
    }
    // Omp reports background job progress after `tool_execution_end`, so an
    // update for an already-completed or unknown call is not a protocol fault.
    if (!active.tools.has(callId)) return;
    const outputResult = jsonValueSchema.safeParse(value.partialResult ?? null);
    if (!outputResult.success) {
      throw new OmpRpcFaultError("protocolError", "Omp RPC returned an invalid Tool update");
    }
    active.onEvent({ type: "tool.updated", callId, output: outputResult.data });
  }

  #completeTool(active: ActiveTurn, value: Record<string, unknown>): void {
    const callId = value.toolCallId;
    const toolName = value.toolName;
    if (typeof callId !== "string" || callId.length === 0) {
      throw new OmpRpcFaultError("protocolError", "Omp RPC returned an invalid Tool end");
    }
    const expectedName = active.tools.get(callId);
    // Background jobs can finish again after their call or parent Turn ended.
    // Ignore untracked calls before validating payloads intended for active Tools.
    if (expectedName === undefined) return;
    const result = jsonValueSchema.safeParse(value.result);
    if (
      typeof toolName !== "string" ||
      expectedName !== toolName ||
      (value.isError !== undefined && typeof value.isError !== "boolean") ||
      !result.success
    ) {
      throw new OmpRpcFaultError("protocolError", "Omp RPC returned an invalid Tool end");
    }
    active.tools.delete(callId);
    active.onEvent({
      type: "tool.completed",
      callId,
      toolName,
      result: result.data,
      isError: value.isError === true,
    });
  }

  async #confirmCancelledTurn(active: ActiveTurn): Promise<void> {
    if (
      this.#activeTurn !== active ||
      active.cancellation !== "accepted" ||
      active.settlement === "confirming" ||
      active.cancellationChecking
    )
      return;
    active.cancellationChecking = true;
    if (active.cancellationRecheck) clearTimeout(active.cancellationRecheck);
    active.cancellationRecheck = null;
    try {
      let response = await this.#send("get_state", {});
      if (this.#activeTurn !== active) return;
      if (parseSessionStreaming(response)) {
        // Native Abort stops the current run, but a background delivery can
        // start a follow-up afterwards. Keep the user's cancellation in force.
        await this.#send("abort", {});
        if (this.#activeTurn !== active) return;
        response = await this.#send("get_state", {});
      }
      let state = parseSessionState(response, this.#hookKey);
      if (this.#activeTurn !== active || active.cancellation !== "accepted") return;
      const data = sessionStateData(response);
      if (
        !active.cancellationReloaded &&
        state.sessionFile &&
        state.sessionId === this.state.sessionId &&
        state.sessionFile === this.state.sessionFile &&
        data.isStreaming === false &&
        data.isCompacting === false &&
        data.queuedMessageCount === 0 &&
        data.hasPendingAsyncWork === true &&
        active.tools.size === 0
      ) {
        const previous = state;
        await this.verifySessionCwd(this.#options.cwd);
        if (this.#activeTurn !== active) return;
        active.cancellationReloaded = true;
        // Native Abort leaves owned async jobs alive. A native lifecycle reset
        // cancels them, after which the saved conversation is resumed in-place.
        const reset = await this.#send("new_session", {});
        if (this.#activeTurn !== active) return;
        if (!isRecord(reset.data) || reset.data.cancelled !== false) {
          throw new OmpRpcFaultError("unavailable", "Omp cancelled Session reset was refused");
        }
        const reloaded = await this.#send("switch_session", { sessionPath: state.sessionFile });
        if (this.#activeTurn !== active) return;
        if (!isRecord(reloaded.data) || reloaded.data.cancelled !== false) {
          throw new OmpRpcFaultError("unavailable", "Omp cancelled Session reload was refused");
        }
        response = await this.#send("get_state", {});
        state = parseSessionState(response, this.#hookKey);
        if (state.sessionId !== previous.sessionId || state.sessionFile !== previous.sessionFile) {
          throw new OmpRpcFaultError(
            "protocolError",
            "Omp cancelled Session reload changed its identity",
          );
        }
        if (state.provider !== previous.provider || state.modelId !== previous.modelId) {
          if (!previous.provider || !previous.modelId) {
            throw new OmpRpcFaultError(
              "protocolError",
              "Omp cancelled Session has no restorable Model",
            );
          }
          await this.#send("set_model", { provider: previous.provider, modelId: previous.modelId });
        }
        if (previous.thinkingLevel && state.thinkingLevel !== previous.thinkingLevel) {
          await this.#send("set_thinking_level", { level: previous.thinkingLevel });
        }
        if (
          state.provider !== previous.provider ||
          state.modelId !== previous.modelId ||
          state.thinkingLevel !== previous.thinkingLevel
        ) {
          response = await this.#send("get_state", {});
          state = parseSessionState(response, this.#hookKey);
        }
        if (
          state.sessionId !== previous.sessionId ||
          state.sessionFile !== previous.sessionFile ||
          state.provider !== previous.provider ||
          state.modelId !== previous.modelId ||
          state.fastScope !== previous.fastScope ||
          state.fastModeEnabled !== previous.fastModeEnabled ||
          (this.#fastScope !== undefined && !this.speedAvailable) ||
          (previous.thinkingLevel !== null && state.thinkingLevel !== previous.thinkingLevel)
        ) {
          throw new OmpRpcFaultError(
            "protocolError",
            "Omp cancelled Session reload changed its identity or configuration",
          );
        }
      }
      // isStreaming:false alone also describes a session waiting for background
      // jobs. Modern OMP supplies isSettled; older versions still need agent_end.
      if (!sessionSettled(response, active.terminalEnd)) {
        active.settlement = "pending";
        // A settle notification can precede an in-flight busy state response,
        // or no further terminal frame may arrive after cleanup. Reconfirm
        // serially within the original deadline; never infer native quiescence.
        active.cancellationRecheck = setTimeout(() => {
          active.cancellationRecheck = null;
          void this.#confirmCancelledTurn(active);
        }, 250);
        return;
      }
      if (this.#activeTurn !== active) return;
      this.#acceptState(state);
      active.settlement = "confirmed";
      this.#finishSettledTurn(active);
    } catch (error) {
      if (this.#activeTurn !== active) return;
      const fault =
        error instanceof OmpRpcFaultError
          ? error
          : new OmpRpcFaultError(
              "protocolError",
              `Omp RPC cancelled Turn state could not be confirmed: ${message(error)}`,
            );
      this.#terminateFailedCancellation(active, fault);
    } finally {
      active.cancellationChecking = false;
    }
  }

  #settleLocalTurn(active: ActiveTurn, result: NonNullable<ActiveTurn["localResult"]>): void {
    if (this.#activeTurn !== active || active.settlement !== "pending") return;
    active.localResult = result;
    void this.#confirmSettledTurn(active);
  }

  async #confirmSettledTurn(active: ActiveTurn): Promise<void> {
    if (
      this.#activeTurn !== active ||
      active.settlement !== "pending" ||
      active.cancellation !== "none" ||
      !hasTurnCompletion(active)
    )
      return;
    if (active.settlementRecheck) clearTimeout(active.settlementRecheck);
    active.settlementRecheck = null;
    active.settlement = "confirming";
    try {
      const response = await this.#send("get_state", {});
      const settled = sessionSettled(response, hasTurnCompletion(active));
      const state = parseSessionState(response, this.#hookKey);
      if (this.#activeTurn !== active) return;
      if (active.cancellation !== "none") {
        active.settlement = "pending";
        if (active.cancellation === "accepted") void this.#confirmCancelledTurn(active);
        return;
      }
      // A background wake can start another native run during this query.
      if (!hasTurnCompletion(active)) {
        active.settlement = "pending";
        active.settledNotice = false;
        return;
      }
      if (!settled) {
        active.settlement = "pending";
        // Each notice permits one delayed serial recheck if it outran the state
        // snapshot. Otherwise wait for native completion, without idle polling.
        if (active.settledNotice) {
          active.settledNotice = false;
          active.settlementRecheck = setTimeout(() => {
            active.settlementRecheck = null;
            void this.#confirmSettledTurn(active);
          }, 50);
        }
        return;
      }
      this.#acceptState(state);
      active.settlement = "confirmed";
      this.#finishSettledTurn(active);
    } catch (error) {
      if (this.#activeTurn !== active) return;
      const fault =
        error instanceof OmpRpcFaultError
          ? error
          : new OmpRpcFaultError(
              "protocolError",
              `Omp RPC stable Turn state could not be confirmed: ${message(error)}`,
            );
      this.#fail(fault);
    }
  }

  #finishSettledTurn(active: ActiveTurn): void {
    if (
      this.#activeTurn !== active ||
      active.settlement !== "confirmed" ||
      active.cancellation === "requesting"
    ) {
      return;
    }
    if (active.settlementRecheck) clearTimeout(active.settlementRecheck);
    active.settlementRecheck = null;
    if (active.cancellationTimeout) clearTimeout(active.cancellationTimeout);
    active.cancellationTimeout = null;
    if (active.cancellationRecheck) clearTimeout(active.cancellationRecheck);
    active.cancellationRecheck = null;
    const cancelled = active.cancellation === "accepted" || active.failure === "aborted";
    this.#closeInteractions(active, cancelled ? "cancelled" : "superseded");
    if (active.tools.size > 0) {
      this.#fail(
        new OmpRpcFaultError("protocolError", "Omp RPC settled with active Tool executions"),
      );
      return;
    }
    this.#activeTurn = null;
    if (active.localResult) {
      active.resolve({
        text: active.text,
        agentInvoked: false,
        ...active.localResult,
        cancelled: active.localResult.cancelled || cancelled,
      });
    } else if (cancelled) {
      active.resolve({ text: active.text, cancelled: true, agentInvoked: true });
    } else if (active.failure instanceof Error) {
      active.reject(active.failure);
    } else if (active.text.trim().length === 0 && !active.sawTool) {
      active.reject(new Error("Omp RPC settled without displayable output"));
    } else {
      active.resolve({ text: active.text, cancelled: false, agentInvoked: true });
    }
  }

  #startAssistantMessage(active: ActiveTurn, value: unknown): string {
    if (active.assistantMessageId !== null && active.reasoningMessageOpen) {
      active.onEvent({ type: "reasoning.completed", messageId: active.assistantMessageId });
    }
    const messageId = assistantMessageId(value) ?? randomUUID();
    active.assistantMessageId = messageId;
    active.sawStreamedMessageText = false;
    active.sawStreamedMessageReasoning = false;
    active.reasoningMessageOpen = false;
    return messageId;
  }

  #ensureAssistantMessage(active: ActiveTurn, value: unknown): string {
    return active.assistantMessageId ?? this.#startAssistantMessage(active, value);
  }

  #finalizeAssistantMessage(active: ActiveTurn, value: unknown): void {
    const finalText = assistantText(value);
    const finalReasoning = assistantReasoning(value);
    const failure = assistantFailure(value);
    const cacheHitRatePercent = optionalOmpCacheHitRatePercent(value);
    if (finalText === null || finalReasoning === null || failure === undefined) return;
    // A terminal abort can have the same empty content as the preceding tool call.
    active.failure = failure;
    if (
      active.assistantMessageId === null &&
      finalText === active.lastFinalizedMessageText &&
      finalReasoning === active.lastFinalizedMessageReasoning &&
      !active.sawStreamedMessageText &&
      !active.sawStreamedMessageReasoning
    ) {
      return;
    }

    this.#latestCacheHitRatePercent = cacheHitRatePercent;
    const messageId = this.#ensureAssistantMessage(active, value);
    if (!active.sawStreamedMessageReasoning && finalReasoning.length > 0) {
      active.reasoningMessageOpen = true;
      active.onEvent({ type: "reasoning.delta", messageId, delta: finalReasoning });
    }
    if (active.reasoningMessageOpen && active.failure === null) {
      active.onEvent({ type: "reasoning.completed", messageId });
    }

    if (!active.sawStreamedMessageText && finalText.length > 0) {
      active.text += finalText;
      active.onEvent({ type: "text.delta", messageId, delta: finalText });
    }

    active.assistantMessageId = null;
    active.sawStreamedMessageText = false;
    active.sawStreamedMessageReasoning = false;
    active.reasoningMessageOpen = false;
    active.lastFinalizedMessageText = finalText;
    active.lastFinalizedMessageReasoning = finalReasoning;
    active.onEvent({ type: "message.completed", messageId });
  }

  #write(value: Record<string, unknown>): Promise<void> {
    const child = this.#child;
    if (!child?.stdin.writable || this.#closed || this.#failed) {
      return Promise.reject(new Error("Omp RPC stdin is unavailable"));
    }
    return new Promise((resolve, reject) => {
      const frame = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
      child.stdin.write(frame, (error) => (error ? reject(error) : resolve()));
    });
  }

  #send(
    type: string,
    payload: Record<string, unknown>,
    id = `codexhost-${randomUUID()}`,
    onResponse?: () => void,
  ): Promise<Record<string, unknown>> {
    const child = this.#child;
    if (!child?.stdin.writable || this.#closed || this.#failed) {
      return Promise.reject(new Error("Omp RPC stdin is unavailable"));
    }
    return new Promise((resolve, reject) => {
      const pending: PendingCommand = {
        command: type,
        resolve: (response) => {
          onResponse?.();
          resolve(response);
        },
        reject,
        timeout: null,
      };
      this.#pending.set(id, pending);
      this.#armCommandTimeout(id, pending);
      const frame = Buffer.from(`${JSON.stringify({ id, type, ...payload })}\n`, "utf8");
      child.stdin.write(frame, (error) => {
        if (error) {
          if (pending.timeout) clearTimeout(pending.timeout);
          this.#pending.delete(id);
          reject(error);
        }
      });
    });
  }

  #armCommandTimeout(id: string, pending: PendingCommand): void {
    if (
      pending.timeout ||
      this.#pending.get(id) !== pending ||
      ((pending.command === "prompt" || pending.command === "compact") && this.#compactionActive)
    ) {
      return;
    }
    pending.timeout = setTimeout(() => {
      if (this.#pending.get(id) !== pending) return;
      pending.timeout = null;
      const error = new Error(`Omp RPC '${pending.command}' command timed out`);
      if (pending.command !== "prompt") {
        this.#pending.delete(id);
        pending.reject(error);
        return;
      }
      const fault = new OmpRpcFaultError("protocolError", error.message);
      void this.#terminateTimedOutPrompt(fault);
    }, this.#options.commandTimeoutMs);
  }

  async #terminateTimedOutPrompt(fault: OmpRpcFaultError): Promise<void> {
    if (this.#closed || this.#failed) return;
    this.#failed = true;
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      if (pending.timeout) clearTimeout(pending.timeout);
      pending.timeout = null;
    }
    let finalFault = fault;
    try {
      await this.close();
    } catch (error) {
      finalFault = new OmpRpcFaultError(
        "processExited",
        `Omp RPC timed-out Prompt cleanup failed: ${message(error)}`,
      );
    }
    this.#rejectAll(finalFault);
    this.#options.onFault?.(finalFault);
  }

  #closeInteraction(
    active: ActiveTurn,
    requestId: string,
    reason: "responded" | "cancelled" | "expired" | "superseded",
  ): void {
    const pending = active.interactions.get(requestId);
    if (!pending) return;
    active.interactions.delete(requestId);
    clearTimeout(pending.timeout);
    active.onEvent({ type: "interaction.closed", requestId, reason });
  }

  #closeInteractions(active: ActiveTurn, reason: "cancelled" | "superseded"): void {
    for (const id of active.interactions.keys()) this.#closeInteraction(active, id, reason);
  }

  #rejectActiveTurn(error: Error): void {
    const active = this.#activeTurn;
    if (!active) return;
    if (active.settlementRecheck) clearTimeout(active.settlementRecheck);
    if (active.cancellationTimeout) clearTimeout(active.cancellationTimeout);
    if (active.cancellationRecheck) clearTimeout(active.cancellationRecheck);
    this.#closeInteractions(active, "cancelled");
    this.#activeTurn = null;
    active.reject(error);
  }

  #rejectAll(error: Error): void {
    if (this.#compactionTimeout) clearTimeout(this.#compactionTimeout);
    this.#compactionTimeout = null;
    for (const pending of this.#pending.values()) {
      if (pending.timeout) clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.#pending.clear();
    const manual = this.#manualCompaction;
    this.#manualCompaction = null;
    manual?.reject(error);
    this.#rejectActiveTurn(error);
  }

  #fail(error: OmpRpcFaultError): void {
    if (this.#closed || this.#failed) return;
    this.#failed = true;
    this.#startupFaultResolve?.(error);
    this.#startupFaultResolve = null;
    this.#rejectAll(error);
    this.#options.onFault?.(error);
  }
}
