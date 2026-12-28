import {
  HarnessOutputChannel,
  validateHostApprovalResponse,
  validateHostQuestionResponse,
  type HarnessAdapter,
  type HarnessError,
  type HarnessErrorCode,
  type HarnessInspection,
  type HarnessModel,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessOutput,
  type HarnessPermissionModeCatalog,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionCapabilities,
  type HarnessSessionState,
  type HarnessThinkingOption,
  type HarnessThinkingOptionId,
  type HostApprovalAction,
  type HostApprovalInteraction,
  type HostCommandExecutionItem,
  type HostContextCompactionItem,
  type HostEvent,
  type HostItem,
  type HostItemOutcome,
  type HostItemSnapshot,
  type HostQuestion,
  type HostQuestionInteraction,
  type HostReasoningItem,
  type HostAgentMessageItem,
  type HostThreadSnapshot,
  type HostToolExecutionItem,
  type HostTurnSnapshot,
  type HostUsage,
  type HostWebSearchItem,
  type InspectHarnessInput,
  type InteractionRespondAccepted,
  type InteractionRespondCommand,
  type ModelSelectCommand,
  type ModelSelectCompleted,
  type OpenSessionInput,
  type PermissionModeSelectCommand,
  type PermissionModeSelectCompleted,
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
  harnessIdSchema,
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostInteractionIdSchema,
  hostItemIdSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
  type HarnessId,
  type HostInteractionId,
  type HostItemId,
  type HostTurnId,
  type JsonValue,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";

import { resolveMuseExecutable } from "./command.js";
import { generateUuidV7, MspClient, MspRpcError } from "./msp-client.js";

const MUSE_HARNESS_ID: HarnessId = harnessIdSchema.parse("muse");
const MUSE_PROVIDER_ENV = "CODEXHOST_MUSE_PROVIDER";
const MUSE_CLIENT_INFO = { name: "codexhost", title: "CodexHost", version: "0.53.0" } as const;

const MUSE_REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;

const MUSE_THINKING_OPTIONS: HarnessThinkingOption[] = MUSE_REASONING_EFFORTS.map((effort) => ({
  id: harnessThinkingOptionIdSchema.parse(effort),
  label: effort.charAt(0).toUpperCase() + effort.slice(1),
}));

const MUSE_PERMISSION_MODES: HarnessPermissionModeCatalog = {
  modes: [
    {
      id: harnessPermissionModeIdSchema.parse("onRequest"),
      label: "On request",
      description: "Prompt before running sensitive operations.",
      localizations: {
        "zh-CN": { label: "按需确认", description: "执行敏感操作前询问确认。" },
      },
    },
    {
      id: harnessPermissionModeIdSchema.parse("promptUnmatched"),
      label: "Prompt unmatched",
      description: "Prompt when no rule matches the action.",
      localizations: {
        "zh-CN": { label: "未匹配规则时确认", description: "没有命中规则时询问确认。" },
      },
    },
    {
      id: harnessPermissionModeIdSchema.parse("allowAll"),
      label: "Allow all",
      description: "Automatically allow tool actions without prompting.",
      localizations: {
        "zh-CN": { label: "全部允许", description: "自动允许工具操作，不弹出确认。" },
      },
    },
    {
      id: harnessPermissionModeIdSchema.parse("denyUnmatched"),
      label: "Deny unmatched",
      description: "Deny tool actions that do not match an allow rule.",
      localizations: {
        "zh-CN": { label: "拒绝未匹配", description: "自动拒绝未命中允许规则的操作。" },
      },
    },
  ],
  defaultModeId: harnessPermissionModeIdSchema.parse("onRequest"),
};

const MUSE_SESSION_CAPABILITIES: HarnessSessionCapabilities = {
  configuration: {
    selectModel: true,
    selectThinkingOption: true,
    selectPermissionMode: true,
    permissionModeScope: "live",
  },
  history: {
    fork: false,
    forkAcrossCwd: false,
    rollbackLastTurn: false,
  },
  steer: true,
};

interface MspModelCatalogEntry {
  modelId: string;
  providerId: string;
  profileId: string | null;
  displayLabel: string;
  description: string | null;
  isDefault: boolean;
  isActive: boolean;
  defaultReasoningEffort?: string;
  reasoningEffortVariants?: Array<{ effort: string; label?: string }>;
}

interface MspModelListResult {
  models?: MspModelCatalogEntry[];
}

interface MspSessionPayload {
  sessionId: string;
  providerId: string | null;
  modelId: string | null;
  approvalMode?: { mode?: string } | null;
  title?: string;
  name?: string;
}

interface MspItemPayload {
  itemId: string;
  kind: string;
  turnId?: string | null;
  text?: string;
  tool?: string;
  toolCallId?: string;
  args?: unknown;
  rawArgs?: string;
  command?: string;
  visibleOutput?: string;
  query?: string;
  status?: string;
  truncated?: boolean;
  messagePhase?: string;
  summary?: string[];
  exitCode?: number | null;
  durationMs?: number;
}

interface MspTokenUsagePayload {
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
    reasoningTokens?: number;
  };
  cumulative?: {
    promptTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
}

interface MspApprovalRequestPayload {
  approvalId: string;
  currentRequirementId: unknown;
  toolName: string;
  rawArgs?: string;
  reviewerReason?: string;
  availableChoices: Array<{
    choiceId: string;
    label: string;
    decision: string;
    scope?: string;
  }>;
}

interface MspUserInputRequestPayload {
  userInputId: string;
  questions: Array<{
    id: string;
    header?: string;
    question: string;
    selection?: { kind?: string } | string;
    options?: Array<{ label: string; description?: string }>;
  }>;
}

interface PendingApprovalEntry {
  kind: "approval";
  interaction: HostApprovalInteraction;
  approvalId: string;
  requirementId: unknown;
}

interface PendingQuestionEntry {
  kind: "question";
  interaction: HostQuestionInteraction;
  userInputId: string;
  questions: MspUserInputRequestPayload["questions"];
}

type PendingInteraction = PendingApprovalEntry | PendingQuestionEntry;

interface ActiveTurnState {
  hostTurnId: HostTurnId;
  nativeTurnId: string | null;
  input: TurnStartCommand["input"];
  items: Map<
    string,
    { item: HostItem; itemId: HostItemId; text: string; started: boolean; completed: boolean }
  >;
  itemSnapshots: HostItemSnapshot[];
  startedEmitted: boolean;
  settled: boolean;
  done: Promise<void>;
  resolveDone: () => void;
}

export interface MuseAdapterOptions {
  command?: string;
  provider?: string;
  environment?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  disableSessionLog?: boolean;
  extraArgs?: string[];
}

function mapMspErrorToCode(error: unknown): { code: HarnessErrorCode; retryable: boolean } {
  if (error instanceof MspRpcError) {
    switch (error.kind) {
      case "sessionNotFound":
        return { code: "sessionNotFound", retryable: false };
      case "sessionInUse":
        return { code: "sessionBusy", retryable: true };
      case "invalidParams":
      case "invalidRequest":
        return { code: "invalidRequest", retryable: false };
      case "methodNotFound":
        return { code: "unsupported", retryable: false };
      case "overloaded":
      case "backpressured":
        return { code: "rateLimited", retryable: true };
      case "notInitialized":
        return { code: "invalidState", retryable: false };
      default:
        return { code: "nativeFailure", retryable: false };
    }
  }
  const err = error as NodeJS.ErrnoException | undefined;
  if (err?.code === "ENOENT") {
    return { code: "notInstalled", retryable: false };
  }
  return { code: "nativeFailure", retryable: false };
}

function toHarnessError(error: unknown, stderrTail?: string, stage?: string): HarnessError {
  const mapped = mapMspErrorToCode(error);
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: mapped.code,
    message,
    retryable: mapped.retryable,
    ...(stage ? { stage } : {}),
    ...(stderrTail ? { stderrTail } : {}),
  };
}

function buildModelCatalog(result: MspModelListResult | undefined): HarnessModelCatalog {
  const rawModels = Array.isArray(result?.models) ? result.models : [];
  const models: HarnessModel[] = rawModels.map((entry) => {
    const ref: HarnessModelRef = harnessModelRefSchema.parse({ id: entry.modelId });
    return {
      ref,
      label: entry.displayLabel || entry.modelId,
      ...(entry.description ? { description: entry.description } : {}),
      supportedThinkingOptionIds: MUSE_THINKING_OPTIONS.map((option) => option.id),
    };
  });
  const defaultEntry = rawModels.find((entry) => entry.isDefault) ?? rawModels[0];
  const defaultModel = defaultEntry
    ? harnessModelRefSchema.parse({ id: defaultEntry.modelId })
    : undefined;
  return {
    models,
    ...(defaultModel ? { defaultModel } : {}),
    thinkingOptions: MUSE_THINKING_OPTIONS,
    ...(defaultEntry?.defaultReasoningEffort &&
    MUSE_REASONING_EFFORTS.includes(
      defaultEntry.defaultReasoningEffort as (typeof MUSE_REASONING_EFFORTS)[number],
    )
      ? {
          defaultThinkingOptionId: harnessThinkingOptionIdSchema.parse(
            defaultEntry.defaultReasoningEffort,
          ),
        }
      : {}),
  };
}

function toHostApprovalEffect(decision: string, scope?: string): HostApprovalAction["effect"] {
  const normalized = decision.toLowerCase();
  if (
    normalized.includes("deny") ||
    normalized.includes("reject") ||
    normalized.includes("cancel")
  ) {
    return "deny";
  }
  const normalizedScope = (scope ?? "").toLowerCase();
  if (normalizedScope.includes("always") || normalizedScope.includes("permanent")) {
    return "allowAlways";
  }
  if (normalizedScope.includes("session")) {
    return "allowForSession";
  }
  return "allowOnce";
}

function toHostUsage(payload: MspTokenUsagePayload | undefined): HostUsage | null {
  const usage = payload?.usage;
  if (!usage) return null;
  const inputTokens = usage.inputTokens ?? 0;
  const outputTokens = usage.outputTokens ?? 0;
  const cachedInputTokens = usage.cachedTokens ?? 0;
  const reasoningOutputTokens = usage.reasoningTokens ?? 0;
  const totalTokens = payload?.cumulative?.totalTokens ?? inputTokens + outputTokens;
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
}

function safeJsonValue(value: unknown): JsonValue {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return String(value);
  }
}

export class MuseAdapter implements HarnessAdapter {
  readonly harnessId = MUSE_HARNESS_ID;
  readonly availabilityTimeoutMs = 15_000;
  readonly #options: MuseAdapterOptions;
  readonly #sessions = new Set<MuseHarnessSession>();
  #closed = false;

  constructor(options: MuseAdapterOptions = {}) {
    this.#options = options;
  }

  #resolveExecutable(): string {
    return resolveMuseExecutable({
      ...(this.#options.command ? { command: this.#options.command } : {}),
      environment: this.#options.environment ?? process.env,
    });
  }

  #baseServeArgs(noSessionLog: boolean): string[] {
    const args = ["serve"];
    const provider =
      this.#options.provider?.trim() ||
      (this.#options.environment ?? process.env)[MUSE_PROVIDER_ENV]?.trim();
    if (provider) {
      args.push("--provider", provider);
    }
    if (noSessionLog) {
      args.push("--no-session-log");
    }
    if (this.#options.extraArgs?.length) {
      args.push(...this.#options.extraArgs);
    }
    return args;
  }

  async inspect(input?: InspectHarnessInput): Promise<HarnessInspection> {
    if (this.#closed) {
      return {
        status: "unavailable",
        error: {
          code: "unavailable",
          message: "Muse adapter is closed",
          retryable: false,
        },
      };
    }

    const client = new MspClient({
      executable: this.#resolveExecutable(),
      args: this.#baseServeArgs(true),
      ...(input?.cwd ? { cwd: input.cwd } : {}),
      environment: this.#options.environment ?? process.env,
      requestTimeoutMs: this.#options.requestTimeoutMs ?? 12_000,
    });

    try {
      await client.start();
      await client.initialize(MUSE_CLIENT_INFO);
      const modelList =
        input?.purpose === "availability"
          ? undefined
          : await client.request<MspModelListResult>("model/list", {});
      return {
        status: "ready",
        catalog: buildModelCatalog(modelList),
        permissionModes: MUSE_PERMISSION_MODES,
        capabilities: MUSE_SESSION_CAPABILITIES,
      };
    } catch (error) {
      const harnessError = toHarnessError(error, client.stderrTail, "inspect");
      return {
        status:
          harnessError.code === "notInstalled"
            ? "notInstalled"
            : harnessError.code === "unavailable"
              ? "unavailable"
              : "error",
        error: {
          code: harnessError.code,
          message: harnessError.message,
          retryable: harnessError.retryable,
        },
      };
    } finally {
      await client.close();
    }
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closed) {
      return {
        ok: false,
        error: {
          code: "unavailable",
          message: "Muse adapter is closed",
          retryable: false,
        },
      };
    }
    if (input.kind === "fork") {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: "Muse Code fork is not yet implemented in this adapter",
          retryable: false,
        },
      };
    }
    if (input.kind === "rollbackLastTurn") {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: "Muse Code MSP v1 does not support rollbackLastTurn",
          retryable: false,
        },
      };
    }

    const mergedEnv: NodeJS.ProcessEnv = {
      ...(this.#options.environment ?? process.env),
      ...(input.environment ?? {}),
    };

    const session = new MuseHarnessSession({
      executable: this.#resolveExecutable(),
      args: this.#baseServeArgs(Boolean(this.#options.disableSessionLog)),
      cwd: input.cwd,
      environment: mergedEnv,
      requestTimeoutMs: this.#options.requestTimeoutMs ?? 30_000,
      onClose: () => {
        this.#sessions.delete(session);
      },
    });

    this.#sessions.add(session);
    const openResult = await session.open(input);
    if (!openResult.ok) {
      this.#sessions.delete(session);
      await session.close();
      return openResult;
    }
    if (this.#closed) {
      this.#sessions.delete(session);
      await session.close();
      return {
        ok: false,
        error: {
          code: "unavailable",
          message: "Muse adapter is closed",
          retryable: false,
        },
      };
    }
    return { ok: true, value: session };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const active = Array.from(this.#sessions);
    this.#sessions.clear();
    await Promise.allSettled(active.map((session) => session.close()));
  }
}

interface MuseHarnessSessionOptions {
  executable: string;
  args: string[];
  cwd: string;
  environment: NodeJS.ProcessEnv;
  requestTimeoutMs: number;
  onClose: () => void;
}

class MuseHarnessSession implements HarnessSession {
  readonly harnessId = MUSE_HARNESS_ID;
  readonly capabilities = MUSE_SESSION_CAPABILITIES;
  #state: HarnessSessionState = {};
  #initialState: HarnessSessionState = {};
  #initialUsage: HostUsage | null = null;
  readonly #outputs = new HarnessOutputChannel<HarnessOutput>();
  readonly #options: MuseHarnessSessionOptions;
  #client: MspClient;
  #sessionId: string | null = null;
  #activeTurn: ActiveTurnState | null = null;
  #turns: HostTurnSnapshot[] = [];
  #pendingInteractions = new Map<HostInteractionId, PendingInteraction>();
  #closed = false;
  #faulted = false;
  #reasoningEffort: HarnessThinkingOptionId | undefined;

  constructor(options: MuseHarnessSessionOptions) {
    this.#options = options;
    this.#client = new MspClient({
      executable: options.executable,
      args: options.args,
      cwd: options.cwd,
      environment: options.environment,
      requestTimeoutMs: options.requestTimeoutMs,
      onNotification: (method, params) => this.#handleNotification(method, params),
      onNotificationError: (error, method) => this.#handleNotificationError(error, method),
      onServerRequest: (method, params) => this.#handleServerRequest(method, params),
      onExit: (info) => this.#handleProcessExit(info),
    });
  }

  get initialState(): HarnessSessionState {
    return this.#initialState;
  }

  get initialUsage(): HostUsage | null {
    return this.#initialUsage;
  }

  get outputs(): AsyncIterable<HarnessOutput> {
    return this.#outputs.outputs;
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<void>> {
    if (
      input.kind === "create" &&
      input.executionPolicy === "unattended-full-access" &&
      input.permissionModeId &&
      input.permissionModeId !== "allowAll"
    ) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: `Conflicting session options: executionPolicy "unattended-full-access" cannot be combined with permissionModeId "${input.permissionModeId}"`,
          retryable: false,
          stage: "open",
        },
      };
    }

    try {
      await this.#client.start();
      await this.#client.initialize(MUSE_CLIENT_INFO);

      if (input.kind === "create") {
        const approvalMode =
          input.permissionModeId ??
          (input.executionPolicy === "unattended-full-access" ? "allowAll" : undefined);
        const result = await this.#client.request<{ session: MspSessionPayload }>("session/start", {
          commandId: generateUuidV7(),
          workspaceRoot: input.cwd,
          ...(input.model ? { modelId: input.model.id } : {}),
          ...(approvalMode ? { approvalMode } : {}),
        });
        this.#applySessionPayload(result.session);
        if (
          input.executionPolicy === "unattended-full-access" &&
          this.#state.effectivePermissionModeId !== "allowAll"
        ) {
          const modeResult = await this.#client.request<{
            mode?: string;
            approvalMode?: { mode?: string };
          }>("session/setApprovalMode", {
            commandId: generateUuidV7(),
            sessionId: this.#sessionId,
            mode: "allowAll",
          });
          const confirmedMode = modeResult?.mode ?? modeResult?.approvalMode?.mode;
          if (confirmedMode !== "allowAll") {
            return {
              ok: false,
              error: {
                code: "configurationRequired",
                message: "Muse Code did not confirm unattended allowAll approval mode",
                retryable: false,
                stage: "open",
              },
            };
          }
          this.#state = {
            ...this.#state,
            effectivePermissionModeId: harnessPermissionModeIdSchema.parse("allowAll"),
          };
        }
        if (input.thinkingOptionId) {
          await this.#client.request("session/setReasoningEffort", {
            commandId: generateUuidV7(),
            sessionId: this.#sessionId,
            reasoningEffort: input.thinkingOptionId,
          });
          this.#reasoningEffort = input.thinkingOptionId;
          this.#state = { ...this.#state, effectiveThinkingOptionId: input.thinkingOptionId };
        }
      } else if (input.kind === "resume") {
        const result = await this.#client.request<{
          session: MspSessionPayload;
          history?: { items?: MspItemPayload[] | null };
        }>("session/resume", {
          commandId: generateUuidV7(),
          sessionId: input.nativeRef.nativeSessionId,
          ...(input.model ? { modelId: input.model.id } : {}),
        });
        this.#applySessionPayload(result.session);
        if (input.permissionModeId) {
          await this.#client.request("session/setApprovalMode", {
            commandId: generateUuidV7(),
            sessionId: this.#sessionId,
            mode: input.permissionModeId,
          });
          this.#state = { ...this.#state, effectivePermissionModeId: input.permissionModeId };
        }
        if (input.thinkingOptionId) {
          await this.#client.request("session/setReasoningEffort", {
            commandId: generateUuidV7(),
            sessionId: this.#sessionId,
            reasoningEffort: input.thinkingOptionId,
          });
          this.#reasoningEffort = input.thinkingOptionId;
          this.#state = { ...this.#state, effectiveThinkingOptionId: input.thinkingOptionId };
        }
        if (Array.isArray(result.history?.items)) {
          this.#turns = this.#reconstructTurns(result.history.items);
        }
      }

      this.#initialState = { ...this.#state };
      return { ok: true, value: undefined };
    } catch (error) {
      return { ok: false, error: toHarnessError(error, this.#client.stderrTail, "open") };
    }
  }

  #toNativeSessionRef(sessionId: string): NativeSessionRef {
    return nativeSessionRefSchema.parse({
      harnessId: MUSE_HARNESS_ID,
      nativeSessionId: sessionId,
      formatVersion: 1,
    });
  }

  #toNativeTurnRef(turnId: string) {
    return nativeTurnRefSchema.parse({
      harnessId: MUSE_HARNESS_ID,
      nativeSessionId: this.#sessionId ?? "",
      nativeTurnKey: turnId,
      formatVersion: 1,
    });
  }

  #applySessionPayload(session: MspSessionPayload): void {
    this.#sessionId = session.sessionId;
    const nativeRef: NativeSessionRef = this.#toNativeSessionRef(session.sessionId);
    const effectiveModel = session.modelId
      ? harnessModelRefSchema.parse({ id: session.modelId })
      : undefined;
    const effectivePermissionModeId = session.approvalMode?.mode
      ? harnessPermissionModeIdSchema.parse(session.approvalMode.mode)
      : undefined;
    this.#state = {
      nativeRef,
      ...(effectiveModel ? { effectiveModel } : {}),
      ...(effectivePermissionModeId ? { effectivePermissionModeId } : {}),
      ...(this.#reasoningEffort ? { effectiveThinkingOptionId: this.#reasoningEffort } : {}),
      availableThinkingOptions: MUSE_THINKING_OPTIONS,
    };
  }

  #reconstructTurns(items: MspItemPayload[]): HostTurnSnapshot[] {
    const byTurn = new Map<string, HostTurnSnapshot>();
    for (const item of items) {
      if (!item.turnId) continue;
      let turn = byTurn.get(item.turnId);
      if (!turn) {
        turn = {
          nativeTurnRef: this.#toNativeTurnRef(item.turnId),
          input: [],
          items: [],
          outcome: {
            status: "unknown",
            reason: "Historical turn outcome is unavailable from item list",
          },
        };
        byTurn.set(item.turnId, turn);
      }
      if (item.kind === "userMessage" && typeof item.text === "string") {
        turn.input.push({ type: "text", text: item.text });
        continue;
      }
      const mapped = this.#mapMspItem(item);
      if (!mapped) continue;
      const outcome: HostItemOutcome =
        item.status === "failed"
          ? {
              status: "failed",
              error: { code: "nativeFailure", message: "Item failed", retryable: false },
            }
          : item.status === "cancelled"
            ? { status: "cancelled" }
            : { status: "succeeded" };
      turn.items.push({ item: mapped, outcome });
    }
    return Array.from(byTurn.values());
  }

  #emitEvent(event: HostEvent): void {
    if (this.#closed) return;
    this.#outputs.emit({ kind: "event", event });
  }

  #mapMspItem(item: MspItemPayload): HostItem | null {
    const itemId = hostItemIdSchema.parse(item.itemId);
    switch (item.kind) {
      case "agentMessage": {
        const result: HostAgentMessageItem = {
          type: "agentMessage",
          itemId,
          text: item.text ?? "",
          ...(item.messagePhase === "finalAnswer"
            ? { phase: "final_answer" }
            : item.messagePhase === "commentary"
              ? { phase: "commentary" }
              : {}),
        };
        return result;
      }
      case "reasoning": {
        const text = item.text ?? (Array.isArray(item.summary) ? item.summary.join("\n") : "");
        const result: HostReasoningItem = {
          type: "reasoning",
          itemId,
          text,
        };
        return result;
      }
      case "userShell": {
        const result: HostCommandExecutionItem = {
          type: "commandExecution",
          itemId,
          command: item.command ?? item.rawArgs ?? "",
          ...(item.visibleOutput !== undefined ? { output: item.visibleOutput } : {}),
          ...(item.truncated !== undefined ? { outputTruncated: item.truncated } : {}),
          ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
          ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
        };
        return result;
      }
      case "toolCall": {
        const result: HostToolExecutionItem = {
          type: "toolExecution",
          itemId,
          toolName: item.tool ?? "tool",
          arguments: safeJsonValue(item.args ?? item.rawArgs ?? {}),
          ...(item.visibleOutput !== undefined
            ? {
                output: {
                  content: [{ type: "text", text: item.visibleOutput }],
                  ...(item.truncated !== undefined ? { truncated: item.truncated } : {}),
                },
              }
            : {}),
          ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
        };
        return result;
      }
      case "webSearch": {
        const result: HostWebSearchItem = {
          type: "webSearch",
          itemId,
          query: item.query ?? "",
          ...(item.visibleOutput !== undefined
            ? {
                output: {
                  content: [{ type: "text", text: item.visibleOutput }],
                  ...(item.truncated !== undefined ? { truncated: item.truncated } : {}),
                },
              }
            : {}),
        };
        return result;
      }
      case "compaction": {
        const result: HostContextCompactionItem = {
          type: "contextCompaction",
          itemId,
        };
        return result;
      }
      case "userMessage":
      case "reminderChild":
      case "hookRun":
      case "monitorFeed":
      case "systemNotice":
      case "bodyCompletion":
        return null;
      default:
        return null;
    }
  }

  #handleNotification(method: string, rawParams: unknown): void {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    if (params.sessionId && this.#sessionId && params.sessionId !== this.#sessionId) {
      return;
    }

    switch (method) {
      case "session/modelChanged": {
        const model = params.model as { modelId?: string } | undefined;
        if (model?.modelId) {
          this.#state = {
            ...this.#state,
            effectiveModel: harnessModelRefSchema.parse({ id: model.modelId }),
          };
          this.#emitEvent({ type: "session.state.changed", state: { ...this.#state } });
        }
        break;
      }
      case "session/reasoningEffortChanged": {
        const effort =
          typeof params.reasoningEffort === "string" ? params.reasoningEffort : undefined;
        if (effort) {
          const parsed = harnessThinkingOptionIdSchema.parse(effort);
          this.#reasoningEffort = parsed;
          this.#state = { ...this.#state, effectiveThinkingOptionId: parsed };
          this.#emitEvent({ type: "session.state.changed", state: { ...this.#state } });
        }
        break;
      }
      case "session/approvalModeChanged": {
        const mode = typeof params.mode === "string" ? params.mode : undefined;
        if (mode) {
          this.#state = {
            ...this.#state,
            effectivePermissionModeId: harnessPermissionModeIdSchema.parse(mode),
          };
          this.#emitEvent({ type: "session.state.changed", state: { ...this.#state } });
        }
        break;
      }
      case "session/nameChanged": {
        const name = typeof params.name === "string" ? params.name : undefined;
        if (name) {
          this.#emitEvent({ type: "session.title.changed", title: name });
        }
        break;
      }
      case "session/tokenUsage": {
        const usage = toHostUsage(params as MspTokenUsagePayload);
        if (usage) {
          this.#initialUsage = usage;
          this.#emitEvent({
            type: "session.usage.changed",
            usage,
            ...(this.#activeTurn ? { observedForTurnId: this.#activeTurn.hostTurnId } : {}),
          });
        }
        break;
      }
      case "turn/started": {
        const turn = this.#activeTurn;
        if (!turn) return;
        const nativeTurnId = typeof params.turnId === "string" ? params.turnId : null;
        if (nativeTurnId && !turn.nativeTurnId) {
          turn.nativeTurnId = nativeTurnId;
        }
        this.#ensureTurnStarted(turn);
        break;
      }
      case "item/started": {
        const turn = this.#activeTurn;
        const payload = params.item as MspItemPayload | undefined;
        if (!turn || !payload) return;
        this.#ensureTurnStarted(turn);
        const item = this.#mapMspItem(payload);
        if (!item) return;
        const text =
          item.type === "agentMessage" || item.type === "reasoning"
            ? item.text
            : item.type === "commandExecution"
              ? (item.output ?? "")
              : "";
        turn.items.set(payload.itemId, {
          item,
          itemId: item.itemId,
          text,
          started: true,
          completed: false,
        });
        this.#emitEvent({ type: "item.started", turnId: turn.hostTurnId, item });
        break;
      }
      case "item/delta": {
        const turn = this.#activeTurn;
        const rawItemId = typeof params.itemId === "string" ? params.itemId : null;
        const delta = typeof params.delta === "string" ? params.delta : "";
        const field = typeof params.field === "string" ? params.field : "text";
        if (!turn || !rawItemId || !delta) return;
        const entry = turn.items.get(rawItemId);
        if (!entry || entry.completed) return;
        entry.text += delta;
        if (field === "output" || entry.item.type === "commandExecution") {
          this.#emitEvent({
            type: "item.updated",
            turnId: turn.hostTurnId,
            itemId: entry.itemId,
            update: { type: "output.append", text: delta },
          });
        } else {
          this.#emitEvent({
            type: "item.updated",
            turnId: turn.hostTurnId,
            itemId: entry.itemId,
            update: { type: "text.append", text: delta },
          });
        }
        break;
      }
      case "item/completed": {
        const turn = this.#activeTurn;
        const payload = params.item as MspItemPayload | undefined;
        if (!turn || !payload) return;
        const mapped = this.#mapMspItem(payload);
        if (!mapped) return;
        const existing = turn.items.get(payload.itemId);
        if (!existing) {
          this.#emitEvent({ type: "item.started", turnId: turn.hostTurnId, item: mapped });
        } else {
          existing.completed = true;
        }
        const outcome: HostItemOutcome =
          payload.status === "failed"
            ? {
                status: "failed",
                error: { code: "nativeFailure", message: "Item failed", retryable: false },
              }
            : payload.status === "cancelled"
              ? { status: "cancelled" }
              : { status: "succeeded" };
        const snapshot: HostItemSnapshot = { item: mapped, outcome };
        turn.itemSnapshots.push(snapshot);
        this.#emitEvent({ type: "item.completed", turnId: turn.hostTurnId, snapshot });
        break;
      }
      case "turn/completed": {
        const turn = this.#activeTurn;
        if (!turn || turn.settled) return;
        const terminal = typeof params.terminal === "string" ? params.terminal : "completed";
        const nativeTurnId = typeof params.turnId === "string" ? params.turnId : turn.nativeTurnId;
        const nativeTurnRef = nativeTurnId ? this.#toNativeTurnRef(nativeTurnId) : undefined;
        const outcome: TurnOutcome =
          terminal === "cancelled"
            ? { status: "cancelled" }
            : terminal === "failed"
              ? {
                  status: "failed",
                  error: {
                    code: "nativeFailure",
                    message:
                      typeof (params.error as { message?: unknown } | undefined)?.message ===
                      "string"
                        ? String((params.error as { message: string }).message)
                        : "Muse turn failed",
                    retryable: false,
                  },
                }
              : { status: "succeeded" };
        this.#settleTurn(turn, outcome, nativeTurnRef);
        break;
      }
      default:
        break;
    }
  }

  async #handleServerRequest(method: string, rawParams: unknown): Promise<Record<string, unknown>> {
    const turn = this.#activeTurn;
    if (!turn) return {};

    if (method === "approval/request") {
      const params = rawParams as MspApprovalRequestPayload;
      const interactionId = hostInteractionIdSchema.parse(`approval-${params.approvalId}`);
      const actions: HostApprovalAction[] = (params.availableChoices ?? []).map((choice) => ({
        id: choice.choiceId,
        label: choice.label,
        effect: toHostApprovalEffect(choice.decision, choice.scope),
      }));
      if (actions.length === 0) return {};
      const interaction: HostApprovalInteraction = {
        type: "approval",
        interactionId,
        turnId: turn.hostTurnId,
        title: `Allow ${params.toolName}`,
        ...(params.reviewerReason
          ? { description: params.reviewerReason }
          : params.rawArgs
            ? { description: params.rawArgs }
            : {}),
        subject: { type: "nativeAction" },
        actions,
      };
      this.#pendingInteractions.set(interactionId, {
        kind: "approval",
        interaction,
        approvalId: params.approvalId,
        requirementId: params.currentRequirementId,
      });
      this.#outputs.emit({ kind: "interaction", interaction });
      return {};
    }

    if (method === "userInput/request") {
      const params = rawParams as MspUserInputRequestPayload;
      const interactionId = hostInteractionIdSchema.parse(`input-${params.userInputId}`);
      const questions: HostQuestion[] = (params.questions ?? []).map((q) => {
        const options = q.options ?? [];
        if (options.length > 0) {
          const multiple =
            typeof q.selection === "string"
              ? q.selection.toLowerCase().includes("multi")
              : String(q.selection?.kind ?? "")
                  .toLowerCase()
                  .includes("multi");
          return {
            id: q.id,
            type: "choice" as const,
            prompt: q.question,
            options: options.map((opt) => ({
              value: opt.label,
              label: opt.label,
              ...(opt.description ? { description: opt.description } : {}),
            })),
            multiple,
            allowOther: true,
            optional: false,
          };
        }
        return {
          id: q.id,
          type: "text" as const,
          prompt: q.question,
          multiline: false,
          secret: false,
          optional: false,
        };
      });
      if (questions.length === 0) return {};
      const interaction: HostQuestionInteraction = {
        type: "question",
        interactionId,
        turnId: turn.hostTurnId,
        questions,
      };
      this.#pendingInteractions.set(interactionId, {
        kind: "question",
        interaction,
        userInputId: params.userInputId,
        questions: params.questions,
      });
      this.#outputs.emit({ kind: "interaction", interaction });
      return {};
    }

    return {};
  }

  #ensureTurnStarted(turn: ActiveTurnState): void {
    if (turn.startedEmitted || turn.settled) return;
    turn.startedEmitted = true;
    this.#emitEvent({ type: "turn.started", turnId: turn.hostTurnId });
  }

  #settleTurn(
    turn: ActiveTurnState,
    outcome: TurnOutcome,
    nativeTurnRef?: ReturnType<typeof nativeTurnRefSchema.parse>,
  ): void {
    if (turn.settled) return;
    this.#ensureTurnStarted(turn);
    turn.settled = true;
    const unfinishedOutcome: HostItemOutcome =
      outcome.status === "failed"
        ? { status: "failed", error: outcome.error }
        : outcome.status === "cancelled"
          ? { status: "cancelled", ...(outcome.reason ? { reason: outcome.reason } : {}) }
          : { status: "succeeded" };
    for (const entry of turn.items.values()) {
      if (entry.completed) continue;
      entry.completed = true;
      const item =
        entry.item.type === "agentMessage" || entry.item.type === "reasoning"
          ? { ...entry.item, text: entry.text }
          : entry.item.type === "commandExecution"
            ? { ...entry.item, output: entry.text }
            : entry.item;
      const snapshot: HostItemSnapshot = { item, outcome: unfinishedOutcome };
      turn.itemSnapshots.push(snapshot);
      this.#emitEvent({ type: "item.completed", turnId: turn.hostTurnId, snapshot });
    }
    this.#closePendingInteractionsForTurn(turn.hostTurnId, "cancelled");
    this.#activeTurn = null;
    if (nativeTurnRef) {
      this.#turns.push({
        nativeTurnRef,
        input: turn.input,
        items: turn.itemSnapshots,
        outcome,
      });
    }
    this.#emitEvent({
      type: "turn.completed",
      turnId: turn.hostTurnId,
      ...(nativeTurnRef ? { nativeTurnRef } : {}),
      outcome,
    });
    turn.resolveDone();
  }

  #handleNotificationError(error: unknown, method: string): void {
    if (this.#closed || this.#faulted) return;
    this.#faulted = true;
    const harnessError: HarnessError = {
      code: "protocolError",
      message: `Failed to process MSP notification '${method}': ${error instanceof Error ? error.message : String(error)}`,
      retryable: false,
    };
    const turn = this.#activeTurn;
    if (turn) {
      this.#settleTurn(turn, { status: "failed", error: harnessError });
    }
    this.#emitEvent({ type: "session.faulted", error: harnessError });
    this.#outputs.end();
  }

  #closePendingInteractionsForTurn(
    turnId: HostTurnId,
    reason: "responded" | "cancelled" | "expired" | "superseded",
  ): void {
    for (const [id, entry] of this.#pendingInteractions) {
      if (entry.interaction.turnId === turnId) {
        this.#pendingInteractions.delete(id);
        this.#emitEvent({ type: "interaction.closed", interactionId: id, turnId, reason });
      }
    }
  }

  #handleProcessExit(info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string;
  }): void {
    if (this.#closed || this.#faulted) return;
    this.#faulted = true;
    const error: HarnessError = {
      code: "processExited",
      message: `muse serve exited unexpectedly (${info.code !== null ? `code ${info.code}` : `signal ${info.signal ?? "unknown"}`})`,
      retryable: false,
      ...(info.stderrTail ? { stderrTail: info.stderrTail } : {}),
    };
    const turn = this.#activeTurn;
    if (turn) {
      this.#settleTurn(turn, { status: "failed", error });
    }
    this.#emitEvent({ type: "session.faulted", error });
    this.#outputs.end();
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    return {
      ok: true,
      value: {
        turns: [...this.#turns],
        state: { ...this.#state },
      },
    };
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
    command:
      | TurnStartCommand
      | TurnSteerCommand
      | TurnCancelCommand
      | InteractionRespondCommand
      | ModelSelectCommand
      | ThinkingSelectCommand
      | PermissionModeSelectCommand,
  ): Promise<HarnessResult<unknown>> {
    if (this.#closed || this.#faulted || !this.#sessionId) {
      return {
        ok: false,
        error: { code: "invalidState", message: "Muse session is not open", retryable: false },
      };
    }

    switch (command.type) {
      case "turn.start": {
        if (this.#activeTurn) {
          return {
            ok: false,
            error: {
              code: "sessionBusy",
              message: "Another Muse turn is already running",
              retryable: true,
            },
          };
        }
        let resolveDone!: () => void;
        const done = new Promise<void>((resolve) => {
          resolveDone = resolve;
        });
        const turn: ActiveTurnState = {
          hostTurnId: command.turnId,
          nativeTurnId: null,
          input: command.input,
          items: new Map(),
          itemSnapshots: [],
          startedEmitted: false,
          settled: false,
          done,
          resolveDone,
        };
        this.#activeTurn = turn;

        try {
          const commandId = generateUuidV7();
          const result = await this.#client.request<{ turnId?: string }>("turn/start", {
            commandId,
            sessionId: this.#sessionId,
            input: command.input.map((part) => ({ type: "text", text: part.text })),
            ...(this.#reasoningEffort ? { reasoningEffort: this.#reasoningEffort } : {}),
          });
          if (typeof result?.turnId === "string") {
            turn.nativeTurnId = result.turnId;
          }
          this.#ensureTurnStarted(turn);
          return { ok: true, value: { turnId: command.turnId } };
        } catch (error) {
          const harnessError = toHarnessError(error, this.#client.stderrTail, "turn.start");
          if (error instanceof MspRpcError && !turn.startedEmitted && !turn.settled) {
            turn.settled = true;
            if (this.#activeTurn === turn) this.#activeTurn = null;
            turn.resolveDone();
            return { ok: false, error: harnessError };
          }
          this.#settleTurn(turn, { status: "failed", error: harnessError });
          return { ok: false, error: harnessError };
        }
      }

      case "turn.steer": {
        const turn = this.#activeTurn;
        if (!turn || turn.hostTurnId !== command.turnId || !turn.nativeTurnId) {
          return {
            ok: false,
            error: {
              code: "invalidState",
              message: "No matching active Muse turn to steer",
              retryable: false,
            },
          };
        }
        try {
          await this.#client.request("turn/steer", {
            commandId: generateUuidV7(),
            sessionId: this.#sessionId,
            turnId: turn.nativeTurnId,
            input: command.input.map((part) => ({ type: "text", text: part.text })),
          });
          return { ok: true, value: { accepted: true } };
        } catch (error) {
          return { ok: false, error: toHarnessError(error, this.#client.stderrTail, "turn.steer") };
        }
      }

      case "turn.cancel": {
        const turn = this.#activeTurn;
        if (!turn || turn.hostTurnId !== command.turnId) {
          return {
            ok: false,
            error: {
              code: "invalidState",
              message: "No matching active Muse turn to cancel",
              retryable: false,
            },
          };
        }
        try {
          await this.#client.request("turn/cancel", {
            commandId: generateUuidV7(),
            sessionId: this.#sessionId,
            ...(turn.nativeTurnId ? { turnId: turn.nativeTurnId } : {}),
          });
          return { ok: true, value: { cancellationRequested: true } };
        } catch (error) {
          return {
            ok: false,
            error: toHarnessError(error, this.#client.stderrTail, "turn.cancel"),
          };
        }
      }

      case "interaction.respond": {
        const pending = this.#pendingInteractions.get(command.interactionId);
        if (!pending) {
          return {
            ok: false,
            error: {
              code: "invalidRequest",
              message: "Interaction not found or already closed",
              retryable: false,
            },
          };
        }
        try {
          if (pending.kind === "approval") {
            if (command.response.type !== "approval") {
              return {
                ok: false,
                error: {
                  code: "invalidRequest",
                  message: "Expected approval response",
                  retryable: false,
                },
              };
            }
            const validationError = validateHostApprovalResponse(
              pending.interaction,
              command.response,
            );
            if (validationError) {
              return { ok: false, error: validationError };
            }
            await this.#client.request("approval/decide", {
              commandId: generateUuidV7(),
              sessionId: this.#sessionId,
              approvalId: pending.approvalId,
              choiceId: command.response.actionId,
              requirementId: pending.requirementId,
            });
          } else {
            if (command.response.type !== "question") {
              return {
                ok: false,
                error: {
                  code: "invalidRequest",
                  message: "Expected question response",
                  retryable: false,
                },
              };
            }
            const validationError = validateHostQuestionResponse(
              pending.interaction,
              command.response,
            );
            if (validationError) {
              return { ok: false, error: validationError };
            }
            if (command.response.cancelled) {
              await this.#client.request("userInput/cancel", {
                commandId: generateUuidV7(),
                sessionId: this.#sessionId,
                userInputId: pending.userInputId,
              });
            } else {
              const answers = pending.questions.map((question) => {
                const values =
                  command.response.type === "question"
                    ? (command.response.answers[question.id] ?? [])
                    : [];
                const hasOptions = (question.options?.length ?? 0) > 0;
                return hasOptions
                  ? {
                      questionId: question.id,
                      ...(values.length > 1
                        ? { selectedLabels: values }
                        : values[0] !== undefined
                          ? { selectedLabel: values[0] }
                          : {}),
                    }
                  : {
                      questionId: question.id,
                      freeText: values.join("\n"),
                    };
              });
              await this.#client.request("userInput/answer", {
                commandId: generateUuidV7(),
                sessionId: this.#sessionId,
                userInputId: pending.userInputId,
                answers,
              });
            }
          }
          this.#pendingInteractions.delete(command.interactionId);
          this.#emitEvent({
            type: "interaction.closed",
            interactionId: command.interactionId,
            turnId: pending.interaction.turnId,
            reason: "responded",
          });
          return { ok: true, value: { accepted: true } };
        } catch (error) {
          return {
            ok: false,
            error: toHarnessError(error, this.#client.stderrTail, "interaction.respond"),
          };
        }
      }

      case "model.select": {
        try {
          await this.#client.request("session/setModel", {
            commandId: generateUuidV7(),
            sessionId: this.#sessionId,
            model: { modelId: command.model.id },
          });
          this.#state = { ...this.#state, effectiveModel: command.model };
          this.#emitEvent({ type: "session.state.changed", state: { ...this.#state } });
          return { ok: true, value: { completed: true } };
        } catch (error) {
          return {
            ok: false,
            error: toHarnessError(error, this.#client.stderrTail, "model.select"),
          };
        }
      }

      case "thinking.select": {
        try {
          await this.#client.request("session/setReasoningEffort", {
            commandId: generateUuidV7(),
            sessionId: this.#sessionId,
            reasoningEffort: command.thinkingOptionId,
          });
          this.#reasoningEffort = command.thinkingOptionId;
          this.#state = { ...this.#state, effectiveThinkingOptionId: command.thinkingOptionId };
          this.#emitEvent({ type: "session.state.changed", state: { ...this.#state } });
          return { ok: true, value: { completed: true } };
        } catch (error) {
          return {
            ok: false,
            error: toHarnessError(error, this.#client.stderrTail, "thinking.select"),
          };
        }
      }

      case "permissionMode.select": {
        try {
          await this.#client.request("session/setApprovalMode", {
            commandId: generateUuidV7(),
            sessionId: this.#sessionId,
            mode: command.permissionModeId,
          });
          this.#state = {
            ...this.#state,
            effectivePermissionModeId: command.permissionModeId,
          };
          this.#emitEvent({ type: "session.state.changed", state: { ...this.#state } });
          return { ok: true, value: { completed: true } };
        } catch (error) {
          return {
            ok: false,
            error: toHarnessError(error, this.#client.stderrTail, "permissionMode.select"),
          };
        }
      }
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    if (this.#activeTurn && !this.#activeTurn.settled) {
      this.#settleTurn(this.#activeTurn, { status: "cancelled", reason: "Session closed" });
    }
    this.#closed = true;
    const sessionId = this.#sessionId;
    if (sessionId && !this.#client.isClosed) {
      await this.#client
        .request("session/leave", { commandId: generateUuidV7(), sessionId }, 2_000)
        .catch(() => undefined);
    }
    await this.#client.close();
    this.#outputs.end();
    this.#options.onClose();
  }
}
