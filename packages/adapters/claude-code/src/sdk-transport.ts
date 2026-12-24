import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { loadClaudeSdk } from "./claude-sdk.js";
import type {
  query,
  CanUseTool,
  HookCallback,
  PermissionResult,
  PermissionUpdate,
  Query,
  SDKUserMessage,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { sanitizeDiagnosticTail } from "@codexhost/harness-adapter";
import type { HarnessAccountSnapshot, HarnessThinkingOptionId } from "@codexhost/shared-contracts";
import {
  parseClaudeSlashCommands,
  type ClaudeSlashCommand,
  type ClaudeSlashCommandSnapshot,
} from "./slash-commands.js";
import { projectClaudeAccountUsage } from "./account-usage.js";

import { resolveClaudeCodeExecutable, withNodeRuntimeOnPath } from "./command.js";
import { withCloseFailureDetail } from "./close-diagnostics.js";
import {
  mergeClaudeModelPickerOptions,
  readClaudeUserModelPicker,
  type ClaudeModelInspectionSnapshot,
} from "./model-catalog.js";
import {
  ClaudeNativeTurnAccumulator,
  parseClaudePlanLimitEvent,
  parseClaudeWorkflowAgents,
} from "./native-message.js";
import { isClaudePermissionMode, type ClaudePermissionMode } from "./permission-modes.js";
import { closeClaudeProcessGroup } from "./process-fence.js";
import {
  claudeThinkingConfiguration,
  claudeThinkingFlagSettings,
  parseClaudeThinkingOptionId,
} from "./thinking-options.js";
import {
  ClaudeUltracodeUnavailableError,
  claudeUltracodeActive,
  claudeUltracodeUnavailableReason,
} from "./ultracode.js";
import {
  ClaudeSteerMissedTurnError,
  type ClaudeApprovalRequest,
  type ClaudeApprovalSuggestionScope,
  type ClaudeAutonomousTurnHandler,
  type ClaudeIdleTurnHandler,
  type ClaudeInteractionRequest,
  type ClaudeInteractionResponse,
  type ClaudeModelInspector,
  type ClaudePlanLimitEvent,
  type ClaudeQuestion,
  type ClaudeTransportContextUsage,
  type ClaudeTransportTurnResult,
  type ClaudeTurnEvent,
  type ClaudeTurnTransport,
  type ClaudeUserContent,
} from "./transport.js";

const CLIENT_APP = "codexhost-claude-code-adapter/0.0.0";
// Claude Code hides generic SDK entrypoints from its native Session picker. Keep persisted
// CodexHost Sessions discoverable without misidentifying their transport as interactive CLI.
const SESSION_ENTRYPOINT = "codexhost-sdk";
const APPROVAL_TITLE_MAX_LENGTH = 120;
const APPROVAL_DESCRIPTION_MAX_LENGTH = 500;
const DEFAULT_ABORT_TIMEOUT_MS = 2_000;
/** Claude Code emits `queued` as soon as it reads a steer; this only bounds a missing receipt. */
const DEFAULT_STEER_QUEUED_TIMEOUT_MS = 5_000;
/** Bounds how long a task removed from `background_tasks_changed` waits for `task_notification`. */
const DEFAULT_AWAITING_TASK_NOTIFICATION_TIMEOUT_MS = 30_000;
/** Bounds the Workflow agent labels kept to name agent approvals. */
const WORKFLOW_AGENT_LABEL_LIMIT = 1_000;
const INTERRUPT_TIMEOUT_MESSAGE = "Claude SDK interrupt timed out";
/** Tools that schedule or mutate process-local cron / wakeup timers. */
const SESSION_CRON_TOOLS = new Set(["CronCreate", "CronDelete", "ScheduleWakeup"]);

class PushableInput<T> implements AsyncIterable<T> {
  #closed = false;
  #queue: T[] = [];
  #waiters: Array<(result: IteratorResult<T>) => void> = [];

  push(value: T): void {
    if (this.#closed) throw new Error("Claude SDK input is closed");
    const waiter = this.#waiters.shift();
    if (waiter) waiter({ done: false, value });
    else this.#queue.push(value);
  }

  end(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const value = this.#queue.shift();
        if (value !== undefined) return Promise.resolve({ done: false, value });
        if (this.#closed) return Promise.resolve({ done: true, value: undefined });
        return new Promise((resolve) => this.#waiters.push(resolve));
      },
    };
  }
}

interface PendingInteraction {
  /** Raised by a native agent; it stays pending across the Root Segment terminal. */
  agentScoped: boolean;
  controlRequestId: string;
  input: Record<string, unknown>;
  onAbort(): void;
  request: ClaudeInteractionRequest;
  resolve(result: PermissionResult): void;
  suggestions?: PermissionUpdate[];
  signal: AbortSignal;
  toolUseId: string;
}

interface ActiveTurn {
  accumulator: ClaudeNativeTurnAccumulator;
  onEvent(event: ClaudeTurnEvent): void;
  resolve(result: ClaudeTransportTurnResult): void;
  reject(error: unknown): void;
}

/** A native Segment that no requested Turn owns. */
interface AutonomousSegment {
  accumulator: ClaudeNativeTurnAccumulator;
  /** Events held until the Segment starts its autonomous Turn. */
  events: ClaudeTurnEvent[];
  userMessageId: string | null;
  /** The autonomous Turn has started; later events go to it as they arrive. */
  live: boolean;
}

export interface ClaudeSdkTransportOptions {
  command?: string;
  environment?: NodeJS.ProcessEnv;
  cwd: string;
  sessionId: string;
  openMode: "create" | "resume";
  model?: string;
  thinkingOptionId: HarnessThinkingOptionId;
  permissionMode: ClaudePermissionMode;
  /**
   * Native prerequisite for a later live `bypassPermissions` selection. Callers decide it with
   * `claudeBypassPermissionsAvailable()` because plain root makes Claude Code exit at startup.
   */
  allowDangerouslySkipPermissions?: boolean;
  closeTimeoutMs: number;
  abortTimeoutMs?: number;
  steerQueuedTimeoutMs?: number;
  awaitingTaskNotificationTimeoutMs?: number;
  onPermissionModeChanged(permissionMode: ClaudePermissionMode): void;
  onFault(error: unknown): void;
  onPlanLimit(planLimit: ClaudePlanLimitEvent): void;
  queryFactory?: typeof query;
}

export interface ClaudeSdkModelInspectorOptions {
  command?: string;
  environment?: NodeJS.ProcessEnv;
  cwd: string;
  closeTimeoutMs: number;
  inspectTimeoutMs?: number;
  queryFactory?: typeof query;
}

const DEFAULT_MODEL_INSPECT_TIMEOUT_MS = 60_000;

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function rejectAfter(
  milliseconds: number,
  message: string,
): { promise: Promise<never>; cancel(): void } {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(message)), milliseconds);
  });
  return {
    promise,
    cancel() {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    },
  };
}

function processExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function permissionModeFromMessage(value: unknown): ClaudePermissionMode | undefined {
  if (
    !isRecord(value) ||
    value.type !== "system" ||
    (value.subtype !== "init" && value.subtype !== "status") ||
    !("permissionMode" in value) ||
    value.permissionMode === undefined
  ) {
    return undefined;
  }
  return isClaudePermissionMode(value.permissionMode) ? value.permissionMode : undefined;
}

function parseContextUsage(value: unknown): ClaudeTransportContextUsage {
  if (!isRecord(value)) throw new Error("Claude SDK context Usage is invalid");
  const usedTokens = value.totalTokens;
  const maxTokens = value.maxTokens;
  const model = value.model;
  if (
    typeof usedTokens !== "number" ||
    !Number.isSafeInteger(usedTokens) ||
    usedTokens < 0 ||
    typeof maxTokens !== "number" ||
    !Number.isSafeInteger(maxTokens) ||
    maxTokens <= 0 ||
    typeof model !== "string" ||
    model.trim().length === 0 ||
    model.length > 256
  ) {
    throw new Error("Claude SDK context Usage contains invalid values");
  }
  return { usedTokens, maxTokens, model };
}

function parseQuestions(input: Record<string, unknown>): ClaudeQuestion[] | null {
  if (!Array.isArray(input.questions) || input.questions.length < 1 || input.questions.length > 4) {
    return null;
  }
  const questions: ClaudeQuestion[] = [];
  const questionTexts = new Set<string>();
  for (const value of input.questions) {
    if (!isRecord(value)) return null;
    const question = value.question;
    const header = value.header;
    const multiSelect = value.multiSelect;
    if (
      typeof question !== "string" ||
      question.length === 0 ||
      questionTexts.has(question) ||
      typeof header !== "string" ||
      header.length === 0 ||
      typeof multiSelect !== "boolean" ||
      !Array.isArray(value.options) ||
      value.options.length < 2 ||
      value.options.length > 4
    ) {
      return null;
    }
    const labels = new Set<string>();
    const options = [];
    for (const option of value.options) {
      if (
        !isRecord(option) ||
        typeof option.label !== "string" ||
        option.label.length === 0 ||
        labels.has(option.label) ||
        typeof option.description !== "string"
      ) {
        return null;
      }
      labels.add(option.label);
      options.push({ label: option.label, description: option.description });
    }
    questionTexts.add(question);
    questions.push({ question, header, options, multiSelect });
  }
  return questions;
}

function boundedDisplayText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 && text.length <= maxLength ? text : null;
}

const SESSION_PERMISSION_DESTINATIONS = new Set(["session", "cliArg"]);
const PERSISTENT_PERMISSION_DESTINATIONS = new Set([
  "userSettings",
  "projectSettings",
  "localSettings",
]);
const PERMISSION_BEHAVIORS = new Set(["allow", "deny", "ask"]);
const PERMISSION_MODES = new Set([
  "default",
  "acceptEdits",
  "bypassPermissions",
  "plan",
  "dontAsk",
  "auto",
]);

function permissionUpdateDestination(value: unknown): "session" | "always" | undefined {
  if (typeof value !== "string") return undefined;
  if (SESSION_PERMISSION_DESTINATIONS.has(value)) return "session";
  if (PERSISTENT_PERMISSION_DESTINATIONS.has(value)) return "always";
  return undefined;
}

function isPermissionUpdate(value: unknown): value is PermissionUpdate {
  if (!isRecord(value) || !permissionUpdateDestination(value.destination)) return false;
  if (value.type === "setMode") {
    return typeof value.mode === "string" && PERMISSION_MODES.has(value.mode);
  }
  if (value.type === "addDirectories" || value.type === "removeDirectories") {
    return (
      Array.isArray(value.directories) &&
      value.directories.every((directory) => typeof directory === "string")
    );
  }
  if (value.type === "addRules" || value.type === "replaceRules" || value.type === "removeRules") {
    return (
      typeof value.behavior === "string" &&
      PERMISSION_BEHAVIORS.has(value.behavior) &&
      Array.isArray(value.rules) &&
      value.rules.every(
        (rule) =>
          isRecord(rule) &&
          typeof rule.toolName === "string" &&
          (rule.ruleContent === undefined || typeof rule.ruleContent === "string"),
      )
    );
  }
  return false;
}

function permissionSuggestionScope(value: unknown): ClaudeApprovalSuggestionScope | undefined {
  if (!Array.isArray(value) || value.length === 0 || !value.every(isPermissionUpdate)) {
    return undefined;
  }
  return value.some(({ destination }) => permissionUpdateDestination(destination) === "always")
    ? "always"
    : "session";
}

function parseApprovalRequest(
  requestId: string,
  toolName: string,
  input: Record<string, unknown>,
  options: Parameters<CanUseTool>[2],
  agentLabel?: string,
): ClaudeApprovalRequest | null {
  const toolTitle = [options.title, options.displayName, options.description, toolName]
    .map((value) => boundedDisplayText(value, APPROVAL_TITLE_MAX_LENGTH))
    .find((value): value is string => value !== null);
  if (!toolTitle) return null;
  // Name the Workflow agent asking, since several agents may ask for the same tool at once.
  const title = agentLabel
    ? `${agentLabel}: ${toolTitle}`.slice(0, APPROVAL_TITLE_MAX_LENGTH)
    : toolTitle;
  // The SDK may send only a tool name for shell approvals. Use the actual command as the preview.
  const command =
    (toolName === "Bash" || toolName === "PowerShell") && typeof input.command === "string"
      ? input.command.trim()
      : "";
  let description = boundedDisplayText(options.description, APPROVAL_DESCRIPTION_MAX_LENGTH);
  if (command) {
    description =
      description && description !== command && description !== toolTitle
        ? `${command}\n\n${description}`
        : command;
    if (description.length > APPROVAL_DESCRIPTION_MAX_LENGTH) {
      description = `${description.slice(0, APPROVAL_DESCRIPTION_MAX_LENGTH - 1)}…`;
    }
  }
  const suggestedScope = permissionSuggestionScope(options.suggestions);
  return {
    type: "approval",
    requestId,
    title,
    ...(description && description !== title ? { description } : {}),
    ...(suggestedScope ? { suggestedScope } : {}),
  };
}

function denied(toolUseId: string, message: string): PermissionResult {
  return {
    behavior: "deny",
    message,
    toolUseID: toolUseId,
    decisionClassification: "user_reject",
  };
}

function allowed(
  toolUseId: string,
  input: Record<string, unknown>,
  suggestions?: PermissionUpdate[],
): PermissionResult {
  return {
    behavior: "allow",
    updatedInput: input,
    toolUseID: toolUseId,
    decisionClassification: suggestions ? "user_permanent" : "user_temporary",
    ...(suggestions ? { updatedPermissions: suggestions } : {}),
  };
}

function canDeliverSettlementImmediately(
  event: ClaudeTurnEvent,
  pendingEvents: readonly ClaudeTurnEvent[],
): boolean {
  if (event.type !== "subagent.settled") return false;
  // A notification without a continuation may never produce a Terminal. Deliver
  // it now unless this batch still owes the task its creation/reactivation: a
  // Subagent lifecycle, or the Tool result that moved a command to the background.
  // Otherwise Host would discard the unknown task's terminal state and later
  // replay its buffered lifecycle as running.
  return !pendingEvents.some((pending) => {
    if (pending.type === "tool.completed") {
      return event.callId !== undefined && pending.callId === event.callId;
    }
    if (
      pending.type === "workflow.started" ||
      pending.type === "workflow.updated" ||
      pending.type === "workflow.launched"
    ) {
      return (
        (event.callId !== undefined && pending.callId === event.callId) ||
        (pending.type !== "workflow.started" && pending.taskId === event.nativeSubagentId)
      );
    }
    if (
      pending.type !== "subagent.started" &&
      pending.type !== "subagent.updated" &&
      pending.type !== "subagent.completed"
    ) {
      return false;
    }
    return (
      (event.callId !== undefined && pending.callId === event.callId) ||
      pending.nativeSubagentId === event.nativeSubagentId
    );
  });
}

/**
 * Root output means Claude itself is answering, so its native Result will follow. Task frames,
 * settlements and live-task levels can arrive while no Root execution runs: an autonomous Turn
 * started on them could wait for a Result that never comes.
 */
function isRootOutput(event: ClaudeTurnEvent): boolean {
  switch (event.type) {
    case "compaction.started":
    case "compaction.completed":
    case "text.delta":
    case "reasoning.delta":
    case "reasoning.completed":
    case "narration.completed":
    case "message.completed":
    case "tool.started":
    case "tool.progress":
    case "tool.completed":
    case "subagent.started":
    case "subagent.completed":
    case "workflow.started":
    case "workflow.launched":
    case "interaction.requested":
    case "interaction.closed":
    case "usage.result":
      return true;
    case "usage.request":
    case "segment.started":
    case "subagents.live":
    case "subagent.updated":
    case "subagent.settled":
    case "subagent.transcript.changed":
    case "workflow.updated":
    case "workflow.activity":
      return false;
    default:
      // New event types must be classified above; at runtime an unknown one never starts a Turn.
      event satisfies never;
      return false;
  }
}

export class ClaudeSdkTransport implements ClaudeTurnTransport {
  readonly sessionId: string;
  readonly #children: {
    child: ChildProcessWithoutNullStreams;
    exited: Promise<void>;
    fence: "unattempted" | "unconfirmed" | "confirmed";
  }[] = [];
  readonly #abortTimeoutMs: number;
  readonly #closeTimeoutMs: number;
  readonly #command: string | undefined;
  readonly #cwd: string;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #input = new PushableInput<SDKUserMessage>();
  readonly #model: string | undefined;
  /** The Model the live Session runs; `undefined` is Claude Code's default Model. */
  #currentModel: string | undefined;
  readonly #onFault: (error: unknown) => void;
  readonly #onPermissionModeChanged: (permissionMode: ClaudePermissionMode) => void;
  readonly #onPlanLimit: (planLimit: ClaudePlanLimitEvent) => void;
  readonly #openMode: "create" | "resume";
  #permissionMode: ClaudePermissionMode;
  readonly #allowDangerouslySkipPermissions: boolean;
  readonly #queryFactory: typeof query | undefined;
  #thinkingOptionId: HarnessThinkingOptionId;
  #active: ActiveTurn | null = null;
  readonly #steerQueuedTimeoutMs: number;
  readonly #awaitingTaskNotificationTimeoutMs: number;
  #nativeSteer = false;
  /** Root tool calls of the requested Turn that have started and not yet returned a result. */
  readonly #rootToolCalls = new Set<string>();
  readonly #pendingSteers = new Map<
    string,
    {
      resolve(): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout> | undefined;
    }
  >();
  /** Written steers Claude has not yet drained into a native turn, by message ID. */
  readonly #steerTakeovers = new Map<string, (started: boolean) => void>();
  #autonomous: AutonomousSegment | null = null;
  #autonomousTurnHandler: ClaudeAutonomousTurnHandler | null = null;
  #idleHandler: ClaudeIdleTurnHandler | null = null;
  #threadEventHandler: ((event: ClaudeTurnEvent) => void) | null = null;
  #idleLive = false;
  #idleAccumulator: ClaudeNativeTurnAccumulator | null = null;
  readonly #subagentIdsByName = new Map<string, string>();
  readonly #interactions = new Map<string, PendingInteraction>();
  readonly #controlRequestIds = new Set<string>();
  readonly #workflowAgentLabels = new Map<string, string>();
  #closing = false;
  #closePromise: Promise<void> | null = null;
  #backgroundStop: Promise<void> | null = null;
  #consumeTask: Promise<void> | null = null;
  #stderrTail = "";
  #interactionOrdinal = 0;
  #provider: string | undefined;
  #query: Query | null = null;
  #slashCommands: ClaudeSlashCommand[] | null = null;
  #skillNames: ReadonlySet<string> = new Set();
  #started = false;
  #backgroundTasks = new Set<string>();
  /** Tasks that left the live roster before their terminal `task_notification`, keyed to expiry timestamp. */
  #awaitingTaskNotifications = new Map<string, number>();
  /** Authoritative count of process-local session crons/wakeups from the latest Stop hook. */
  #sessionCronCount = 0;
  /** True after a session cron tool call until a Stop hook reports `session_crons`. */
  #sessionCronsUnknown = false;

  constructor(options: ClaudeSdkTransportOptions) {
    this.sessionId = options.sessionId;
    this.#cwd = options.cwd;
    this.#abortTimeoutMs = options.abortTimeoutMs ?? DEFAULT_ABORT_TIMEOUT_MS;
    this.#steerQueuedTimeoutMs = options.steerQueuedTimeoutMs ?? DEFAULT_STEER_QUEUED_TIMEOUT_MS;
    this.#awaitingTaskNotificationTimeoutMs =
      options.awaitingTaskNotificationTimeoutMs ?? DEFAULT_AWAITING_TASK_NOTIFICATION_TIMEOUT_MS;
    this.#closeTimeoutMs = options.closeTimeoutMs;
    this.#command = options.command;
    this.#environment = options.environment ?? process.env;
    this.#model = options.model;
    this.#currentModel = options.model;
    this.#onFault = options.onFault;
    this.#onPermissionModeChanged = options.onPermissionModeChanged;
    this.#onPlanLimit = options.onPlanLimit;
    this.#openMode = options.openMode;
    this.#permissionMode = options.permissionMode;
    this.#allowDangerouslySkipPermissions = options.allowDangerouslySkipPermissions ?? false;
    this.#queryFactory = options.queryFactory;
    this.#thinkingOptionId = parseClaudeThinkingOptionId(options.thinkingOptionId);
  }

  setAutonomousTurnHandler(handler: ClaudeAutonomousTurnHandler): void {
    this.#autonomousTurnHandler = handler;
  }

  setIdleTurnHandler(handler: ClaudeIdleTurnHandler | null): void {
    this.#idleHandler = handler;
  }

  setThreadEventHandler(handler: ((event: ClaudeTurnEvent) => void) | null): void {
    this.#threadEventHandler = handler;
  }

  setIdleLive(live: boolean): void {
    this.#idleLive = live;
    if (live) return;
    this.#idleAccumulator = null;
    // The held Host Turn is over; agent approvals have no Turn left to answer them.
    if (!this.#active) this.#closeInteractions("all", "cancelled");
  }

  async start(): Promise<void> {
    if (this.#closing) throw new Error("Claude SDK transport is closing");
    if (this.#started) return;
    const executable = resolveClaudeCodeExecutable({
      ...(this.#command ? { command: this.#command } : {}),
      environment: this.#environment,
    });
    const thinking = claudeThinkingConfiguration(this.#thinkingOptionId);
    const entrypoint =
      this.#environment.CODEXHOST_CLAUDE_CODE_ENTRYPOINT === "cli" ? "cli" : SESSION_ENTRYPOINT;
    const queryFactory = this.#queryFactory ?? (await loadClaudeSdk()).query;
    if (this.#closing) throw new Error("Claude SDK transport is closing");
    if (this.#started) return;
    const activeQuery = queryFactory({
      prompt: this.#input,
      options: {
        cwd: this.#cwd,
        ...(this.#openMode === "resume"
          ? { resume: this.sessionId }
          : { sessionId: this.sessionId }),
        ...(this.#model ? { model: this.#model } : {}),
        // Adaptive Thinking is redacted by default: the API streams `thinking_delta`
        // frames carrying only token estimates and empty text, so no Reasoning Item
        // would ever start. Summarized display is the official channel for readable
        // Thinking and is what Claude Code's own TUI renders. The SDK passes this as
        // `--thinking adaptive`, which only turns Thinking on: Claude Code sends adaptive
        // Thinking to Models that support it and a token budget to the rest. The caller
        // fits the effort to the Model's catalog levels.
        thinking: thinking.enabled
          ? { type: "adaptive", display: "summarized" }
          : { type: "disabled" },
        ...(thinking.effort ? { effort: thinking.effort } : {}),
        pathToClaudeCodeExecutable: executable,
        // Omitted settingSources loads user, project and local settings like the
        // Claude Code CLI, so project CLAUDE.md and .claude/skills apply.
        // The SDK sends an empty system prompt when this option is omitted; the
        // Claude Code preset keeps the default prompt consistent with the CLI.
        systemPrompt: { type: "preset", preset: "claude_code" },
        permissionMode: this.#permissionMode,
        ...(this.#allowDangerouslySkipPermissions ? { allowDangerouslySkipPermissions: true } : {}),
        canUseTool: (toolName, input, options) => this.#canUseTool(toolName, input, options),
        hooks: { Stop: [{ hooks: [this.#observeStopHook] }] },
        persistSession: true,
        includePartialMessages: true,
        forwardSubagentText: true,
        env: withNodeRuntimeOnPath({
          // Non-interactive Claude Code omits TaskCreate/TaskGet/TaskList/TaskUpdate unless
          // asked; they feed the Codex plan panel. A user-set value wins. CLAUDE_CODE_ENABLE_TASKS
          // stays unset because it hides these tools again.
          CLAUDE_CODE_ENABLE_TODO_TOOLS: "1",
          ...this.#environment,
          CLAUDE_CODE_ENTRYPOINT: entrypoint,
          CLAUDE_AGENT_SDK_CLIENT_APP: CLIENT_APP,
        }),
        spawnClaudeCodeProcess: (options) => this.#spawn(options),
      },
    });
    this.#query = activeQuery;
    try {
      const initialization = await activeQuery.initializationResult();
      this.#slashCommands = parseClaudeSlashCommands(
        (initialization as { commands?: unknown }).commands,
      );
      this.#provider = (await activeQuery.accountInfo().catch(() => undefined))?.apiProvider;
      if (thinking.ultracode) {
        // Ultracode is a session-scoped flag setting. It must be confirmed before the first
        // message: Claude Code accepts the request even when the Session cannot honor it.
        await activeQuery.applyFlagSettings(claudeThinkingFlagSettings(thinking, null));
        await this.#verifyUltracode(activeQuery);
      }
    } catch (error) {
      if (!this.#closing) {
        activeQuery.close();
        this.#query = null;
      }
      throw error;
    }
    if (this.#closing) throw new Error("Claude SDK transport is closing");
    this.#started = true;
    this.#consumeTask = this.#consume(activeQuery);
  }

  slashCommands(): ClaudeSlashCommandSnapshot | null {
    if (!this.#started || this.#slashCommands === null) return null;
    return { commands: this.#slashCommands, skillNames: this.#skillNames };
  }

  supportsNativeSteer(): boolean {
    return this.#nativeSteer;
  }

  /**
   * `priority: "next"` joins after the current tool call, and a tool result is always followed by
   * another model request. So a steer written while a root tool call runs folds into this Turn;
   * one written while Claude streams its final text may instead run as the next Turn.
   *
   * A held Turn's continuation steers as well: while its idle stream is live, the pushed input
   * runs as that Turn's next Segment, and the background work the Turn waits on keeps running.
   */
  canSteerActiveTurn(): boolean {
    if (!this.#nativeSteer) return false;
    if (this.#active !== null) return this.#rootToolCalls.size > 0;
    return this.#idleLive && this.#idleHandler !== null;
  }

  #observeRootToolCalls(message: unknown): void {
    if (!isRecord(message) || message.parent_tool_use_id != null) return;
    if (message.type !== "assistant" && message.type !== "user") return;
    const body = message.message;
    if (!isRecord(body) || !Array.isArray(body.content)) return;
    for (const block of body.content) {
      if (!isRecord(block)) continue;
      if (
        message.type === "assistant" &&
        block.type === "tool_use" &&
        typeof block.id === "string"
      ) {
        this.#rootToolCalls.add(block.id);
      } else if (
        message.type === "user" &&
        block.type === "tool_result" &&
        typeof block.tool_use_id === "string"
      ) {
        this.#rootToolCalls.delete(block.tool_use_id);
      }
    }
  }

  #observeNativeCapabilities(message: unknown): void {
    if (!isRecord(message) || message.type !== "system" || message.subtype !== "init") return;
    this.#nativeSteer =
      Array.isArray(message.capabilities) && message.capabilities.includes("msg_lifecycle_v1");
  }

  #observeSlashCommands(message: unknown): void {
    if (!isRecord(message) || message.type !== "system") return;
    if (message.subtype === "init" && Array.isArray(message.skills)) {
      this.#skillNames = new Set(
        message.skills.filter((name): name is string => typeof name === "string"),
      );
    } else if (message.subtype === "commands_changed") {
      this.#slashCommands = parseClaudeSlashCommands(message.commands);
    }
  }

  async getContextUsage(
    detail: "summary" | "full" = "full",
  ): Promise<ClaudeTransportContextUsage | null> {
    const activeQuery = this.#closing ? null : this.#query;
    if (!this.#started || !activeQuery) return null;
    return parseContextUsage(await activeQuery.getContextUsage({ detail }));
  }

  getPermissionMode(): ClaudePermissionMode {
    if (this.#closing || !this.#started || !this.#query)
      throw new Error("Claude SDK transport is not started");
    return this.#permissionMode;
  }

  async setModel(
    model?: string,
    thinkingOptionId: HarnessThinkingOptionId = this.#thinkingOptionId,
  ): Promise<void> {
    const activeQuery = this.#closing ? null : this.#query;
    if (!this.#started || !activeQuery) throw new Error("Claude SDK transport is not started");
    const id = parseClaudeThinkingOptionId(thinkingOptionId);
    const previous = claudeThinkingConfiguration(this.#thinkingOptionId);
    const thinking = claudeThinkingConfiguration(id);
    const previousModel = this.#currentModel;
    await activeQuery.setModel(model);
    if (id !== this.#thinkingOptionId && !thinking.ultracode) {
      try {
        await activeQuery.applyFlagSettings(claudeThinkingFlagSettings(thinking, previous));
      } catch (error) {
        await this.#restoreOrFault(() => activeQuery.setModel(previousModel));
        throw error;
      }
    }
    if (thinking.ultracode) {
      try {
        await activeQuery.applyFlagSettings(claudeThinkingFlagSettings(thinking, thinking));
        await this.#verifyUltracode(activeQuery);
      } catch (error) {
        // The Model it cannot run on is rejected; restore the previous Model and Thinking.
        await this.#restoreOrFault(async () => {
          await activeQuery.setModel(previousModel);
          await activeQuery.applyFlagSettings(claudeThinkingFlagSettings(previous, thinking));
          // A write Claude Code accepts may still not take effect; confirm the restored state.
          await (previous.ultracode
            ? this.#verifyUltracode(activeQuery)
            : this.#verifyUltracodeOff(activeQuery));
        });
        throw error;
      }
    }
    this.#currentModel = model;
    this.#thinkingOptionId = id;
  }

  async setThinkingOption(thinkingOptionId: HarnessThinkingOptionId): Promise<void> {
    const activeQuery = this.#closing ? null : this.#query;
    if (!this.#started || !activeQuery) throw new Error("Claude SDK transport is not started");
    const id = parseClaudeThinkingOptionId(thinkingOptionId);
    const previous = claudeThinkingConfiguration(this.#thinkingOptionId);
    const thinking = claudeThinkingConfiguration(id);
    await activeQuery.applyFlagSettings(claudeThinkingFlagSettings(thinking, previous));
    if (thinking.ultracode) {
      try {
        await this.#verifyUltracode(activeQuery);
      } catch (error) {
        // Restore the confirmed selection, including clearing the requested Ultracode flag.
        await this.#restoreOrFault(async () => {
          await activeQuery.applyFlagSettings(claudeThinkingFlagSettings(previous, thinking));
          await (previous.ultracode
            ? this.#verifyUltracode(activeQuery)
            : this.#verifyUltracodeOff(activeQuery));
        });
        throw error;
      }
    }
    this.#thinkingOptionId = id;
  }

  /** A failed restore leaves the native Model or Thinking state unknown; stop the Session. */
  async #restoreOrFault(restore: () => Promise<void>): Promise<void> {
    try {
      await restore();
    } catch (error) {
      this.#onFault(error);
    }
  }

  /**
   * Claude Code accepts an Ultracode request even when the Session cannot honor it, so the
   * effective state is read back from the native Session settings. Fails closed.
   */
  async #verifyUltracode(activeQuery: Query): Promise<void> {
    const reason = claudeUltracodeUnavailableReason(
      await this.#readSettings(activeQuery),
      this.#environment,
    );
    if (reason) throw new ClaudeUltracodeUnavailableError(reason);
  }

  /** Confirms a restored selection without Ultracode left it off. */
  async #verifyUltracodeOff(activeQuery: Query): Promise<void> {
    if (claudeUltracodeActive(await this.#readSettings(activeQuery))) {
      throw new Error("Claude Code kept Ultracode on after it was cleared");
    }
  }

  async #readSettings(activeQuery: Query): Promise<unknown> {
    // `getSettings` is a native control request the SDK implements without a public type.
    const getSettings = (activeQuery as unknown as { getSettings?: () => Promise<unknown> })
      .getSettings;
    try {
      if (typeof getSettings !== "function") throw new Error("Claude SDK cannot read settings");
      return await getSettings.call(activeQuery);
    } catch {
      throw new ClaudeUltracodeUnavailableError("unverifiable");
    }
  }

  async setPermissionMode(permissionMode: ClaudePermissionMode): Promise<void> {
    const activeQuery = this.#closing ? null : this.#query;
    if (!this.#started || !activeQuery) throw new Error("Claude SDK transport is not started");
    await activeQuery.setPermissionMode(permissionMode);
    this.#permissionMode = permissionMode;
  }

  compact(
    userMessageId: string,
    customInstructions: string | undefined,
    onEvent: (event: ClaudeTurnEvent) => void,
  ): Promise<ClaudeTransportTurnResult> {
    return this.runTurn(
      customInstructions ? `/compact ${customInstructions}` : "/compact",
      userMessageId,
      onEvent,
    );
  }

  init(
    userMessageId: string,
    onEvent: (event: ClaudeTurnEvent) => void,
  ): Promise<ClaudeTransportTurnResult> {
    return this.runTurn("/init", userMessageId, onEvent);
  }

  recap(
    userMessageId: string,
    onEvent: (event: ClaudeTurnEvent) => void,
  ): Promise<ClaudeTransportTurnResult> {
    return this.runTurn("/recap", userMessageId, onEvent);
  }

  runTurn(
    content: ClaudeUserContent,
    userMessageId: string,
    onEvent: (event: ClaudeTurnEvent) => void,
  ): Promise<ClaudeTransportTurnResult> {
    if (this.#closing || !this.#started || !this.#query) {
      return Promise.reject(new Error("Claude SDK transport is not started"));
    }
    if (this.#active || this.#autonomous?.live) {
      return Promise.reject(new Error("Claude SDK transport is busy"));
    }
    // A Segment without Root output has no Turn yet. Transfer its accumulator and held
    // events to the requested Turn. A thinking delta is Root output, just like text.
    const takeover = this.#autonomous;
    const unclaimed = takeover?.events ?? [];
    this.#autonomous = null;
    const promise = new Promise<ClaudeTransportTurnResult>((resolve, reject) => {
      this.#rootToolCalls.clear();
      this.#active = {
        accumulator: takeover?.accumulator ?? this.#newAccumulator(),
        onEvent,
        resolve,
        reject,
      };
    });
    for (const event of unclaimed) onEvent(event);
    this.#input.push({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      session_id: this.sessionId,
      uuid: userMessageId as `${string}-${string}-${string}-${string}-${string}`,
      origin: { kind: "human" },
    });
    return promise;
  }

  /**
   * Claude accepts the input with `queued`; Claude Code 2.1.280 then emits `started` after the
   * current tool call, when `priority: "next"` joins the running Turn. Waiting for `started` would
   * hold the caller for a whole tool call.
   *
   * Once written, the input cannot be recalled: Claude delivers it in this Turn or runs it next.
   * The Turn ending first therefore does not reject it, and a missing `queued` receipt resolves
   * after a bounded wait so callers that serialize requests are never held indefinitely.
   */
  steer(
    content: ClaudeUserContent,
    messageId: string,
    onTakeover?: (started: boolean) => void,
  ): Promise<void> {
    if (this.#closing || !this.#started || !this.#query || !this.canSteerActiveTurn()) {
      return Promise.reject(new ClaudeSteerMissedTurnError());
    }
    const promise = new Promise<void>((resolve, reject) => {
      this.#pendingSteers.set(messageId, { resolve, reject, timer: undefined });
    });
    try {
      this.#input.push({
        type: "user",
        message: { role: "user", content },
        parent_tool_use_id: null,
        session_id: this.sessionId,
        uuid: messageId as `${string}-${string}-${string}-${string}-${string}`,
        origin: { kind: "human" },
        priority: "next",
      });
    } catch {
      this.#pendingSteers.delete(messageId);
      return Promise.reject(new ClaudeSteerMissedTurnError());
    }
    if (onTakeover) this.#steerTakeovers.set(messageId, onTakeover);
    const pending = this.#pendingSteers.get(messageId);
    if (pending) {
      pending.timer = setTimeout(() => {
        // Without a `queued` receipt there is no evidence Claude will report this steer's fate.
        this.#acceptSteer(messageId);
        this.#takeOverSteer(messageId, false);
      }, this.#steerQueuedTimeoutMs);
      pending.timer.unref?.();
    }
    return promise;
  }

  #acceptSteer(messageId: string): void {
    const pending = this.#pendingSteers.get(messageId);
    if (!pending) return;
    this.#pendingSteers.delete(messageId);
    clearTimeout(pending.timer);
    pending.resolve();
  }

  #takeOverSteer(messageId: string, started: boolean): void {
    const onTakeover = this.#steerTakeovers.get(messageId);
    if (!onTakeover) return;
    this.#steerTakeovers.delete(messageId);
    onTakeover(started);
  }

  respondToInteraction(response: ClaudeInteractionResponse): Promise<void> {
    const pending = this.#interactions.get(response.requestId);
    if (!pending) {
      return Promise.reject(new Error("Claude SDK Interaction is not pending"));
    }
    if (response.type === "approval") {
      if (pending.request.type !== "approval" && pending.request.type !== "planApproval") {
        return Promise.reject(new Error("Claude SDK Interaction response type does not match"));
      }
      let result: PermissionResult;
      if (response.decision === "deny") {
        result = denied(
          pending.toolUseId,
          pending.request.type === "planApproval"
            ? "User chose to stay in plan mode. Do not begin implementation."
            : "User denied the Tool request",
        );
      } else if (response.decision === "allowOnce") {
        if (pending.request.type === "planApproval" && !pending.request.plan) {
          return Promise.reject(new Error("Claude SDK plan text is unavailable for approval"));
        }
        result = allowed(pending.toolUseId, pending.input);
      } else {
        const requestedScope = response.decision === "allowForSession" ? "session" : "always";
        if (
          pending.request.type !== "approval" ||
          pending.request.suggestedScope !== requestedScope ||
          !pending.suggestions
        ) {
          return Promise.reject(new Error("Claude SDK Approval scope is not pending"));
        }
        result = allowed(pending.toolUseId, pending.input, pending.suggestions);
      }
      this.#settleInteraction(pending, result, "responded");
      return Promise.resolve();
    }
    if (pending.request.type !== "question") {
      return Promise.reject(new Error("Claude SDK Interaction response type does not match"));
    }
    if ("cancelled" in response) {
      this.#settleInteraction(
        pending,
        denied(pending.toolUseId, "User cancelled the Question"),
        "cancelled",
      );
      return Promise.resolve();
    }
    const questionTexts = new Set(pending.request.questions.map(({ question }) => question));
    const answerEntries = Object.entries(response.answers);
    if (
      answerEntries.length !== questionTexts.size ||
      answerEntries.some(
        ([question, answer]) => !questionTexts.has(question) || answer.length === 0,
      )
    ) {
      return Promise.reject(new Error("Claude SDK Question answers do not match the request"));
    }
    this.#settleInteraction(
      pending,
      {
        behavior: "allow",
        updatedInput: { ...pending.input, answers: { ...response.answers } },
        toolUseID: pending.toolUseId,
        decisionClassification: "user_temporary",
      },
      "responded",
    );
    return Promise.resolve();
  }

  async abort(): Promise<void> {
    const accumulator =
      this.#active?.accumulator ?? (this.#autonomous?.live ? this.#autonomous.accumulator : null);
    const activeQuery = this.#closing ? null : this.#query;
    if (!accumulator || !activeQuery) throw new Error("Claude SDK transport has no active Turn");
    accumulator.requestCancel();
    try {
      await this.#stopRequest(activeQuery.interrupt(), INTERRUPT_TIMEOUT_MESSAGE);
    } catch (error) {
      await this.close();
      throw error instanceof Error ? error : new Error(INTERRUPT_TIMEOUT_MESSAGE);
    }
  }

  async abortContinuation(): Promise<void> {
    if (this.#active) return this.abort();
    const activeQuery = this.#closing ? null : this.#query;
    if (!activeQuery) throw new Error("Claude SDK transport is not running");
    // A steer takeover can interrupt on its first idle frame, before consume creates the accumulator.
    const idle = (this.#idleAccumulator ??= this.#newAccumulator());
    idle.requestCancel();
    try {
      await this.#stopRequest(activeQuery.interrupt(), INTERRUPT_TIMEOUT_MESSAGE);
    } catch (error) {
      await this.close();
      throw error instanceof Error ? error : new Error(INTERRUPT_TIMEOUT_MESSAGE);
    }
  }

  /** A user stop must answer: native stop requests share the abort timeout. */
  async #stopRequest(request: Promise<unknown>, timeoutMessage: string): Promise<void> {
    const timeout = rejectAfter(this.#abortTimeoutMs, timeoutMessage);
    try {
      await Promise.race([request, timeout.promise]);
    } finally {
      timeout.cancel();
    }
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    const attempt = Promise.resolve().then(() => this.#close());
    this.#closePromise = attempt;
    void attempt.catch(() => {
      // Retire only the attempt, never reopen admission to this Transport.
      if (this.#closePromise === attempt) this.#closePromise = null;
    });
    return attempt;
  }

  #canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    options: Parameters<CanUseTool>[2],
  ): Promise<PermissionResult> {
    const agentId =
      typeof options.agentID === "string" && options.agentID.length > 0
        ? options.agentID
        : undefined;
    const sink = this.#interactionSink(agentId === undefined);
    const validToolName = boundedDisplayText(toolName, APPROVAL_TITLE_MAX_LENGTH);
    if (
      this.#closing ||
      !sink ||
      !validToolName ||
      typeof options.requestId !== "string" ||
      options.requestId.length === 0 ||
      typeof options.toolUseID !== "string" ||
      options.toolUseID.length === 0 ||
      options.signal.aborted ||
      this.#controlRequestIds.has(options.requestId)
    ) {
      return Promise.resolve(
        denied(options.toolUseID, "Claude Tool permission request is invalid"),
      );
    }

    this.#interactionOrdinal += 1;
    const requestId = `claude-${toolName === "AskUserQuestion" ? "question" : "approval"}-${this.#interactionOrdinal}`;
    let request: ClaudeInteractionRequest | null;
    if (toolName === "AskUserQuestion") {
      const questions = parseQuestions(input);
      request = questions ? { type: "question", requestId, questions } : null;
    } else if (toolName === "ExitPlanMode") {
      request = {
        type: "planApproval",
        requestId,
        plan: typeof input.plan === "string" && input.plan.trim().length > 0 ? input.plan : null,
      };
    } else {
      request = parseApprovalRequest(
        requestId,
        toolName,
        input,
        options,
        agentId ? this.#workflowAgentLabels.get(agentId) : undefined,
      );
    }
    if (!request) {
      return Promise.resolve(
        denied(options.toolUseID, "Claude Tool permission request is invalid"),
      );
    }

    return new Promise<PermissionResult>((resolve) => {
      const pending: PendingInteraction = {
        agentScoped: agentId !== undefined,
        controlRequestId: options.requestId,
        input,
        request,
        resolve,
        signal: options.signal,
        ...(request.type === "approval" && request.suggestedScope && options.suggestions
          ? { suggestions: options.suggestions }
          : {}),
        toolUseId: options.toolUseID,
        onAbort: () => {
          this.#settleInteraction(
            pending,
            denied(
              pending.toolUseId,
              pending.request.type === "question"
                ? "Claude Question was interrupted"
                : "Claude Tool approval was interrupted",
            ),
            "cancelled",
          );
        },
      };
      this.#interactions.set(request.requestId, pending);
      this.#controlRequestIds.add(options.requestId);
      options.signal.addEventListener("abort", pending.onAbort, { once: true });
      sink({
        type: "interaction.requested",
        request,
        ...(pending.agentScoped ? { agentScoped: true } : {}),
      });
    });
  }

  /**
   * Where Interaction lifecycle events go: the active Turn, the held Turn's idle Segments, or
   * the autonomous Segment's Turn. A Root request on a pending autonomous Segment starts that
   * Turn once the request is accepted; without any owning Turn there is nothing that can answer.
   */
  #interactionSink(allowStartAutonomous = false): ((event: ClaudeTurnEvent) => void) | null {
    const active = this.#active;
    if (active) return (event) => active.onEvent(event);
    const idle = this.#idleHandler;
    if (this.#idleLive && idle) return (event) => idle.onEvent(event);
    const autonomous = this.#autonomous;
    const autonomousHandler = this.#autonomousTurnHandler;
    if (autonomous && autonomousHandler && (autonomous.live || allowStartAutonomous)) {
      return (event) => {
        if (!autonomous.live) this.#startAutonomousTurn(autonomous, autonomousHandler);
        autonomousHandler.onEvent(event);
      };
    }
    return null;
  }

  #settleInteraction(
    pending: PendingInteraction,
    result: PermissionResult,
    reason: "responded" | "cancelled" | "superseded",
  ): void {
    if (!this.#interactions.delete(pending.request.requestId)) return;
    this.#controlRequestIds.delete(pending.controlRequestId);
    pending.signal.removeEventListener("abort", pending.onAbort);
    this.#interactionSink()?.({
      type: "interaction.closed",
      requestId: pending.request.requestId,
      reason,
    });
    pending.resolve(result);
  }

  /** A Root terminal settles Root requests; agent requests stay while their agent runs. */
  #closeInteractions(scope: "root" | "all", reason: "cancelled" | "superseded"): void {
    for (const pending of [...this.#interactions.values()]) {
      if (scope === "root" && pending.agentScoped) continue;
      this.#settleInteraction(
        pending,
        denied(
          pending.toolUseId,
          pending.request.type === "question"
            ? "Claude Question is no longer pending"
            : "Claude Tool approval is no longer pending",
        ),
        reason,
      );
    }
  }

  async #close(): Promise<void> {
    const failures: unknown[] = [];
    // One budget for the whole Windows shutdown: taskkill, the exit wait, and the drain each used
    // a full timeout before, so a stuck release could outlast the Host's 60s close budget and
    // block the Thread. Unix keeps its per-stage timeouts.
    const deadline = process.platform === "win32" ? Date.now() + this.#closeTimeoutMs : null;
    const stageTimeoutMs = (): number =>
      deadline === null ? this.#closeTimeoutMs : Math.max(1, deadline - Date.now());
    // Background stop may legitimately never report a terminal state, and its outcome is superseded
    // by the process-tree kill anyway. Under the shared Windows budget it must not consume the time
    // taskkill, the exit wait, and the drain still need.
    const backgroundStopBudgetMs = (): number =>
      deadline === null
        ? this.#closeTimeoutMs
        : Math.min(5_000, Math.max(1, Math.floor(this.#closeTimeoutMs / 4)));
    this.#rejectPendingSteers();
    this.#closeInteractions("all", "cancelled");
    const hasOwnedProcess = this.#children.some(({ child }) => child.pid !== undefined);
    if (this.#backgroundTasks.size > 0) {
      // A timeout does not cancel the outstanding native request.
      const timeout = rejectAfter(backgroundStopBudgetMs(), "Claude background tasks did not stop");
      try {
        await Promise.race([
          (this.#backgroundStop ??= this.#stopBackgroundTasks()),
          timeout.promise,
        ]);
      } catch (error) {
        // Confirmed process-tree shutdown supersedes a missing task terminal. Without
        // an owned process, closing the SDK stream alone cannot prove the task stopped.
        if (!hasOwnedProcess) failures.push(error);
      } finally {
        timeout.cancel();
      }
    }
    const stopOwnedProcesses = async (): Promise<void> => {
      const stopped = await Promise.allSettled(
        this.#children.map(async (owned) => {
          // Do not signal a previously confirmed group again: its PID may have been reused.
          if (owned.fence === "confirmed") return;
          const retry = owned.fence === "unconfirmed";
          owned.fence = "unconfirmed";
          await closeClaudeProcessGroup(owned.child, stageTimeoutMs(), retry, owned.exited);
          owned.fence = "confirmed";
        }),
      );
      for (const result of stopped) if (result.status === "rejected") failures.push(result.reason);
    };
    // taskkill needs a living root to enumerate the Windows tree. Unix groups remain addressable
    // after their root exits, so let the SDK initiate its native cleanup first there.
    if (process.platform === "win32") await stopOwnedProcesses();
    this.#input.end();
    try {
      this.#query?.close();
      this.#query = null;
    } catch (error) {
      failures.push(error);
    }
    if (process.platform !== "win32") await stopOwnedProcesses();
    const exitTimeout = rejectAfter(stageTimeoutMs(), "Claude SDK process did not exit");
    try {
      await Promise.race([
        Promise.all(this.#children.map(({ exited }) => exited)),
        exitTimeout.promise,
      ]);
    } catch (error) {
      failures.push(error);
    } finally {
      exitTimeout.cancel();
    }
    const drainTimeout = rejectAfter(stageTimeoutMs(), "Claude SDK output did not drain");
    try {
      await Promise.race([
        this.#consumeTask?.catch(() => undefined) ?? Promise.resolve(),
        drainTimeout.promise,
      ]);
    } catch (error) {
      failures.push(error);
    } finally {
      drainTimeout.cancel();
    }
    const active = this.#active;
    this.#rootToolCalls.clear();
    this.#active = null;
    this.#autonomous = null;
    this.#idleAccumulator = null;
    this.#idleLive = false;
    active?.reject(new Error("Claude SDK transport closed"));
    if (!hasOwnedProcess && this.#backgroundTasks.size > 0 && failures.length === 0)
      failures.push(new Error("Claude background tasks remain active"));
    if (failures.length > 0)
      throw new AggregateError(
        failures,
        // Keep what the Host diagnostic and existing callers match on, and add the first concrete
        // reason: a bare summary left every failed release looking identical in the logs.
        withCloseFailureDetail("Claude SDK shutdown could not be confirmed", failures),
      );
    this.#backgroundTasks.clear();
    this.#awaitingTaskNotifications.clear();
    this.#sessionCronCount = 0;
    this.#sessionCronsUnknown = false;
  }

  #pruneExpiredAwaitingTaskNotifications(now = Date.now()): void {
    for (const [id, expiresAtMs] of this.#awaitingTaskNotifications) {
      if (expiresAtMs <= now) this.#awaitingTaskNotifications.delete(id);
    }
  }

  hasBackgroundTasks(): boolean {
    this.#pruneExpiredAwaitingTaskNotifications();
    return (
      this.#backgroundTasks.size > 0 ||
      this.#awaitingTaskNotifications.size > 0 ||
      this.#sessionCronCount > 0 ||
      this.#sessionCronsUnknown
    );
  }

  /** The native `task_notification` that follows reports the stopped task. */
  async stopBackgroundTask(taskId: string): Promise<void> {
    if (this.#closing || !this.#query) throw new Error("Claude SDK transport is not running");
    await this.#stopRequest(this.#query.stopTask(taskId), "Claude background task stop timed out");
  }

  async stopTasks(taskIds: readonly string[]): Promise<void> {
    const activeQuery = this.#closing ? null : this.#query;
    if (!activeQuery) throw new Error("Claude SDK transport is not running");
    const ids = [...new Set(taskIds)];
    await Promise.all(
      ids.map(async (taskId) => {
        try {
          await this.#stopRequest(
            activeQuery.stopTask(taskId),
            "Claude background task stop timed out",
          );
        } catch (error) {
          // The task ended before the stop arrived.
          if (this.#backgroundTasks.has(taskId)) throw error;
        }
      }),
    );
    // A control receipt alone is not a task terminal; wait until Claude Code reports each stop.
    const deadline = Date.now() + this.#abortTimeoutMs;
    while (ids.some((taskId) => this.#backgroundTasks.has(taskId))) {
      if (Date.now() >= deadline || this.#query !== activeQuery) {
        throw new Error("Claude background task stop was not confirmed");
      }
      await delay(10);
    }
  }

  async #stopBackgroundTasks(): Promise<void> {
    const requested = new Set<string>();
    const deadline = Date.now() + this.#closeTimeoutMs;
    while (this.#backgroundTasks.size > 0) {
      if (Date.now() >= deadline || !this.#query)
        throw new Error("Claude background tasks remain active");
      for (const id of this.#backgroundTasks) {
        if (requested.has(id)) continue;
        requested.add(id);
        await this.#query.stopTask(id);
      }
      // A control receipt alone is not a task terminal; consume its native stopped notification.
      if (this.#backgroundTasks.size > 0) await delay(10);
    }
  }

  #rejectPendingSteers(): void {
    for (const messageId of [...this.#steerTakeovers.keys()]) {
      this.#takeOverSteer(messageId, false);
    }
    const pending = [...this.#pendingSteers.values()];
    this.#pendingSteers.clear();
    // Written input may still be delivered. Only pre-write failures are ClaudeSteerMissedTurnError.
    const error = new Error("Claude Code steer receipt was lost after input was written");
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  /**
   * `queued` is Claude's acceptance of this message into the running Session. `started` is its
   * drain into a native turn, folded into the running one or run as the next; a terminal state
   * without `started` means no native turn takes it over.
   */
  #observeSteer(message: unknown): void {
    if (
      (this.#pendingSteers.size === 0 && this.#steerTakeovers.size === 0) ||
      !isRecord(message) ||
      message.type !== "command_lifecycle"
    ) {
      return;
    }
    if (typeof message.command_uuid !== "string" || message.command_uuid.length === 0) return;
    if (message.state === "queued") {
      this.#acceptSteer(message.command_uuid);
      return;
    }
    if (
      ["started", "completed", "cancelled", "discarded", "refused"].includes(String(message.state))
    ) {
      this.#takeOverSteer(message.command_uuid, message.state === "started");
    }
  }

  /** Observation-only Stop hook: reads authoritative background task and session cron state without altering turn control. */
  readonly #observeStopHook: HookCallback = async (input) => {
    if (this.#closing || input.hook_event_name !== "Stop") return {};
    if (Array.isArray(input.session_crons)) {
      this.#sessionCronCount = input.session_crons.length;
      this.#sessionCronsUnknown = false;
    }
    if (Array.isArray(input.background_tasks) && input.background_tasks.length === 0) {
      this.#awaitingTaskNotifications.clear();
    }
    return {};
  };

  #observeSessionCrons(message: unknown): void {
    if (!isRecord(message)) return;
    if (
      message.type === "assistant" &&
      isRecord(message.message) &&
      Array.isArray(message.message.content)
    ) {
      for (const block of message.message.content) {
        if (
          isRecord(block) &&
          block.type === "tool_use" &&
          typeof block.name === "string" &&
          SESSION_CRON_TOOLS.has(block.name)
        ) {
          this.#sessionCronsUnknown = true;
          return;
        }
      }
      return;
    }
    if (
      message.type === "stream_event" &&
      isRecord(message.event) &&
      message.event.type === "content_block_start" &&
      isRecord(message.event.content_block) &&
      message.event.content_block.type === "tool_use" &&
      typeof message.event.content_block.name === "string" &&
      SESSION_CRON_TOOLS.has(message.event.content_block.name)
    ) {
      this.#sessionCronsUnknown = true;
    }
  }

  #observeBackgroundTasks(message: unknown): void {
    if (!isRecord(message) || message.type !== "system") return;
    if (message.subtype === "background_tasks_changed" && Array.isArray(message.tasks)) {
      const next = new Set(
        message.tasks.flatMap((task) =>
          isRecord(task) && typeof task.task_id === "string" ? [task.task_id] : [],
        ),
      );
      const now = Date.now();
      this.#pruneExpiredAwaitingTaskNotifications(now);
      const expiresAtMs = now + this.#awaitingTaskNotificationTimeoutMs;
      for (const id of this.#backgroundTasks) {
        if (!next.has(id)) this.#awaitingTaskNotifications.set(id, expiresAtMs);
      }
      for (const id of next) {
        this.#awaitingTaskNotifications.delete(id);
      }
      this.#backgroundTasks = next;
    } else if (
      message.subtype === "task_started" &&
      typeof message.task_id === "string" &&
      message.is_backgrounded !== false
    ) {
      this.#backgroundTasks.add(message.task_id);
      this.#awaitingTaskNotifications.delete(message.task_id);
    } else if (
      message.subtype === "task_updated" &&
      typeof message.task_id === "string" &&
      isRecord(message.patch) &&
      message.patch.is_backgrounded === true
    ) {
      this.#backgroundTasks.add(message.task_id);
      this.#awaitingTaskNotifications.delete(message.task_id);
    } else if (
      message.subtype === "task_notification" &&
      typeof message.task_id === "string" &&
      ["completed", "failed", "stopped"].includes(String(message.status))
    ) {
      this.#backgroundTasks.delete(message.task_id);
      this.#awaitingTaskNotifications.delete(message.task_id);
    }
  }

  /** Starts the Segment's autonomous Turn and releases the events it held, in native order. */
  #startAutonomousTurn(autonomous: AutonomousSegment, handler: ClaudeAutonomousTurnHandler): void {
    autonomous.live = true;
    handler.start(autonomous.userMessageId ?? `autonomous-${Date.now()}`, autonomous.userMessageId);
    for (const event of autonomous.events.splice(0)) handler.onEvent(event);
  }

  /** Remembers Workflow agent labels so their approvals can name the agent asking. */
  #observeWorkflowAgents(message: unknown): void {
    if (!isRecord(message) || message.type !== "system" || message.subtype !== "task_progress") {
      return;
    }
    for (const agent of parseClaudeWorkflowAgents(message.workflow_progress) ?? []) {
      if (!agent.agentId) continue;
      if (
        !this.#workflowAgentLabels.has(agent.agentId) &&
        this.#workflowAgentLabels.size >= WORKFLOW_AGENT_LABEL_LIMIT
      ) {
        const oldest = this.#workflowAgentLabels.keys().next();
        if (!oldest.done) this.#workflowAgentLabels.delete(oldest.value);
      }
      this.#workflowAgentLabels.set(agent.agentId, agent.label);
    }
  }

  #newAccumulator(): ClaudeNativeTurnAccumulator {
    return new ClaudeNativeTurnAccumulator({
      subagentIdsByName: this.#subagentIdsByName,
      ...(this.#provider ? { provider: this.#provider } : {}),
    });
  }

  async #consume(activeQuery: Query): Promise<void> {
    try {
      for await (const message of activeQuery) {
        this.#observeBackgroundTasks(message);
        this.#observeSessionCrons(message);
        this.#observeWorkflowAgents(message);
        this.#observeSlashCommands(message);
        this.#observeNativeCapabilities(message);
        const permissionMode = permissionModeFromMessage(message);
        if (permissionMode && permissionMode !== this.#permissionMode) {
          this.#permissionMode = permissionMode;
          this.#onPermissionModeChanged(permissionMode);
        }
        const planLimit = parseClaudePlanLimitEvent(message);
        if (planLimit) this.#onPlanLimit(planLimit);
        this.#observeSteer(message);
        const active = this.#active;
        if (active) {
          this.#observeRootToolCalls(message);
          const interpreted = active.accumulator.consume(message);
          for (const event of interpreted.events) active.onEvent(event);
          if (interpreted.terminal) {
            this.#closeInteractions("root", "superseded");
            this.#rootToolCalls.clear();
            this.#active = null;
            active.resolve(interpreted.terminal);
          }
          continue;
        }
        if (this.#idleLive && this.#idleHandler) {
          const idle = (this.#idleAccumulator ??= this.#newAccumulator());
          const interpreted = idle.consume(message);
          for (const event of interpreted.events) this.#idleHandler.onEvent(event);
          if (interpreted.terminal) {
            this.#closeInteractions("root", "superseded");
            this.#idleAccumulator = null;
            this.#idleHandler.onTerminal(interpreted.terminal);
          }
          continue;
        }
        const handler = this.#autonomousTurnHandler;
        if (!handler) continue;
        const autonomous =
          this.#autonomous ??
          (this.#autonomous = {
            accumulator: this.#newAccumulator(),
            events: [],
            userMessageId: null,
            live: false,
          });
        if (
          autonomous.userMessageId === null &&
          isRecord(message) &&
          message.type === "user" &&
          (message.parent_tool_use_id === null || message.parent_tool_use_id === undefined) &&
          typeof message.uuid === "string" &&
          message.uuid.length > 0
        ) {
          autonomous.userMessageId = message.uuid;
        }
        const interpreted = autonomous.accumulator.consume(message);
        for (const event of interpreted.events) {
          if (autonomous.live) {
            handler.onEvent(event);
          } else if (
            this.#threadEventHandler &&
            canDeliverSettlementImmediately(event, autonomous.events)
          ) {
            this.#threadEventHandler(event);
          } else {
            autonomous.events.push(event);
            if (isRootOutput(event)) this.#startAutonomousTurn(autonomous, handler);
          }
        }
        if (interpreted.terminal) {
          this.#closeInteractions("root", "superseded");
          // Clear first: settling the Turn may hold it and switch this stream to idle-live.
          this.#autonomous = null;
          if (!autonomous.live) this.#startAutonomousTurn(autonomous, handler);
          handler.onTerminal(interpreted.terminal);
        }
      }
      if (!this.#closing) throw new Error("Claude SDK Query ended unexpectedly");
    } catch (error) {
      const active = this.#active;
      if (!this.#closing) this.#onFault(error);
      this.#closeInteractions("all", "cancelled");
      this.#rejectPendingSteers();
      this.#rootToolCalls.clear();
      this.#active = null;
      this.#autonomous = null;
      active?.reject(error);
    }
  }

  #spawn(options: SpawnOptions): ChildProcessWithoutNullStreams {
    if (this.#closing) throw new Error("Claude SDK transport is closing");
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      this.#stderrTail = sanitizeDiagnosticTail(`${this.#stderrTail}${chunk.toString()}`);
    });
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      // A spawn error can leave no process; an abort error for a real PID is not exit.
      child.once("error", () => {
        if (child.pid === undefined) resolve();
      });
    });
    this.#children.push({ child, exited, fence: "unattempted" });
    return child;
  }
}

export class ClaudeSdkModelInspector implements ClaudeModelInspector {
  readonly #children: ChildProcessWithoutNullStreams[] = [];
  #stderrTail = "";
  readonly #closeTimeoutMs: number;
  readonly #inspectTimeoutMs: number;
  readonly #command: string | undefined;
  readonly #cwd: string;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #input = new PushableInput<SDKUserMessage>();
  readonly #queryFactory: typeof query | undefined;
  #closePromise: Promise<void> | null = null;
  #query: Query | null = null;

  get stderrTail(): string {
    return this.#stderrTail;
  }

  constructor(options: ClaudeSdkModelInspectorOptions) {
    this.#closeTimeoutMs = options.closeTimeoutMs;
    this.#inspectTimeoutMs = options.inspectTimeoutMs ?? DEFAULT_MODEL_INSPECT_TIMEOUT_MS;
    this.#command = options.command;
    this.#cwd = options.cwd;
    this.#environment = options.environment ?? process.env;
    this.#queryFactory = options.queryFactory;
  }

  async #createQuery(): Promise<Query> {
    if (this.#closePromise) throw new Error("Claude SDK Model inspector is closing");
    const executable = resolveClaudeCodeExecutable({
      ...(this.#command ? { command: this.#command } : {}),
      environment: this.#environment,
    });
    const queryFactory = this.#queryFactory ?? (await loadClaudeSdk()).query;
    if (this.#closePromise) throw new Error("Claude SDK Model inspector is closing");
    const activeQuery = queryFactory({
      prompt: this.#input,
      options: {
        cwd: this.#cwd,
        pathToClaudeCodeExecutable: executable,
        settingSources: ["user"],
        permissionMode: "default",
        tools: [],
        persistSession: false,
        includePartialMessages: false,
        env: withNodeRuntimeOnPath({
          ...this.#environment,
          CLAUDE_AGENT_SDK_CLIENT_APP: CLIENT_APP,
        }),
        spawnClaudeCodeProcess: (options) => this.#spawn(options),
      },
    });
    this.#query = activeQuery;
    return activeQuery;
  }

  async inspectAccount(): Promise<HarnessAccountSnapshot | null> {
    const timeout = rejectAfter(10_000, "Claude SDK account inspection timed out");
    try {
      return await Promise.race([
        (async () => {
          const activeQuery = await this.#createQuery();
          await activeQuery.initializationResult();
          const getUsage = activeQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
          if (typeof getUsage !== "function") return null;
          const usage = await getUsage.call(activeQuery);
          if (!usage.rate_limits_available || !usage.rate_limits) return null;
          const account = await activeQuery.accountInfo();
          return projectClaudeAccountUsage(usage, account);
        })(),
        timeout.promise,
      ]);
    } finally {
      timeout.cancel();
      await this.close();
    }
  }

  async inspect(): Promise<ClaudeModelInspectionSnapshot> {
    const timeout = rejectAfter(this.#inspectTimeoutMs, "Claude SDK Model inspection timed out");
    try {
      return await Promise.race([
        (async () => {
          const activeQuery = await this.#createQuery();
          const initialized = await activeQuery.initializationResult();
          const candidate = activeQuery as unknown as Record<string, unknown>;
          const canSelectModel =
            Array.isArray(initialized.models) && typeof candidate.setModel === "function";
          const canSelectPermissionMode = typeof candidate.setPermissionMode === "function";
          const modelPicker = await readClaudeUserModelPicker(this.#environment);
          return {
            models: mergeClaudeModelPickerOptions(initialized.models, modelPicker),
            canSelectModel,
            canSelectPermissionMode,
          };
        })(),
        timeout.promise,
      ]);
    } finally {
      timeout.cancel();
      await this.close();
    }
  }

  close(): Promise<void> {
    if (!this.#closePromise) this.#closePromise = this.#close();
    return this.#closePromise;
  }

  async #close(): Promise<void> {
    this.#input.end();
    try {
      this.#query?.close();
    } catch {
      // Child process termination below must still run if the SDK query throws while closing.
    }
    for (const child of this.#children) {
      if (!processExited(child)) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore races where the child exited before SIGTERM was delivered.
        }
      }
    }
    await Promise.race([
      Promise.all(this.#children.map((child) => this.#waitForExit(child))),
      delay(this.#closeTimeoutMs),
    ]);
    for (const child of this.#children) {
      if (!processExited(child)) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore races where the child exited before SIGKILL was delivered.
        }
      }
    }
    await Promise.race([
      Promise.all(this.#children.map((child) => this.#waitForExit(child))),
      delay(Math.min(this.#closeTimeoutMs, 1_000)),
    ]);
    this.#query = null;
  }

  #spawn(options: SpawnOptions): ChildProcessWithoutNullStreams {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      this.#stderrTail = sanitizeDiagnosticTail(`${this.#stderrTail}${chunk.toString()}`);
    });
    this.#children.push(child);
    return child;
  }

  #waitForExit(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (processExited(child)) return Promise.resolve();
    return new Promise((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });
  }
}
