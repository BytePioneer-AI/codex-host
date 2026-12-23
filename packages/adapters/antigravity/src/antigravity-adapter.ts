import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import type {
  AvailableCommand,
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import {
  HarnessOutputChannel,
  sanitizeDiagnosticTail,
  validateHostApprovalResponse,
  validateHostQuestionResponse,
  type HarnessAdapter,
  type HarnessCommandCapability,
  type HarnessError,
  type HarnessInspection,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionCapabilities,
  type HarnessSessionState,
  type HarnessSubagentCapability,
  type HostCommand,
  type HostEvent,
  type HostAgentMessageItem,
  type HostInteraction,
  type HostItemOutcome,
  type HostThreadSnapshot,
  type HostUsage,
  type InspectHarnessAccountInput,
  type InspectHarnessInput,
  type OpenSessionInput,
  type ReadThreadSnapshotInput,
  type TurnOutcome,
  type TurnStartCommand,
  type TurnStartAccepted,
  type TurnSteerCommand,
  type TurnSteerAccepted,
  type TurnCancelCommand,
  type TurnCancelAccepted,
  type InteractionRespondCommand,
  type InteractionRespondAccepted,
  type ModelSelectCommand,
  type ModelSelectCompleted,
  type ThinkingSelectCommand,
  type ThinkingSelectCompleted,
  type PermissionModeSelectCommand,
  type PermissionModeSelectCompleted,
} from "@codexhost/harness-adapter";
import { commandInvocation } from "@codexhost/harness-discovery";
import {
  harnessIdSchema,
  harnessPermissionModeIdSchema,
  hostInteractionIdSchema,
  hostItemIdSchema,
  hostTurnIdSchema,
  type HarnessCommandCatalog,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessPermissionModeId,
  type HarnessThinkingOptionId,
  type HostTurnId,
  type NativeSessionRef,
  type NativeTurnRef,
} from "@codexhost/shared-contracts";
import { AntigravityAuthController, type AntigravityAuthDependencies } from "./antigravity-auth.js";
import { AntigravityAcpTransport } from "./acp-transport.js";
import {
  ANTIGRAVITY_MIN_ACP_VERSION,
  AntigravityTransportError,
  type AntigravityAcpAvailableModel,
  type AntigravityAcpConfigOption,
  type AntigravityAcpEvent,
  type AntigravityAcpSessionOpenResult,
  type AntigravityAcpTransportLike,
  type AntigravityAcpTransportOptions,
  type AntigravityPromptInputPart,
  type AntigravityPromptResult,
  type AntigravityPromptUsage,
} from "./acp-types.js";
import {
  AntigravityToolTracker,
  buildAcpElicitationResponse,
  buildAcpPermissionResponse,
  buildLiveCommandCatalog,
  compactionItemId,
  compactionOutcome,
  projectAcpApprovalInteraction,
  projectAcpQuestionInteraction,
  projectReplayedEventsToTurns,
} from "./acp-projection.js";
import { AntigravitySessionUsageTracker } from "./acp-usage.js";
import {
  AntigravityBackgroundWaitDetector,
  readLatestAntigravityTranscriptTail,
} from "./background-wait.js";
import { resolveAntigravityExecutable } from "./command.js";
import { forkAntigravitySession, nativeConversationDbPath, validNativeSessionRef } from "./fork.js";
import {
  normalizeAntigravityStoredModelRef,
  parseAntigravityModels,
  parseAntigravityAcpModelCatalog,
  readAcpEffectiveModelState,
  recoverAntigravityStoredThinkingOption,
  resolveAntigravityAcpModelSelection,
  splitAntigravityModelAndEffort,
} from "./model-catalog.js";
import { AntigravityWakeObserver } from "./wake-observer.js";
import { AntigravityReplyBoundaries } from "./reply-boundaries.js";
import {
  readNativeGenericToolOutputSync,
  readNativeHistory,
  readNativeStepWatermark,
  readNativeTurnCompactions,
} from "./native-replay.js";
import { normalizeAntigravityNativeTitle, readNativeSessionTitle } from "./native-title.js";
import {
  observeNativeSteerInput,
  observeNativeTurnCount,
  readNativeMaxStepIndex,
  readNativeTurnCount,
} from "./native-turn-boundaries.js";
import {
  isTimestampInPromptWindows,
  mergePromptWindows,
  readPromptWindows,
  savePromptWindows,
  type AntigravityPromptWindow,
} from "./prompt-windows.js";
import {
  ANTIGRAVITY_DEFAULT_PERMISSION_MODE_ID,
  ANTIGRAVITY_PERMISSION_MODE_CATALOG,
  decodeAntigravityPermissionModeId,
} from "./permission-modes.js";
import {
  fetchAntigravityQuota,
  probeAntigravityAcpTier,
  projectAntigravityQuota,
  type AntigravityQuotaReading,
  type AntigravityQuotaSnapshot,
} from "./quota.js";
import { readNativeDbFingerprint } from "./native-db-fingerprint.js";
import { rollbackAntigravityLastTurn } from "./rollback.js";
import { AntigravityScheduleTracker } from "./schedule-tracker.js";
import { AntigravitySessionImport } from "./session-import.js";
import * as skillDiscovery from "./skill-discovery.js";
import { ANTIGRAVITY_COMMAND_CATALOG, parseAndFormatAntigravityCommand } from "./slash-commands.js";
import {
  AntigravitySubagents,
  readNativeSubagentStatus,
  readRunningNativeSubagentIds,
} from "./subagents.js";
import { readSubagentTranscript } from "./subagent-transcript.js";
import { antigravityHome, createAntigravityUsageStatistics } from "./usage-statistics.js";

const harnessId = harnessIdSchema.parse("antigravity");
const SKIP = "dangerously-skip-permissions";
export const QUOTA_REFRESH_COOLDOWN_MS = 300_000;
export const QUOTA_REFRESH_MAX_BACKOFF_MS = 3_600_000;
export const DETACHED_TOOL_CALL_IDLE_TTL_MS = 10 * 60_000;
export const EMPTY_MODEL_CATALOG_RETRY_DELAY_MS = 400;
const QUOTA_BACKOFF_MAX_EXPONENT = 4;
const QUOTA_SEVERE_ERROR_PATTERN = /\b(?:429|403)\b|RESOURCE_EXHAUSTED|PERMISSION_DENIED/iu;
const COMPACTION_SYNC_DEBOUNCE_MS = 120;

export const antigravitySessionCapabilities: HarnessSessionCapabilities = {
  configuration: {
    selectModel: true,
    selectThinkingOption: true,
    selectPermissionMode: true,
    permissionModeScope: "live",
  },
  history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: true },
  subagents: { observe: true, readTranscript: true },
  autonomousTurns: { observe: true },
  confirmedSteer: "text",
};
export interface AntigravityAdapterOptions {
  command?: string;
  environment?: NodeJS.ProcessEnv;
  authSlotsDir?: string;
  authDependencies?: AntigravityAuthDependencies;
  inspectTimeoutMs?: number;
  commandTimeoutMs?: number;
  closeTimeoutMs?: number;
  printTimeout?: string;
  toolOutputLimit?: number;
  subagentObservationTimeoutMs?: number;
  detachedToolCallIdleTtlMs?: number;
  turnCleanupWaitMs?: number;
  emptyModelCatalogRetryDelayMs?: number;
  backgroundWaitSettleMs?: number;
  backgroundWaitFallbackMs?: number;
  backgroundWaitRetryDelaysMs?: readonly number[];
  steerConfirmationTimeoutMs?: number;
  createTransport?: (options: AntigravityAcpTransportOptions) => AntigravityAcpTransportLike;
}
function antigravityTranscriptPath(nativeSessionId: string, home: string): string {
  return path.join(
    home,
    ".gemini",
    "antigravity-cli",
    "brain",
    nativeSessionId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}
function findModelConfigOption(
  configOptions: readonly AntigravityAcpConfigOption[],
): AntigravityAcpConfigOption | undefined {
  return configOptions.find((entry) => entry.category === "model" || entry.id === "model");
}
function emptyModelCatalogError(): AntigravityTransportError {
  return new AntigravityTransportError(
    "unavailable",
    "Antigravity did not return model configuration (upstream network or service may be temporarily unavailable)",
  );
}
async function waitWithAbort(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  if (delayMs <= 0) return true;
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(!signal.aborted);
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
function ok<T>(value: T): HarnessResult<T> {
  return { ok: true, value };
}
function err(code: HarnessError["code"], message: string, retryable = false): HarnessResult<never> {
  return { ok: false, error: { code, message, retryable } };
}
export function normalizeAntigravityError(error: unknown): HarnessError {
  if (error instanceof AntigravityTransportError)
    return {
      code: error.toHarnessErrorCode(),
      message: sanitizeDiagnosticTail(error.message),
      retryable: error.retryable,
      ...(error.diagnostic ? { diagnostic: sanitizeDiagnosticTail(error.diagnostic) } : {}),
    };
  const message = sanitizeDiagnosticTail(error instanceof Error ? error.message : String(error));
  const code = (error as NodeJS.ErrnoException)?.code;
  return {
    code:
      code === "ENOENT"
        ? "notInstalled"
        : /authenticat|sign.?in|login|credential/iu.test(message)
          ? "authenticationRequired"
          : "nativeFailure",
    message,
    retryable: false,
  };
}
function runCli(
  executable: string,
  args: readonly string[],
  cwd: string,
  environment: NodeJS.ProcessEnv,
  timeout: number,
  signal: AbortSignal,
): Promise<string> {
  const invocation = commandInvocation(executable, [...args], environment);
  return new Promise((resolve, reject) => {
    execFile(
      invocation.command,
      invocation.arguments,
      {
        cwd,
        env: environment,
        timeout,
        signal,
        killSignal: "SIGKILL",
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}
function runQuotaCli(
  executable: string,
  args: readonly string[],
  cwd: string,
  environment: NodeJS.ProcessEnv,
  timeout: number,
  signal: AbortSignal,
  onStderr?: (stderr: string) => void,
): Promise<string> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  const invocation = commandInvocation(executable, [...args], environment);
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.command, invocation.arguments, {
      cwd,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const maxBytes = 4 * 1024 * 1024;
    const maxStderrChars = 64 * 1024;
    const finish = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (stderr) onStderr?.(stderr);
      done();
    };
    const onAbort = () => {
      child.kill("SIGKILL");
      finish(() => reject(signal.reason ?? new Error("Aborted")));
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new Error("Antigravity quota command timed out")));
    }, timeout);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      finish(() => reject(error));
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (settled || stderr.length >= maxStderrChars) return;
      stderr += chunk.slice(0, maxStderrChars - stderr.length);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled) return;
      stdout += chunk;
      if (Buffer.byteLength(stdout, "utf8") > maxBytes) {
        child.kill("SIGKILL");
        finish(() => reject(new Error("Antigravity quota output exceeded 4 MiB")));
        return;
      }
      if (stdout.includes("\n") && stdout.includes('"command_result"')) {
        for (const line of stdout.split(/\r?\n/u).slice(0, -1)) {
          if (line.includes('"command_result"')) {
            const exitTimer = setTimeout(() => {
              child.kill("SIGKILL");
            }, 2_000);
            exitTimer.unref?.();
            child.once("close", () => clearTimeout(exitTimer));
            child.unref();
            finish(() => resolve(stdout));
            return;
          }
        }
      }
    });
    child.on("close", (code) => {
      if (code === 0) finish(() => resolve(stdout));
      else finish(() => reject(new Error(`Antigravity quota exited with code ${code ?? "null"}`)));
    });
  });
}
interface RequestedConfiguration {
  model?: HarnessModelRef | undefined;
  thinkingOptionId?: HarnessThinkingOptionId | undefined;
  permissionModeId?: HarnessPermissionModeId | undefined;
}
interface SessionOptions extends RequestedConfiguration {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  nativeRef?: NativeSessionRef;
  unattended: boolean;
  adapter: AntigravityAdapterOptions;
  knownCatalog?: () => HarnessModelCatalog | undefined;
  quota: SessionQuota;
  liveAccount?: () => Promise<string | undefined>;
  onClosed(session: AntigravitySession): void;
}
/** The Adapter's account-wide quota cache, projected for one Session's Model. */
interface SessionQuota {
  read(modelId: string | undefined): AntigravityQuotaSnapshot | null;
  refresh(options?: { activeTurn?: boolean }): void;
}
interface DetachedToolCallActivity {
  detachedAtMs: number;
  lastUpdatedAtMs: number;
}
type AntigravityToolEvent = Extract<AntigravityAcpEvent, { type: "tool.call" | "tool.update" }>;
interface PendingSubagentLookup {
  event: AntigravityToolEvent;
  timer: ReturnType<typeof setTimeout>;
}
const SUBAGENT_NATIVE_LOOKUP_RETRY_DELAYS_MS = [50, 150, 350, 750] as const;
interface ActiveTurn {
  turnId: HostTurnId;
  cancelled: boolean;
  ended: boolean;
  promptPhase: "notSubmitted" | "submitted" | "returned";
  readonly accounting: AbortController;
  readonly steerConfirmAbort: AbortController;
  submittedAtMs?: number;
  lastSubmittedAtMs?: number;
  expectedInputs?: number;
  returnedAtMs?: number;
  steered?: boolean;
  promptChain?: Promise<AntigravityPromptResult>[];
  firstOutputAtMs?: number;
  hasToolCalls?: boolean;
  dbPath?: string;
  compactionAfterStep?: number;
  compactionDbFingerprint?: string | undefined;
  compactionWork?: Promise<void> | undefined;
  compactionDirty?: boolean | undefined;
  compactionForce?: boolean | undefined;
  compactionTimer?: ReturnType<typeof setTimeout> | undefined;
  compactionLastSyncAtMs?: number | undefined;
  readonly emittedCompactions: Set<number>;
  tracker?: AntigravityToolTracker;
  backgroundWait?: AntigravityBackgroundWaitDetector;
  parkedOnSchedule?: boolean;
  wakeInteraction?: boolean;
  pendingSubagentLookups?: Map<string, PendingSubagentLookup>;
  detachedToolCallIds: Map<string, DetachedToolCallActivity>;
  replyBoundaries?: AntigravityReplyBoundaries;
  readonly replyItems: HostAgentMessageItem[];
  readonly openReplies: Set<HostAgentMessageItem>;
  replyCursor: number;
  nativeReplyCursor: number;
  textItem?:
    | HostAgentMessageItem
    | {
        type: "reasoning";
        itemId: ReturnType<typeof hostItemIdSchema.parse>;
        text: string;
      }
    | undefined;
}
interface PendingInteraction {
  owner: ActiveTurn;
  toolCallId?: string;
  interaction: HostInteraction;
  respond(
    command: InteractionRespondCommand,
  ): RequestPermissionResponse | CreateElicitationResponse;
  resolve(value: RequestPermissionResponse | CreateElicitationResponse): void;
  cancelValue: RequestPermissionResponse | CreateElicitationResponse;
}
export class AntigravitySession implements HarnessSession {
  readonly harnessId = harnessId;
  readonly capabilities: HarnessSessionCapabilities = ((session: AntigravitySession) => ({
    ...antigravitySessionCapabilities,
    nativeAutoTitle: true,
    // Read live: agy acp (>= 1.5.0) accepts concurrent session/prompt steering only while
    // a prompt is submitted and not yet cancelled or responded.
    get steer(): boolean {
      return session.#canSteer();
    },
  }))(this);
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly outputs = this.#channel.outputs;
  readonly #options: SessionOptions;
  readonly #subagents: AntigravitySubagents;
  readonly #schedules = new AntigravityScheduleTracker();
  #state: HarnessSessionState = {};
  #requested: RequestedConfiguration;
  #explicitThinkingRequested = false;
  #transport: AntigravityAcpTransportLike | undefined;
  #startupCleanup: "released" | "uncertain" | undefined;
  #opening: Promise<void> | undefined;
  #transportAccount: string | undefined;
  #availableModels: AntigravityAcpAvailableModel[] = [];
  #configOptions: AntigravityAcpConfigOption[] = [];
  #catalog: HarnessModelCatalog | undefined;
  #commands: HarnessCommandCatalog = ANTIGRAVITY_COMMAND_CATALOG;
  #commandsGeneration = 0;
  #commandsReadyGeneration = 0;
  readonly #commandsStateWaiters = new Set<() => void>();
  // Null means a raw count increase alone cannot identify the next prompt.
  #confirmedCount: number | null = null;
  #lastTurnCompletedAtMs: number | undefined;
  readonly #confirmedCheckpoints = new Set<string>();
  #active: ActiveTurn | undefined;
  #wakes: AntigravityWakeObserver | undefined;
  #postPromptWake = false;
  // Intervals during which a prompt chain was in flight on ACP; wakes started inside
  // any window streamed into that user Turn and must not be split or republished.
  #promptWindows: AntigravityPromptWindow[] = [];
  #unsavedPromptWindows: AntigravityPromptWindow[] = [];
  #promptWindowWrites: Promise<void> = Promise.resolve();
  #toolOwners = new Map<string, ActiveTurn>();
  #settledToolCallIds = new Set<string>();
  #pending = new Map<string, PendingInteraction>();
  #usage: AntigravitySessionUsageTracker | undefined;
  #usageWork: Promise<void> | undefined;
  #usageDirty = false;
  #usageRetry: ReturnType<typeof setTimeout> | undefined;
  #usageTurnId: HostTurnId | undefined;
  #lastUsageKey: string | undefined;
  #lastUsageComplete: boolean | undefined;
  #lastUsageTurnId: HostTurnId | undefined;
  #abort = new AbortController();
  #closed = false;
  #faulted = false;
  #closing: Promise<void> | undefined;
  #configurationQueue: Promise<void> | undefined;
  #historyOperation = false;
  #creditsModelId: string | undefined;
  // A native title must never reach the Host before the first session.state.changed
  // commits the new Session's nativeRef; #pendingTitle holds it until then.
  #statePublished = false;
  #pendingTitle: string | undefined;
  #publishedTitle: string | undefined;
  #titleReadWork: Promise<void> | undefined;

  constructor(options: SessionOptions) {
    this.#options = options;
    if (options.nativeRef) this.#state = { nativeRef: options.nativeRef };
    this.#requested = {
      model: options.model,
      thinkingOptionId: options.thinkingOptionId,
      permissionModeId: options.permissionModeId,
    };
    this.#creditsModelId = options.model?.id;
    this.#subagents = new AntigravitySubagents({
      parentId: () => this.nativeRef?.nativeSessionId,
      cwd: options.cwd,
      home: antigravityHome(options.environment),
      outputLimit: options.adapter.toolOutputLimit ?? 64_000,
      observationTimeoutMs: options.adapter.subagentObservationTimeoutMs ?? 30_000,
      emit: (event) => this.#emit(event),
    });
    if (options.nativeRef) void this.#refreshStoredTitle(options.nativeRef.nativeSessionId);
  }
  get initialState(): HarnessSessionState {
    return { ...this.#state };
  }
  modelCatalog(): HarnessModelCatalog | undefined {
    return this.#catalog;
  }
  get initialUsage(): HostUsage | null {
    return this.#usage?.currentUsage() ?? null;
  }
  get nativeRef(): NativeSessionRef | undefined {
    return this.#state.nativeRef;
  }
  get failedStartupReleased(): boolean {
    return this.#startupCleanup === "released";
  }
  #hasPendingInteractionForTool(owner: ActiveTurn, toolCallId: string): boolean {
    for (const pending of this.#pending.values()) {
      if (pending.owner === owner && pending.toolCallId === toolCallId) return true;
    }
    return false;
  }
  /**
   * Read-only staleness check for idle-release gating: silent detached tools past TTL stop
   * blocking idle eviction, without synthesizing fake cancellations or dropping #toolOwners while
   * the Session stays alive.
   */
  #hasActiveDetachedWork(now = Date.now()): boolean {
    const ttlMs = this.#options.adapter.detachedToolCallIdleTtlMs ?? DETACHED_TOOL_CALL_IDLE_TTL_MS;
    for (const turn of new Set(this.#toolOwners.values())) {
      for (const [toolCallId, entry] of turn.detachedToolCallIds) {
        if (this.#hasPendingInteractionForTool(turn, toolCallId)) return true;
        if (now - entry.lastUpdatedAtMs < ttlMs) return true;
      }
    }
    return false;
  }
  get isActive(): boolean {
    return (
      !!this.#active ||
      !!this.#opening ||
      !!this.#configurationQueue ||
      this.#subagents.running ||
      this.#pending.size > 0 ||
      this.#hasActiveDetachedWork()
    );
  }
  hasBackgroundWork(): boolean {
    return (
      this.#subagents.running ||
      !!this.#wakes?.observing ||
      this.#pending.size > 0 ||
      this.#hasActiveDetachedWork() ||
      this.#schedules.hasActiveSchedules() ||
      Boolean(this.#transport?.hasParkedPrompt?.())
    );
  }
  currentPromptWindows(): AntigravityPromptWindow[] {
    const turn = this.#active;
    const activeWindow =
      turn?.promptPhase === "submitted" &&
      turn.submittedAtMs !== undefined &&
      turn.returnedAtMs === undefined
        ? [{ submittedAtMs: turn.submittedAtMs, returnedAtMs: Number.POSITIVE_INFINITY }]
        : undefined;
    return mergePromptWindows(this.#promptWindows, activeWindow);
  }
  async #readPersistedPromptWindows(nativeSessionId: string): Promise<AntigravityPromptWindow[]> {
    try {
      return await readPromptWindows(nativeSessionId, this.#options.environment);
    } catch {
      // Prompt windows are auxiliary replay metadata; degrade to unmerged wakes instead of failing open/history.
      return [];
    }
  }
  async #preparePromptWindows(nativeSessionId: string): Promise<() => AntigravityPromptWindow[]> {
    const persisted = await this.#readPersistedPromptWindows(nativeSessionId);
    return () => mergePromptWindows(persisted, this.currentPromptWindows());
  }
  #recordPromptWindow(turn: ActiveTurn, nativeSessionId: string): boolean {
    if (turn.returnedAtMs !== undefined || turn.submittedAtMs === undefined) return false;
    const returnedAtMs = Math.max(Date.now(), turn.lastSubmittedAtMs ?? turn.submittedAtMs);
    turn.returnedAtMs = returnedAtMs;
    const window = { submittedAtMs: turn.submittedAtMs, returnedAtMs };
    this.#promptWindows.push(window);
    this.#unsavedPromptWindows.push(window);
    void this.#flushPromptWindows(nativeSessionId);
    return true;
  }
  #flushPromptWindows(
    nativeSessionId: string,
    options?: { propagateError?: boolean },
  ): Promise<void> {
    const attempt = this.#promptWindowWrites.then(async () => {
      const batch = mergePromptWindows(this.#unsavedPromptWindows);
      if (!batch.length) return;
      await savePromptWindows(nativeSessionId, batch, this.#options.environment);
      const saved = new Set(batch.map((entry) => `${entry.submittedAtMs}:${entry.returnedAtMs}`));
      this.#unsavedPromptWindows = this.#unsavedPromptWindows.filter(
        (entry) => !saved.has(`${entry.submittedAtMs}:${entry.returnedAtMs}`),
      );
    });
    // Keep the shared queue healthy across transient write failures; callers like close() can still observe failure.
    this.#promptWindowWrites = attempt.catch(() => undefined);
    return options?.propagateError ? attempt : this.#promptWindowWrites;
  }
  activeForkTurnIndex(checkpointId: string, home: string): number | undefined {
    if (
      this.#active?.promptPhase === "submitted" &&
      this.#confirmedCount !== null &&
      !this.#opening &&
      !this.#configurationQueue &&
      !this.#subagents.running &&
      !this.#historyOperation &&
      !this.#closed &&
      !this.#faulted &&
      home === antigravityHome(this.#options.environment) &&
      this.#confirmedCheckpoints.has(checkpointId)
    )
      return this.#confirmedCount;
  }
  reserveHistoryOperation(): (() => void) | null {
    if (
      this.isActive ||
      this.#wakes?.observing ||
      this.#historyOperation ||
      this.#closed ||
      this.#faulted
    )
      return null;
    this.#historyOperation = true;
    return () => {
      this.#historyOperation = false;
    };
  }
  #emit(event: HostEvent): void {
    this.#channel.emit({ kind: "event", event });
  }
  #publishState(): void {
    this.#emit({ type: "session.state.changed", state: { ...this.#state } });
    if (this.#state.nativeRef) {
      this.#statePublished = true;
      const pendingTitle = this.#pendingTitle;
      this.#pendingTitle = undefined;
      if (pendingTitle !== undefined) this.#publishTitle(pendingTitle);
    }
    const modelId = this.#state.effectiveModel?.id ?? this.#requested.model?.id;
    if (modelId !== this.#creditsModelId) {
      this.#creditsModelId = modelId;
      this.#emit({ type: "session.accountCredits.changed" });
    }
  }
  #publishTitle(raw: unknown): void {
    if (this.#closed || this.#faulted) return;
    const title = normalizeAntigravityNativeTitle(raw);
    if (!title || title === this.#publishedTitle) return;
    // A created Session has no nativeRef until the first session.state.changed,
    // so an early title waits for that commit; a resumed Session is already ready.
    if (!this.#statePublished && !this.#options.nativeRef) {
      this.#pendingTitle = title;
      return;
    }
    this.#publishedTitle = title;
    this.#pendingTitle = undefined;
    this.#emit({ type: "session.title.changed", title });
  }
  async #refreshStoredTitle(nativeSessionId: string): Promise<void> {
    if (this.#closed || this.#faulted || this.#publishedTitle || this.#titleReadWork) return;
    const work = (async () => {
      const title = await readNativeSessionTitle(
        nativeSessionId,
        antigravityHome(this.#options.environment),
        this.#abort.signal,
      );
      // A realtime session_info_update wins; a stored title only fills the gap.
      if (title && !this.#publishedTitle) this.#publishTitle(title);
    })().finally(() => {
      if (this.#titleReadWork === work) this.#titleReadWork = undefined;
    });
    this.#titleReadWork = work;
    await work;
  }
  get hasActiveTurn(): boolean {
    return this.#active !== undefined;
  }
  /** Leads with the quota group that bills this Session's current Model. */
  readAccountCredits(): Promise<AntigravityQuotaSnapshot | null> {
    if (this.#closed) return Promise.resolve(null);
    this.#options.quota.refresh({ activeTurn: this.#active !== undefined });
    return Promise.resolve(this.#options.quota.read(this.#creditsModelId));
  }

  #newTransport(skipPermissions: boolean): AntigravityAcpTransportLike {
    const options: AntigravityAcpTransportOptions = {
      cwd: this.#options.cwd,
      ...(this.#options.adapter.command ? { command: this.#options.adapter.command } : {}),
      environment: this.#options.environment,
      skipPermissions,
      ...(this.#options.adapter.commandTimeoutMs !== undefined
        ? { commandTimeoutMs: this.#options.adapter.commandTimeoutMs }
        : {}),
      ...(this.#options.adapter.closeTimeoutMs !== undefined
        ? { closeTimeoutMs: this.#options.adapter.closeTimeoutMs }
        : {}),
      onFault: (error) => {
        if (this.#transport === transport) this.handleTransportFault(error);
      },
      onParkedPromptSettled: () => {
        if (this.#transport === transport && !this.#closed && !this.#faulted) {
          this.#schedules.onNonDaemonTurnSettled();
        }
      },
    };
    const transport =
      this.#options.adapter.createTransport?.(options) ?? new AntigravityAcpTransport(options);
    return transport;
  }
  async initialize(): Promise<void> {
    if (this.#transport && !this.#opening) return;
    if (this.#opening) return this.#opening;
    this.#opening = this.#open().finally(() => {
      this.#opening = undefined;
    });
    return this.#opening;
  }
  async #open(): Promise<void> {
    const delayMs = Math.max(
      0,
      this.#options.adapter.emptyModelCatalogRetryDelayMs ?? EMPTY_MODEL_CATALOG_RETRY_DELAY_MS,
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const outcome = await this.#openOnce();
      if (outcome === "ready" || this.#closed || this.#faulted) return;
      if (attempt === 0) {
        const waited = await waitWithAbort(delayMs, this.#abort.signal);
        if (!waited || this.#closed || this.#faulted) return;
        continue;
      }
      throw emptyModelCatalogError();
    }
  }
  async #releaseFailedStartupTransport(transport: AntigravityAcpTransportLike): Promise<void> {
    const released = await transport.close().then(
      () => true,
      () => false,
    );
    if (this.#transport === transport) {
      if (!released) this.#startupCleanup = "uncertain";
      else if (!this.nativeRef && !this.#options.nativeRef && this.#startupCleanup !== "uncertain")
        this.#startupCleanup = "released";
      this.#transport = undefined;
      this.#catalog = undefined;
      this.#availableModels = [];
      this.#configOptions = [];
      this.#resetCommandCatalog();
    }
  }
  async #openOnce(): Promise<"ready" | "emptyModelCatalog"> {
    if (this.#startupCleanup === "released") this.#startupCleanup = undefined;
    const skip = this.#options.unattended || this.#requested.permissionModeId === SKIP;
    const transport = this.#newTransport(skip);
    this.#transport = transport;
    this.#transportAccount = undefined;
    void this.#options.liveAccount?.().then((account) => {
      if (this.#transport === transport) this.#transportAccount = account;
    });
    const previousState = this.#state;
    try {
      await transport.initialize();
      if (this.#closed || this.#faulted) {
        await transport.close();
        return "ready";
      }
      const ref = this.nativeRef ?? this.#options.nativeRef;
      const { opened } = await transport.openSession({
        kind: ref ? "resume" : "create",
        ...(ref ? { sessionId: ref.nativeSessionId } : {}),
        cwd: this.#options.cwd,
      });
      if (ref && opened.sessionId !== ref.nativeSessionId)
        throw new AntigravityTransportError(
          "protocolError",
          "Antigravity resumed a different native Session",
        );
      if (this.#closed || this.#faulted) {
        await transport.close();
        return "ready";
      }
      if (
        !validNativeSessionRef(
          { harnessId, nativeSessionId: opened.sessionId, formatVersion: 1 },
          harnessId,
        )
      )
        throw new AntigravityTransportError(
          "protocolError",
          "Antigravity returned an invalid native Session ID",
        );
      const modelOption = findModelConfigOption(opened.configOptions ?? []);
      if (modelOption ? modelOption.options.length === 0 : Boolean(this.#requested.model)) {
        await this.#releaseFailedStartupTransport(transport);
        return "emptyModelCatalog";
      }
      this.#applyOpened(opened, skip);
      // A transport rebuild is not proof that a previously unconfirmed write settled.
      if (!this.#wakes) {
        this.#confirmedCount = await readNativeTurnCount(
          nativeConversationDbPath(opened.sessionId, antigravityHome(this.#options.environment)),
        ).catch((error: NodeJS.ErrnoException) => (!ref && error.code === "ENOENT" ? 0 : null));
      }
      this.#initializeUsage(opened.sessionId);
      if (!this.#wakes) {
        const home = antigravityHome(this.#options.environment);
        const persistedWindows = ref
          ? await this.#readPersistedPromptWindows(opened.sessionId)
          : [];
        if (this.#closed || this.#faulted) return "ready";
        if (persistedWindows.length)
          this.#promptWindows = mergePromptWindows(persistedWindows, this.#promptWindows);
        const cursor = ref
          ? await readNativeHistory(opened.sessionId, home, {
              promptWindows: () => this.currentPromptWindows(),
            }).then(
              (value) => value.wakeWatermark,
              () => -1,
            )
          : -1;
        if (this.#closed || this.#faulted) return "ready";
        this.#wakes = new AntigravityWakeObserver({
          nativeSessionId: opened.sessionId,
          cwd: this.#options.cwd,
          home,
          cursor,
          outputLimit: this.#options.adapter.toolOutputLimit,
          canPublish: () => this.#active?.promptPhase !== "returned",
          promptWindows: () => this.#preparePromptWindows(opened.sessionId),
          streamedIntoPrompt: (startedAtMs) =>
            isTimestampInPromptWindows(startedAtMs, this.currentPromptWindows()),
          publish: (snapshot) => this.#emit({ type: "turn.autonomous.completed", snapshot }),
        });
      }
      transport.setSessionEventHandler((event) => {
        if (this.#transport === transport && !this.#closed && !this.#faulted)
          this.#sessionEvent(event);
      });
      transport.setSessionInteractionHandler({
        onPermission: (request) => this.#sessionPermission(request),
        onElicitation: (request) => this.#sessionQuestion(request),
      });
      if (this.#requested.model) {
        const applied = await this.#setModelConfig(
          this.#requested.model.id,
          this.#requested.thinkingOptionId,
        );
        if (!applied.bakedInThinking) {
          if (this.#requested.thinkingOptionId) {
            if (this.#explicitThinkingRequested) {
              await this.#setConfig("thinking", this.#requested.thinkingOptionId);
            } else {
              const desiredThinking = this.#resolveThinkingChoice(this.#requested.thinkingOptionId);
              if (desiredThinking) {
                await this.#setConfig("thinking", desiredThinking);
              }
            }
          } else if (applied.impliedThinking) {
            await this.#setConfig("thinking", applied.impliedThinking);
          } else {
            const desiredThinking = this.#resolveThinkingChoice();
            if (desiredThinking) {
              await this.#setConfig("thinking", desiredThinking);
            }
          }
        } else if (
          this.#explicitThinkingRequested &&
          this.#requested.thinkingOptionId &&
          this.#state.effectiveThinkingOptionId !== this.#requested.thinkingOptionId
        ) {
          throw new AntigravityTransportError(
            "unsupported",
            `Antigravity does not offer thinking=${this.#requested.thinkingOptionId}`,
          );
        }
      } else if (this.#requested.thinkingOptionId) {
        if (this.#explicitThinkingRequested) {
          await this.#setConfig("thinking", this.#requested.thinkingOptionId);
        } else if (this.#hasConfigChoice("thinking", this.#requested.thinkingOptionId)) {
          await this.#setConfig("thinking", this.#requested.thinkingOptionId);
        }
      }
      this.#explicitThinkingRequested = false;
      if (!skip && this.#requested.permissionModeId) {
        await transport.setMode(this.#requested.permissionModeId);
        this.#state.effectivePermissionModeId = this.#requested.permissionModeId;
        this.#setLocatorPermissionMode(this.#requested.permissionModeId);
      }
      if (!this.#configurationQueue) this.#publishState();
      if (ref) {
        const runningIds = await readRunningNativeSubagentIds(
          antigravityHome(this.#options.environment),
          opened.sessionId,
        );
        if (this.#closed || this.#faulted) return "ready";
        for (const id of runningIds) {
          const existing = this.#subagents.state(id);
          this.#subagents.track(id, {
            item: {
              type: "subagentDelegation",
              itemId: hostItemIdSchema.parse(`resume-${id}`),
              operation: "spawn",
              subagents: [
                {
                  subagentId: id,
                  nativeSubagentId: id,
                  description: existing?.description ?? "Antigravity Subagent",
                  ...(existing?.role ? { role: existing.role } : {}),
                  ...(existing?.model ? { model: existing.model } : {}),
                  ...(existing?.reasoningEffort
                    ? { reasoningEffort: existing.reasoningEffort }
                    : {}),
                  background: existing?.background ?? true,
                  status: "running",
                },
              ],
            },
            outcome: { status: "succeeded" },
          });
          if (existing?.status !== "running") {
            this.#emit({
              type: "subagent.state.changed",
              nativeSubagentId: id,
              status: "running",
            });
          }
        }
      }
      return "ready";
    } catch (error) {
      this.#state = previousState;
      await this.#releaseFailedStartupTransport(transport);
      throw error;
    }
  }
  #initializeUsage(nativeSessionId: string): void {
    if (this.#usage) return;
    this.#usage = new AntigravitySessionUsageTracker({
      nativeSessionId,
      homedir: antigravityHome(this.#options.environment),
      expectedInitialTurns: this.#confirmedCount ?? 0,
      ...(this.#state.effectiveModel ? { activeModel: this.#state.effectiveModel.id } : {}),
    });
    this.#trackUsageWork(this.#replayUsage());
  }
  #syncUsageModel(emitChange: boolean): void {
    const tracker = this.#usage;
    if (!tracker) return;
    const previous = tracker.currentUsage();
    const next = tracker.setActiveModel(this.#state.effectiveModel?.id);
    if (
      emitChange &&
      next &&
      (next.contextWindowTokens !== previous?.contextWindowTokens ||
        next.contextUsagePercent !== previous?.contextUsagePercent)
    ) {
      this.#emit({ type: "session.usage.changed", usage: next });
    }
  }
  #setLocatorPermissionMode(permissionModeId: string): void {
    const ref = this.#state.nativeRef;
    if (!ref) return;
    const locator =
      ref.locator && typeof ref.locator === "object" && !Array.isArray(ref.locator)
        ? ref.locator
        : {};
    this.#state = {
      ...this.#state,
      nativeRef: { ...ref, locator: { ...locator, permissionModeId } },
    };
  }
  #applyOpened(opened: AntigravityAcpSessionOpenResult, skip: boolean): void {
    this.#availableModels = opened.models?.availableModels
      ? [...opened.models.availableModels]
      : [];
    this.#configOptions = opened.configOptions ?? [];
    this.#catalog =
      this.#availableModels.length || this.#configOptions.some((entry) => entry.id === "model")
        ? parseAntigravityAcpModelCatalog(this.#availableModels, this.#configOptions)
        : undefined;
    const savedLocator = this.#options.nativeRef?.locator;
    const locator = {
      ...(savedLocator && typeof savedLocator === "object" && !Array.isArray(savedLocator)
        ? savedLocator
        : {}),
      executionPolicy: this.#options.unattended ? "unattended-full-access" : "default",
      permissionModeId: skip ? SKIP : (opened.modes?.currentModeId ?? "default"),
    };
    const effective = readAcpEffectiveModelState(
      this.#configOptions,
      this.#catalog,
      this.#availableModels,
    );
    if (!effective.effectiveModel && opened.models?.currentModelId) {
      const current = splitAntigravityModelAndEffort(opened.models.currentModelId);
      effective.effectiveModel = current.modelRef;
      if (current.effort) effective.effectiveThinkingOptionId = current.effort;
    }
    this.#state = {
      nativeRef: { harnessId, nativeSessionId: opened.sessionId, formatVersion: 1, locator },
      ...effective,
      effectivePermissionModeId: harnessPermissionModeIdSchema.parse(
        skip ? SKIP : (opened.modes?.currentModeId ?? "default"),
      ),
    };
    this.#syncUsageModel(false);
  }
  #applyConfig(config: AntigravityAcpConfigOption[]): void {
    this.#configOptions = config;
    if (this.#availableModels.length || config.some((entry) => entry.id === "model")) {
      try {
        this.#catalog = parseAntigravityAcpModelCatalog(this.#availableModels, config);
      } catch {
        // Keep previous catalog when partial test fixtures omit model options.
      }
    }
    const { nativeRef, effectivePermissionModeId } = this.#state;
    this.#state = {
      ...(nativeRef ? { nativeRef } : {}),
      ...(effectivePermissionModeId ? { effectivePermissionModeId } : {}),
      ...readAcpEffectiveModelState(config, this.#catalog, this.#availableModels),
    };
    this.#syncUsageModel(true);
  }
  #findConfigOption(category: "model" | "thinking"): AntigravityAcpConfigOption | undefined {
    if (category === "model") return findModelConfigOption(this.#configOptions);
    return this.#configOptions.find(
      (entry) =>
        entry.category === category || entry.id === category || entry.id === "thought_level",
    );
  }
  #hasConfigChoice(category: "model" | "thinking", value: string): boolean {
    const option = this.#findConfigOption(category);
    return !!option?.options.some((choice) => choice.value === value);
  }
  #resolveThinkingChoice(preferred?: string): string | undefined {
    if (preferred && this.#hasConfigChoice("thinking", preferred)) return preferred;
    if (!this.#state.effectiveThinkingOptionId) {
      return this.#findConfigOption("thinking")?.options.at(-1)?.value;
    }
    return undefined;
  }
  async #setModelConfig(
    requestedModelId: string,
    requestedThinking?: HarnessThinkingOptionId,
  ): Promise<{ impliedThinking?: HarnessThinkingOptionId; bakedInThinking: boolean }> {
    const option = this.#findConfigOption("model");
    if (!option || option.options.length === 0) {
      throw emptyModelCatalogError();
    }
    const resolved = resolveAntigravityAcpModelSelection(
      option.options,
      this.#availableModels,
      requestedModelId,
      requestedThinking,
    );
    if (!resolved) {
      throw new AntigravityTransportError(
        "unsupported",
        `Antigravity does not offer model=${requestedModelId}`,
      );
    }
    await this.#setConfig("model", resolved.targetValue);
    return {
      ...(resolved.impliedThinking ? { impliedThinking: resolved.impliedThinking } : {}),
      bakedInThinking: resolved.bakedInThinking,
    };
  }
  async #setConfig(category: "model" | "thinking", value: string): Promise<void> {
    const option = this.#findConfigOption(category);
    if (!option || !option.options.some((choice) => choice.value === value))
      throw new AntigravityTransportError(
        "unsupported",
        `Antigravity does not offer ${category}=${value}`,
      );
    const transport = this.#transport;
    if (!transport)
      throw new AntigravityTransportError("unavailable", "Native Session is not connected");
    const confirmed = await transport.setConfigOption(option.id, value);
    if (confirmed.find((entry) => entry.id === option.id)?.currentValue !== value)
      throw new AntigravityTransportError(
        "protocolError",
        `Antigravity did not confirm ${category} selection`,
      );
    this.#applyConfig(confirmed);
  }
  /**
   * Single `#toolOwners` gate shared by the foreground prompt callback and the background Session
   * handler. Returns true when the event belongs to a recorded owner (or to an already settled tool)
   * and must not be claimed by `current`. Detached tools of an ended Turn keep their owner while the
   * Session lives, so late updates settle on the original Turn instead of a newer foreground Turn.
   */
  #routeOwnedToolEvent(
    event: Extract<AntigravityAcpEvent, { type: "tool.call" | "tool.update" }>,
    current?: ActiveTurn,
  ): boolean {
    const owner = this.#toolOwners.get(event.toolCallId);
    if (owner) {
      if (owner === current && !owner.ended) return false;
      // A repeated tool.call cannot claim an ended owner's ID; updates follow their owner.
      if (!owner.cancelled && (event.type === "tool.update" || !owner.ended)) {
        this.#handleToolEvent(owner, event);
      }
      return true;
    }
    // Late updates for an already-settled tool must never bleed into another Turn.
    return event.type === "tool.update" && this.#settledToolCallIds.has(event.toolCallId);
  }
  #sessionEvent(event: AntigravityAcpEvent): void {
    const isToolEvent = event.type === "tool.call" || event.type === "tool.update";
    const isWakeCandidate =
      (((event.type === "agent.text" || event.type === "agent.thought") && event.text.trim()) ||
        isToolEvent) &&
      !this.#opening &&
      !this.#historyOperation &&
      !this.#active?.cancelled &&
      this.#active?.promptPhase !== "submitted";
    if (isToolEvent) {
      if (this.#routeOwnedToolEvent(event)) {
        this.#schedules.observeToolEvent(event);
        return;
      }
      if (isWakeCandidate) this.#schedules.onWakeActivity();
      this.#schedules.observeToolEvent(event);
      if (event.type === "tool.call") this.#settledToolCallIds.delete(event.toolCallId);
    }
    if (
      ((event.type === "agent.text" || event.type === "agent.thought") && event.text.trim()) ||
      isToolEvent
    ) {
      if (this.#opening || this.#historyOperation || this.#active?.cancelled) return;
      // The response boundary can precede completion of user Turn accounting.
      if (this.#active?.promptPhase === "returned") {
        if (!isToolEvent) this.#schedules.onWakeActivity();
        this.#postPromptWake = true;
      } else if (this.#active?.promptPhase !== "submitted") {
        if (!isToolEvent) this.#schedules.onWakeActivity();
        this.#wakes?.observe();
      }
      return;
    }
    switch (event.type) {
      case "config.update":
        // During open or selection, only the ACP responses confirm configuration.
        // A notification may contain an intermediate snapshot.
        if (!this.#opening && !this.#configurationQueue) {
          this.#applyConfig(event.configOptions);
          this.#publishState();
        }
        break;
      case "mode.update":
        if (!this.#transport?.skipPermissions) {
          this.#state.effectivePermissionModeId = harnessPermissionModeIdSchema.parse(
            event.currentModeId,
          );
          this.#setLocatorPermissionMode(event.currentModeId);
          if (!this.#opening && !this.#configurationQueue) this.#publishState();
        }
        break;
      case "commands.update": {
        const generation = ++this.#commandsGeneration;
        const transport = this.#transport;
        this.#notifyCommandsChanged();
        void this.#buildLiveCommands(event.commands, generation, transport);
        break;
      }
      case "usage.context": {
        const usage = this.#usage?.recordContextWindow(event.used, event.size);
        if (usage) this.#emit({ type: "session.usage.changed", usage });
        if (this.#active?.promptPhase === "submitted") {
          this.#active.backgroundWait?.onEvent(event);
          void this.refreshUsage();
          this.#scheduleTurnCompactionSync(this.#active);
          this.#scheduleUsageRetry();
        }
        break;
      }
      case "session.info":
        this.#publishTitle(event.title);
        break;
    }
  }
  async #replayUsage(): Promise<void> {
    const tracker = this.#usage;
    if (!tracker) return;
    try {
      const history = await tracker.replayHistoricalRequests(this.#abort.signal);
      if (this.#closed || this.#faulted) return;
      for (const request of history.requests) this.#emit({ type: "usage.request", request });
      this.#lastUsageComplete = history.complete;
      this.#lastUsageKey = JSON.stringify(history.usage);
      this.#lastUsageTurnId = undefined;
      this.#emit({ type: "usage.history", complete: history.complete });
      this.#emit({ type: "session.usage.changed", usage: history.usage });
    } catch {
      if (!this.#closed && !this.#faulted) {
        this.#lastUsageComplete = false;
        this.#emit({ type: "usage.history", complete: false });
      }
    }
  }
  async refreshUsage(): Promise<void> {
    if (this.#usageWork) {
      this.#usageDirty = true;
      await this.#usageWork;
    } else await this.#trackUsageWork(this.#collectUsage());
  }
  #trackUsageWork(work: Promise<void>): Promise<void> {
    const drain = async () => {
      try {
        await work;
        while (this.#usageWork === tracked && this.#usageDirty) {
          this.#usageDirty = false;
          await this.#collectUsage();
        }
      } finally {
        if (this.#usageWork === tracked) this.#usageWork = undefined;
      }
    };
    const tracked = drain();
    this.#usageWork = tracked;
    return tracked;
  }
  #scheduleUsageRetry(remaining = 2): void {
    if (this.#usageRetry || this.#abort.signal.aborted) return;
    this.#usageRetry = setTimeout(() => {
      this.#usageRetry = undefined;
      void this.refreshUsage().then(() => {
        if (remaining > 1) this.#scheduleUsageRetry(remaining - 1);
      });
    }, 150);
    this.#usageRetry.unref();
  }
  async #collectUsage(final?: {
    turn: ActiveTurn;
    completedAtMs: number;
    usage?: AntigravityPromptUsage;
  }): Promise<void> {
    const tracker = this.#usage;
    if (!tracker || this.#closed || this.#faulted) return;
    if (final && !this.#isCurrent(final.turn)) return;
    try {
      const update = await tracker.collectNewTranscriptRequests({
        signal: this.#abort.signal,
        ...(final && {
          completedAtMs: final.completedAtMs,
          ...(final.turn.firstOutputAtMs === undefined || final.turn.steered
            ? {}
            : { firstOutputAtMs: final.turn.firstOutputAtMs }),
          ...(final.turn.hasToolCalls && { hasToolCalls: true }),
          ...(final.usage && { promptUsage: final.usage }),
        }),
      });
      const recorded = final ? tracker.recordTurnPromptUsage(final) : update;
      if (this.#closed || this.#faulted) return;
      for (const request of update.requests) this.#emit({ type: "usage.request", request });
      const usageKey = JSON.stringify(recorded.usage);
      const changed =
        final !== undefined ||
        update.requests.length > 0 ||
        update.timings.length > 0 ||
        this.#lastUsageComplete !== recorded.complete ||
        this.#lastUsageKey !== usageKey ||
        this.#lastUsageTurnId !== this.#usageTurnId;
      if (changed) {
        this.#lastUsageComplete = recorded.complete;
        this.#lastUsageKey = usageKey;
        this.#lastUsageTurnId = this.#usageTurnId;
        this.#emit({ type: "usage.history", complete: recorded.complete });
        this.#emit({
          type: "session.usage.changed",
          usage: recorded.usage,
          ...(this.#usageTurnId && { observedForTurnId: this.#usageTurnId }),
        });
      }
      for (const { turnId, ...timing } of update.timings)
        if (turnId) this.#emit({ type: "usage.request.timing", turnId, timing });
    } catch {
      if (!this.#closed && !this.#faulted) {
        this.#lastUsageComplete = false;
        this.#emit({ type: "usage.history", complete: false });
      }
    }
  }
  #notifyCommandsChanged(): void {
    for (const wake of this.#commandsStateWaiters) wake();
    this.#commandsStateWaiters.clear();
  }
  #resetCommandCatalog(): void {
    this.#commandsGeneration++;
    this.#commandsReadyGeneration = this.#commandsGeneration;
    this.#commands = ANTIGRAVITY_COMMAND_CATALOG;
    this.#notifyCommandsChanged();
  }
  async #buildLiveCommands(
    commands: readonly AvailableCommand[],
    generation: number,
    transport: AntigravityAcpTransportLike | undefined,
  ): Promise<void> {
    let discoveredSkills: skillDiscovery.DiscoveredAntigravitySkills = new Map();
    try {
      discoveredSkills = await skillDiscovery.discoverAntigravitySkills({
        cwd: this.#options.cwd,
        home: antigravityHome(this.#options.environment),
      });
    } catch {
      discoveredSkills = new Map();
    }
    if (
      this.#commandsGeneration !== generation ||
      this.#transport !== transport ||
      this.#closed ||
      this.#faulted
    ) {
      return;
    }
    this.#commands = {
      ...buildLiveCommandCatalog(commands, { discoveredSkills }),
      source: "live",
    };
    this.#commandsReadyGeneration = generation;
    this.#notifyCommandsChanged();
  }
  async #resolveCommandCatalog(): Promise<HarnessCommandCatalog> {
    while (
      this.#commandsReadyGeneration !== this.#commandsGeneration &&
      !this.#closed &&
      !this.#faulted
    ) {
      await new Promise<void>((resolve) => {
        this.#commandsStateWaiters.add(resolve);
      });
    }
    return this.#transport && !this.#closed && !this.#faulted
      ? this.#commands
      : ANTIGRAVITY_COMMAND_CATALOG;
  }
  get commands(): HarnessCommandCapability {
    return {
      staticCatalog: ANTIGRAVITY_COMMAND_CATALOG,
      list: async () => {
        if (this.#closed || this.#faulted) return err("invalidState", "Session is closed");
        const catalog = await this.#resolveCommandCatalog();
        if (this.#closed || this.#faulted) return err("invalidState", "Session is closed");
        return ok(catalog);
      },
      execute: async (invocation) => {
        const formatted = parseAndFormatAntigravityCommand(invocation);
        let prompt: string;
        if (formatted.ok) prompt = formatted.value.prompt;
        else {
          if (formatted.error.code !== "unsupported") return formatted;
          const catalog = await this.#resolveCommandCatalog();
          const descriptor = catalog.commands.find(
            (command) =>
              command.id === invocation.commandId || command.invocation === invocation.commandId,
          );
          if (!descriptor) return formatted;
          const args = invocation.arguments ?? {};
          if (
            Object.keys(args).some((key) => key !== "text") ||
            (args.text !== undefined && typeof args.text !== "string")
          )
            return err("invalidRequest", "Command accepts only a text argument");
          prompt = `${descriptor.invocation}${typeof args.text === "string" && args.text.trim() ? ` ${args.text.trim()}` : ""}`;
        }
        return this.#startTurn({
          type: "turn.start",
          turnId: invocation.turnId,
          input: [{ type: "text", text: prompt }],
        });
      },
    };
  }
  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#closed || this.#faulted) return err("invalidState", "Session is closed");
    const nativeRef = this.nativeRef;
    if (!nativeRef) return ok({ turns: [], state: { ...this.#state } });
    const { nativeSessionId } = nativeRef;
    try {
      const promptWindows = await this.#preparePromptWindows(nativeSessionId);
      const { events, eventTimestamps, turnCount } = await readNativeHistory(
        nativeSessionId,
        antigravityHome(this.#options.environment),
        { promptWindows },
      );
      if (this.#closed || this.#faulted) return err("invalidState", "Session is closed");
      const turns = projectReplayedEventsToTurns({
        nativeSessionId,
        cwd: this.#options.cwd,
        events,
        eventTimestamps,
        ...(this.#options.adapter.toolOutputLimit !== undefined
          ? { outputLimit: this.#options.adapter.toolOutputLimit }
          : {}),
      });
      if (!this.#transport && !this.#wakes) {
        this.#confirmedCount = turnCount;
        this.#initializeUsage(nativeSessionId);
      }
      return ok({ turns, ...(this.#transport ? { state: { ...this.#state } } : {}) });
    } catch {
      if (this.#closed || this.#faulted) return err("invalidState", "Session is closed");
      return err("nativeFailure", "Antigravity history unavailable");
    }
  }

  readCapabilities(): Promise<HarnessSessionCapabilities> {
    return Promise.resolve({
      ...antigravitySessionCapabilities,
      nativeAutoTitle: true,
      steer: this.#canSteer(),
    });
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
    >
  > {
    if (command.type === "turn.start") return this.#startTurn(command);
    if (command.type === "turn.steer") return this.#steerTurn(command);
    if (this.#closed || this.#faulted) return err("invalidState", "Session is closed");
    try {
      switch (command.type) {
        case "turn.cancel": {
          const turn = this.#active;
          if (!turn || turn.turnId !== command.turnId)
            return err("invalidRequest", "Turn is not active");
          if (!turn.cancelled) {
            turn.cancelled = true;
            turn.backgroundWait?.stop();
            turn.accounting.abort();
            this.#closeInteractions("cancelled", turn);
            try {
              if (turn.promptPhase === "submitted" || turn.wakeInteraction) {
                await this.#transport?.cancel();
                this.#schedules.clearAll();
              }
            } catch (error) {
              this.handleTransportFault(
                new AntigravityTransportError(
                  "unavailable",
                  "Native cancellation could not be confirmed",
                  { cause: error },
                ),
              );
              return { ok: false, error: normalizeAntigravityError(error) };
            }
          }
          if (turn.wakeInteraction && this.#isCurrent(turn)) {
            this.#finish(turn, { status: "cancelled" });
          }
          return ok({ cancellationRequested: true });
        }
        case "interaction.respond":
          return this.#respond(command);
        default:
          return await this.#select(command);
      }
    } catch (error) {
      return { ok: false, error: normalizeAntigravityError(error) };
    }
  }
  async #enqueueConfiguration<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.#configurationQueue;
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous ? previous.then(() => current) : current;
    // Install the barrier synchronously, including when a cold open is already in flight.
    this.#configurationQueue = tail;
    if (previous) await previous;
    const before = this.#state;
    let succeeded = false;
    try {
      const result = await run();
      succeeded = true;
      return result;
    } finally {
      if (
        (this.#transport || succeeded) &&
        !this.#closed &&
        !this.#faulted &&
        this.#state !== before
      ) {
        this.#publishState();
      }
      if (this.#configurationQueue === tail) this.#configurationQueue = undefined;
      release();
    }
  }
  #startTurn(command: TurnStartCommand): HarnessResult<TurnStartAccepted> {
    if (this.#closed || this.#faulted) return err("invalidState", "Session is closed");
    if (this.#active || this.#configurationQueue || this.#historyOperation)
      return err("sessionBusy", "Session is busy", true);
    if (
      !command.turnId ||
      !command.input.length ||
      !command.input.some((part) => typeof part.text === "string" && part.text.trim())
    )
      return err("invalidRequest", "Prompt and Turn ID must not be empty");
    try {
      this.#postPromptWake = false;
      const turn: ActiveTurn = {
        turnId: command.turnId,
        cancelled: false,
        ended: false,
        promptPhase: "notSubmitted",
        accounting: new AbortController(),
        steerConfirmAbort: new AbortController(),
        detachedToolCallIds: new Map(),
        emittedCompactions: new Set(),
        replyItems: [],
        openReplies: new Set(),
        replyCursor: 0,
        nativeReplyCursor: 0,
      };
      this.#active = turn;
      this.#emit({ type: "turn.started", turnId: turn.turnId });
      void this.#runTurn(turn, command);
      return ok({ turnId: command.turnId });
    } catch (error) {
      return { ok: false, error: normalizeAntigravityError(error) };
    }
  }
  #canSteer(): boolean {
    const turn = this.#active;
    return (
      !this.#closed &&
      !this.#faulted &&
      !!this.#transport &&
      !this.#transport.isClosed &&
      !!turn &&
      !turn.ended &&
      !turn.cancelled &&
      turn.promptPhase === "submitted" &&
      !!turn.promptChain
    );
  }
  async #steerTurn(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>> {
    if (this.#closed || this.#faulted) return err("invalidState", "Session is closed");
    if (command.imagePaths?.length) {
      return err("invalidState", "Antigravity native steer does not support image attachments");
    }
    if (
      !command.turnId ||
      !command.input.length ||
      !command.input.some((part) => typeof part.text === "string" && part.text.trim())
    )
      return err("invalidRequest", "Prompt and Turn ID must not be empty");
    const turn = this.#active;
    const transport = this.#transport;
    if (
      !this.#canSteer() ||
      !turn ||
      !transport ||
      !turn.promptChain ||
      !turn.dbPath ||
      turn.turnId !== command.turnId
    )
      return err("invalidState", "Antigravity steer target is not accepting input");

    const dbPath = turn.dbPath;
    const beforeIdx = await readNativeMaxStepIndex(dbPath);
    if (beforeIdx === null) {
      return err("invalidState", "Antigravity native history watermark is unavailable");
    }
    if (
      this.#closed ||
      this.#faulted ||
      !this.#canSteer() ||
      this.#active !== turn ||
      this.#transport !== transport ||
      !turn.promptChain
    ) {
      return err("invalidState", "Antigravity steer target is not accepting input");
    }

    const parts = promptParts(command);
    if (parts.some((part) => part.type === "image")) {
      return err("invalidState", "Antigravity native steer does not support image attachments");
    }
    const expectedText = parts
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("");
    let steered: Promise<AntigravityPromptResult>;
    try {
      const steerSubmittedAtMs = Date.now();
      steered = transport.steer(parts);
      // Absorb eager rejections until #runTurn drains the chain in order.
      void steered.catch(() => undefined);
      this.#closeInteractions("cancelled", turn);
      this.#syncReplyBoundaries(turn);
      this.#completeText(turn, { status: "succeeded" }, true);
      turn.steered = true;
      turn.lastSubmittedAtMs = steerSubmittedAtMs;
      turn.expectedInputs = (turn.expectedInputs ?? 0) + 1;
      turn.promptChain.push(steered);
      turn.backgroundWait?.startTurn(this.#usage?.currentUsage()?.contextUsedTokens ?? null);
    } catch (error) {
      return err("invalidState", normalizeAntigravityError(error).message);
    }

    // Dispatch is now admitted on ACP; wait for a matching newly-appended step_type = 14
    // row in native SQLite while the target Turn remains live. Abort promptly on Turn end,
    // cancellation, session close/fault, or rejection of the steered ACP prompt.
    const promptRejected = new AbortController();
    void steered.catch(() => {
      promptRejected.abort();
    });
    const confirmationSignal = AbortSignal.any([
      this.#abort.signal,
      turn.accounting.signal,
      turn.steerConfirmAbort.signal,
      promptRejected.signal,
    ]);
    const confirmed = await observeNativeSteerInput(
      dbPath,
      beforeIdx,
      expectedText,
      confirmationSignal,
      this.#options.adapter.steerConfirmationTimeoutMs !== undefined
        ? { timeoutMs: this.#options.adapter.steerConfirmationTimeoutMs }
        : undefined,
    );
    if (confirmed) return ok({ accepted: true });
    throw new Error("Antigravity steer was dispatched but not confirmed in native history");
  }
  #knownCatalog(): HarnessModelCatalog | undefined {
    return this.#catalog ?? this.#options.knownCatalog?.();
  }
  #matchKnownModel(
    catalog: HarnessModelCatalog,
    modelId: string,
  ):
    | {
        model: HarnessModelCatalog["models"][number];
        impliedThinking?: HarnessThinkingOptionId;
      }
    | undefined {
    const exact = catalog.models.find((entry) => entry.ref.id === modelId);
    if (exact) return { model: exact };
    const split = splitAntigravityModelAndEffort(modelId);
    if (split.effort) {
      const base = catalog.models.find((entry) => entry.ref.id === split.modelRef.id);
      if (
        base &&
        (!base.supportedThinkingOptionIds || base.supportedThinkingOptionIds.includes(split.effort))
      ) {
        return { model: base, impliedThinking: split.effort };
      }
    }
    return undefined;
  }
  async #select(
    command: ModelSelectCommand | ThinkingSelectCommand | PermissionModeSelectCommand,
  ): Promise<HarnessResult<ModelSelectCompleted>> {
    if (this.#historyOperation)
      return err("sessionBusy", "Configuration or history is changing", true);
    if (command.type === "permissionMode.select") {
      try {
        decodeAntigravityPermissionModeId(command.permissionModeId);
      } catch {
        return err("invalidRequest", "Unknown Antigravity Permission Mode");
      }
      if (this.#options.unattended && command.permissionModeId !== SKIP)
        return err("invalidRequest", "Unattended execution requires Skip permissions");
    }
    return this.#enqueueConfiguration(async () => {
      if (this.#closed || this.#faulted) return err("invalidState", "Session is closed");
      if (this.#historyOperation)
        return err("sessionBusy", "Configuration or history is changing", true);
      if (this.#opening) {
        try {
          await this.#opening;
        } catch (error) {
          if (!(
            command.type === "model.select" &&
            error instanceof AntigravityTransportError &&
            error.kind === "unsupported"
          ))
            throw error;
        }
        if (this.#closed || this.#faulted) return err("invalidState", "Session is closed");
      }
      if (!this.#transport) {
        const knownCatalog = this.#knownCatalog();
        if (knownCatalog && knownCatalog.models.length > 0) {
          if (command.type === "permissionMode.select") {
            this.#requested.permissionModeId = command.permissionModeId;
            this.#state = {
              ...this.#state,
              effectivePermissionModeId: command.permissionModeId,
            };
            this.#setLocatorPermissionMode(command.permissionModeId);
            return ok({ completed: true });
          }
          if (command.type === "model.select") {
            const matched = this.#matchKnownModel(knownCatalog, command.model.id);
            if (!matched) {
              return err("unsupported", `Antigravity does not offer model=${command.model.id}`);
            }
            const modelChanged = command.model.id !== this.#requested.model?.id;
            this.#requested.model = command.model;
            if (matched.impliedThinking) {
              this.#requested.thinkingOptionId = matched.impliedThinking;
              this.#explicitThinkingRequested = true;
            } else if (modelChanged) {
              this.#requested.thinkingOptionId = undefined;
              this.#explicitThinkingRequested = false;
            }
            const supportedIds = matched.model.supportedThinkingOptionIds;
            const availableThinkingOptions = supportedIds
              ? knownCatalog.thinkingOptions.filter((opt) => supportedIds.includes(opt.id))
              : undefined;
            const nextState: HarnessSessionState = {
              ...this.#state,
              effectiveModel: matched.model.ref,
              ...(availableThinkingOptions ? { availableThinkingOptions } : {}),
            };
            if (!availableThinkingOptions) {
              delete nextState.availableThinkingOptions;
            }
            if (matched.impliedThinking) {
              nextState.effectiveThinkingOptionId = matched.impliedThinking;
            } else if (modelChanged) {
              delete nextState.effectiveThinkingOptionId;
            }
            this.#state = nextState;
            return ok({ completed: true });
          }
          const targetModelId =
            this.#requested.model?.id ??
            this.#state.effectiveModel?.id ??
            knownCatalog.defaultModel?.id;
          const targetModel = targetModelId
            ? this.#matchKnownModel(knownCatalog, targetModelId)?.model
            : undefined;
          if (!targetModelId || targetModel) {
            const allowedThinkingIds =
              targetModel?.supportedThinkingOptionIds ??
              knownCatalog.thinkingOptions.map((option) => option.id);
            if (!allowedThinkingIds.includes(command.thinkingOptionId)) {
              return err(
                "unsupported",
                `Antigravity does not offer thinking=${command.thinkingOptionId}`,
              );
            }
            this.#requested.thinkingOptionId = command.thinkingOptionId;
            this.#explicitThinkingRequested = true;
            this.#state = {
              ...this.#state,
              effectiveThinkingOptionId: command.thinkingOptionId,
            };
            return ok({ completed: true });
          }
        }
        // Without a known catalog (or when the current Model is not in it), open live ACP and
        // validate against the native catalog instead of reporting an unverified option as effective.
        const previousModel = this.#requested.model;
        const previousThinkingOptionId = this.#requested.thinkingOptionId;
        const previousExplicitThinking = this.#explicitThinkingRequested;
        const previousPermissionMode = this.#requested.permissionModeId;
        if (command.type === "model.select") {
          this.#requested.model = command.model;
          if (command.model.id !== previousModel?.id) {
            this.#requested.thinkingOptionId = undefined;
            this.#explicitThinkingRequested = false;
          }
        } else if (command.type === "thinking.select") {
          this.#requested.thinkingOptionId = undefined;
          this.#explicitThinkingRequested = false;
        } else {
          this.#requested.permissionModeId = command.permissionModeId;
        }
        try {
          await this.initialize();
        } catch (error) {
          this.#requested.model = previousModel;
          this.#requested.thinkingOptionId = previousThinkingOptionId;
          this.#explicitThinkingRequested = previousExplicitThinking;
          this.#requested.permissionModeId = previousPermissionMode;
          throw error;
        }
        if (!this.#transport || this.#closed || this.#faulted) {
          return err("invalidState", "Native Session is not connected");
        }
        if (command.type === "model.select" || command.type === "permissionMode.select") {
          if (command.type === "model.select") {
            this.#requested.model = this.#state.effectiveModel;
            this.#requested.thinkingOptionId = this.#state.effectiveThinkingOptionId;
          }
          return ok({ completed: true });
        }
      }
      const transport = this.#transport;
      if (!transport || this.#closed || this.#faulted)
        return err("invalidState", "Native Session is not connected");
      if (command.type === "model.select") {
        const applied = await this.#setModelConfig(command.model.id);
        try {
          if (!applied.bakedInThinking) {
            if (applied.impliedThinking) {
              await this.#setConfig("thinking", applied.impliedThinking);
            } else {
              const desiredThinking = this.#resolveThinkingChoice();
              if (desiredThinking) {
                await this.#setConfig("thinking", desiredThinking);
              }
            }
          }
        } finally {
          this.#requested.model = this.#state.effectiveModel;
          this.#requested.thinkingOptionId = this.#state.effectiveThinkingOptionId;
        }
      } else if (command.type === "thinking.select") {
        await this.#setConfig("thinking", command.thinkingOptionId);
        this.#requested.thinkingOptionId = this.#state.effectiveThinkingOptionId;
      } else {
        const nextSkip = command.permissionModeId === SKIP;
        if (nextSkip !== transport.skipPermissions) {
          if (this.#active || this.hasBackgroundWork())
            return err("sessionBusy", "Changing Skip permissions requires an idle Session", true);
          const old = transport;
          const previous = this.#requested.permissionModeId;
          this.#requested = {
            model: this.#state.effectiveModel,
            thinkingOptionId: this.#state.effectiveThinkingOptionId,
            permissionModeId: command.permissionModeId,
          };
          await this.#retireTransport(old);
          try {
            await this.initialize();
          } catch (error) {
            this.#requested.permissionModeId = previous;
            try {
              await this.initialize();
            } catch {
              this.handleTransportFault(
                new AntigravityTransportError(
                  "unavailable",
                  "Cannot restore Session after Permission Mode change",
                ),
              );
            }
            throw error;
          }
        } else if (!nextSkip) {
          await transport.setMode(command.permissionModeId);
          this.#state.effectivePermissionModeId = command.permissionModeId;
          this.#setLocatorPermissionMode(command.permissionModeId);
          this.#requested.permissionModeId = command.permissionModeId;
        }
      }
      return ok({ completed: true });
    });
  }
  async #retireTransport(old: AntigravityAcpTransportLike): Promise<void> {
    this.#active?.backgroundWait?.stop();
    this.#schedules.clearAll();
    old.setSessionEventHandler(null);
    old.setSessionInteractionHandler(null);
    await old.close();
    this.#transport = undefined;
    this.#resetCommandCatalog();
  }
  /** `agy acp` reads the Keyring only at spawn, so an account switched outside CodexHost needs a new process. */
  async #recycleTransportIfAccountChanged(): Promise<void> {
    const transport = this.#transport;
    const spawnedAs = this.#transportAccount;
    if (!transport || !spawnedAs || this.#opening || this.#configurationQueue) return;
    if (this.hasBackgroundWork()) return;
    const live = await this.#options.liveAccount?.();
    if (!live || live === spawnedAs || this.#transport !== transport) return;
    await this.#retireTransport(transport);
  }
  async #runTurn(turn: ActiveTurn, command: TurnStartCommand): Promise<void> {
    let outcome: TurnOutcome;
    let nativeTurnRef: NativeTurnRef | undefined;
    let confirmedCheckpoint: string | undefined;
    let mayWriteInput = true;
    try {
      await this.#recycleTransportIfAccountChanged();
      await this.initialize();
      await this.#usageWork;
      await this.#wakes?.flush();
      if (!this.#isCurrent(turn)) return;
      if (turn.cancelled) {
        this.#finish(turn, { status: "cancelled" });
        return;
      }
      const ref = this.nativeRef;
      if (!ref)
        throw new AntigravityTransportError("unavailable", "Native Session is not connected");
      const home = antigravityHome(this.#options.environment);
      const file = nativeConversationDbPath(ref.nativeSessionId, home);
      const parts = promptParts(command);
      const part = parts[0];
      mayWriteInput =
        parts.length !== 1 ||
        part?.type !== "text" ||
        !/^\/(?:compact|help)(?:\s|$)/u.test(part.text.trimStart());
      while (this.#configurationQueue && !turn.cancelled && this.#isCurrent(turn)) {
        await this.#configurationQueue;
      }
      if (!this.#isCurrent(turn)) return;
      if (turn.cancelled) {
        this.#finish(turn, { status: "cancelled" });
        return;
      }
      const transport = this.#transport;
      if (!transport)
        throw new AntigravityTransportError("unavailable", "Native Session is not connected");
      turn.tracker = new AntigravityToolTracker({
        turnId: turn.turnId,
        cwd: this.#options.cwd,
        ...(this.#options.adapter.toolOutputLimit !== undefined
          ? { outputLimit: this.#options.adapter.toolOutputLimit }
          : {}),
        parentConfiguration: {
          ...(this.#state.effectiveModel ? { model: this.#state.effectiveModel.id } : {}),
          ...(this.#state.effectiveThinkingOptionId
            ? { reasoningEffort: this.#state.effectiveThinkingOptionId }
            : {}),
        },
        emit: (event) => {
          if (this.#isCurrent(turn) || turn.detachedToolCallIds.size > 0) {
            if (event.type === "item.started" && this.#isCurrent(turn)) {
              this.#syncReplyBoundaries(turn);
              this.#completeText(turn, { status: "succeeded" }, true);
            }
            this.#emit(event);
          }
        },
        onSubagentSpawned: (id, item) => this.#subagents.track(id, item),
        readNativeToolOutput: (toolCallId) =>
          turn.dbPath
            ? readNativeGenericToolOutputSync(
                turn.dbPath,
                toolCallId,
                turn.compactionAfterStep ?? -1,
              )
            : undefined,
      });
      const before = this.#confirmedCount;
      turn.dbPath = file;
      const transcriptPath = antigravityTranscriptPath(ref.nativeSessionId, home);
      const [compactionAfterStep, initialTail] = await Promise.all([
        readNativeStepWatermark(file),
        readLatestAntigravityTranscriptTail(transcriptPath).catch(() => null),
      ]);
      if (!this.#isCurrent(turn)) return;
      if (turn.cancelled) {
        this.#finish(turn, { status: "cancelled" });
        return;
      }
      turn.compactionAfterStep = compactionAfterStep;
      turn.replyBoundaries = new AntigravityReplyBoundaries(
        file,
        turn.compactionAfterStep,
        this.#options.cwd,
      );
      turn.submittedAtMs = Date.now();
      turn.lastSubmittedAtMs = turn.submittedAtMs;
      turn.expectedInputs = mayWriteInput ? 1 : 0;
      const submittedAtMs = turn.submittedAtMs;
      this.#usage?.beginTurn(submittedAtMs, turn.turnId);
      this.#usageTurnId = turn.turnId;
      turn.promptPhase = "submitted";
      const recordPromptWindow = () => {
        void this.#recordPromptWindow(turn, ref.nativeSessionId);
      };
      // Keep the wire response time: later output is idle, not part of this Turn.
      const responded = () => {
        if (turn.promptPhase === "returned") return;
        turn.promptPhase = "returned";
        recordPromptWindow();
      };
      let resolveParkedWait!: () => void;
      const parkedWait = new Promise<"parked">((resolve) => {
        resolveParkedWait = () => resolve("parked");
      });
      let initialTailPending = true;
      const readTranscriptTail = () => {
        if (initialTailPending) {
          initialTailPending = false;
          return Promise.resolve(initialTail);
        }
        return readLatestAntigravityTranscriptTail(transcriptPath);
      };
      turn.backgroundWait = new AntigravityBackgroundWaitDetector({
        readTail: readTranscriptTail,
        canSettle: () =>
          this.#isCurrent(turn) &&
          !turn.cancelled &&
          turn.promptPhase === "submitted" &&
          this.#schedules.hasBlockingSchedules() &&
          !this.#subagents.running &&
          this.#pending.size === 0 &&
          !(turn.tracker?.hasActiveNonDaemonTools() ?? false),
        onSettled: () => {
          if (!this.#isCurrent(turn) || turn.cancelled || turn.promptPhase !== "submitted") return;
          if (!transport.parkActivePrompt?.()) return;
          turn.parkedOnSchedule = true;
          responded();
          resolveParkedWait();
        },
        ...(this.#options.adapter.backgroundWaitSettleMs !== undefined
          ? { settleMs: this.#options.adapter.backgroundWaitSettleMs }
          : {}),
        ...(this.#options.adapter.backgroundWaitFallbackMs !== undefined
          ? { fallbackMs: this.#options.adapter.backgroundWaitFallbackMs }
          : {}),
        ...(this.#options.adapter.backgroundWaitRetryDelaysMs !== undefined
          ? { retryDelaysMs: this.#options.adapter.backgroundWaitRetryDelaysMs }
          : {}),
      });
      turn.backgroundWait.startTurn(this.#usage?.currentUsage()?.contextUsedTokens ?? null);
      const initialPrompt = transport.prompt(parts, {
        onResponse: responded,
        onEvent: (event) => {
          if (event.type === "agent.text" || event.type === "agent.thought") {
            if (!this.#isCurrent(turn) || turn.cancelled) return;
            turn.firstOutputAtMs ??= Date.now();
            this.#appendText(
              turn,
              event.type === "agent.text" ? "agentMessage" : "reasoning",
              event.text,
            );
            turn.backgroundWait?.onEvent(event);
          } else if (event.type === "tool.call" || event.type === "tool.update") {
            this.#schedules.observeToolEvent(event);
            if (this.#routeOwnedToolEvent(event, turn)) return;
            if (!this.#isCurrent(turn) || turn.cancelled) return;
            turn.hasToolCalls = true;
            turn.firstOutputAtMs ??= Date.now();
            this.#handleToolEvent(turn, event);
            turn.backgroundWait?.onEvent(event);
          } else {
            if (!this.#isCurrent(turn) || turn.cancelled) return;
            this.#sessionEvent(event);
          }
        },
        onPermission: (request) => {
          const owner = this.#toolOwners.get(request.toolCall.toolCallId);
          if (owner && owner !== turn) return this.#permission(owner, request);
          if (!owner && this.#settledToolCallIds.has(request.toolCall.toolCallId)) {
            return Promise.resolve({ outcome: { outcome: "cancelled" } });
          }
          turn.hasToolCalls = true;
          return this.#permission(turn, request);
        },
        onElicitation: (request) => {
          if ("toolCallId" in request && typeof request.toolCallId === "string") {
            const owner = this.#toolOwners.get(request.toolCallId);
            if (owner && owner !== turn) return this.#question(owner, request);
            if (!owner && this.#settledToolCallIds.has(request.toolCallId)) {
              return Promise.resolve({ action: "cancel" });
            }
          }
          turn.hasToolCalls = true;
          return this.#question(turn, request);
        },
      });
      void initialPrompt.catch(() => undefined);
      turn.promptChain = [initialPrompt];
      let result: AntigravityPromptResult | undefined;
      let combinedUsage: AntigravityPromptUsage | undefined;
      let latestError: unknown;
      let hasLatestError = false;
      try {
        for (let index = 0; index < turn.promptChain.length; index++) {
          if (turn.parkedOnSchedule) break;
          const nextPrompt = turn.promptChain[index];
          if (!nextPrompt) continue;
          try {
            const settled = await Promise.race([nextPrompt, parkedWait]);
            if (settled === "parked") {
              result = { stopReason: "end_turn" };
              hasLatestError = false;
              break;
            }
            result = settled;
            combinedUsage = mergePromptUsage(combinedUsage, settled.usage);
            hasLatestError = false;
          } catch (error) {
            if (turn.parkedOnSchedule) {
              result = { stopReason: "end_turn" };
              hasLatestError = false;
              break;
            }
            latestError = error;
            hasLatestError = true;
          }
        }
      } finally {
        turn.backgroundWait?.stop();
        responded();
      }
      if (hasLatestError || !result) throw latestError;
      if (!turn.parkedOnSchedule && !transport.hasParkedPrompt?.()) {
        this.#schedules.onNonDaemonTurnSettled();
      }
      if (turn.steered) mayWriteInput = true;
      const previousCompletedAtMs = this.#lastTurnCompletedAtMs;
      const completedAtMs = Date.now();
      this.#lastTurnCompletedAtMs = Math.max(previousCompletedAtMs ?? 0, completedAtMs);
      if (!this.#isCurrent(turn)) return;
      outcome =
        turn.cancelled || result.stopReason === "cancelled"
          ? { status: "cancelled" }
          : result.stopReason === "refusal"
            ? {
                status: "failed",
                error: {
                  code: "nativeFailure",
                  message: "Antigravity refused the prompt",
                  retryable: false,
                },
              }
            : { status: "succeeded" };
      const confirmedCount = mayWriteInput
        ? await observeNativeTurnCount(
            file,
            before,
            submittedAtMs,
            completedAtMs,
            outcome.status === "succeeded",
            AbortSignal.any([turn.accounting.signal, this.#abort.signal]),
            {
              expectedInputs: turn.expectedInputs ?? 1,
              latestSubmittedAtMs: turn.lastSubmittedAtMs ?? submittedAtMs,
              ...(previousCompletedAtMs !== undefined ? { previousCompletedAtMs } : {}),
            },
          )
        : null;
      if (!this.#isCurrent(turn)) return;
      if (confirmedCount !== null) {
        const key = `turn-${confirmedCount - 1}`;
        nativeTurnRef = {
          harnessId,
          nativeSessionId: ref.nativeSessionId,
          formatVersion: 1,
          nativeTurnKey: key,
        };
        outcome = { ...outcome, checkpoint: { ...ref, checkpointId: key } };
        this.#confirmedCount = confirmedCount;
        confirmedCheckpoint = key;
      }
      await this.#trackUsageWork(
        Promise.resolve(this.#usageWork).then(() =>
          this.#collectUsage({
            turn,
            completedAtMs,
            ...(combinedUsage && { usage: combinedUsage }),
          }),
        ),
      );
      await this.#syncTurnCompactions(turn, true);
      this.#scheduleUsageRetry();
    } catch (error) {
      if (
        error instanceof AntigravityTransportError &&
        (error.kind === "processExited" ||
          error.kind === "protocolError" ||
          this.#transport?.isClosed)
      ) {
        this.handleTransportFault(error);
      }
      outcome = turn.cancelled
        ? { status: "cancelled" }
        : { status: "failed", error: normalizeAntigravityError(error) };
    } finally {
      turn.backgroundWait?.stop();
      this.#usage?.endTurn();
      await this.#promptWindowWrites;
    }
    if (turn.cancelled && outcome.status === "succeeded")
      outcome = { ...outcome, status: "cancelled" };
    if (this.#isCurrent(turn)) {
      if (mayWriteInput && turn.promptPhase !== "notSubmitted" && !nativeTurnRef)
        this.#confirmedCount = null;
      if (turn.cancelled)
        outcome = {
          status: "cancelled",
          ...(outcome.checkpoint && { checkpoint: outcome.checkpoint }),
        };
      if (confirmedCheckpoint && outcome.checkpoint)
        this.#confirmedCheckpoints.add(confirmedCheckpoint);
      this.#finish(turn, outcome, nativeTurnRef, {
        preservePendingIdentity: mayWriteInput,
      });
    }
  }
  #isCurrent(turn: ActiveTurn): boolean {
    return this.#active === turn && !turn.ended;
  }
  #markToolSettled(toolCallId: string): void {
    this.#settledToolCallIds.delete(toolCallId);
    this.#settledToolCallIds.add(toolCallId);
    if (this.#settledToolCallIds.size > 256) {
      const oldest = this.#settledToolCallIds.values().next().value;
      if (oldest !== undefined) this.#settledToolCallIds.delete(oldest);
    }
  }
  #handleToolEvent(turn: ActiveTurn, event: AntigravityToolEvent): void {
    if (
      !event.toolCallId ||
      turn.cancelled ||
      (turn.ended && !turn.detachedToolCallIds.has(event.toolCallId))
    )
      return;
    if (!turn.tracker) {
      if (turn.wakeInteraction && (event.status === "completed" || event.status === "failed")) {
        this.#closeInteractions("cancelled", turn, false, event.toolCallId);
        this.#toolOwners.delete(event.toolCallId);
        this.#markToolSettled(event.toolCallId);
        this.#maybeFinishWakeInteractionOwner(turn);
      }
      return;
    }
    this.#settledToolCallIds.delete(event.toolCallId);
    this.#toolOwners.set(event.toolCallId, turn);
    turn.hasToolCalls = true;
    const pendingLookup = turn.pendingSubagentLookups?.get(event.toolCallId);
    if (pendingLookup) {
      clearTimeout(pendingLookup.timer);
      turn.pendingSubagentLookups?.delete(event.toolCallId);
    }
    if (event.status === "completed" || event.status === "failed")
      this.#closeInteractions("cancelled", turn, false, event.toolCallId);
    if (turn.dbPath && turn.tracker.needsNativeSubagentLookup(event)) {
      const nativeOutput = readNativeGenericToolOutputSync(
        turn.dbPath,
        event.toolCallId,
        turn.compactionAfterStep ?? -1,
      );
      if (nativeOutput) {
        this.#settleToolEvent(turn, { ...event, rawOutput: nativeOutput });
        return;
      }
      if (!turn.ended && existsSync(turn.dbPath)) {
        this.#deferSubagentToolCompletion(turn, event, 0);
        return;
      }
    }
    this.#settleToolEvent(turn, event);
  }
  #settleToolEvent(turn: ActiveTurn, event: AntigravityToolEvent): void {
    if (!turn.tracker || turn.cancelled) return;
    turn.tracker.handleToolEvent(event);
    if (event.status === "completed" || event.status === "failed") {
      turn.detachedToolCallIds.delete(event.toolCallId);
      this.#toolOwners.delete(event.toolCallId);
      this.#markToolSettled(event.toolCallId);
    } else {
      const detached = turn.detachedToolCallIds.get(event.toolCallId);
      if (detached) {
        detached.lastUpdatedAtMs = Date.now();
      }
    }
  }
  #deferSubagentToolCompletion(
    turn: ActiveTurn,
    event: AntigravityToolEvent,
    attempt: number,
  ): void {
    const delayMs = SUBAGENT_NATIVE_LOOKUP_RETRY_DELAYS_MS[attempt];
    if (delayMs === undefined) {
      this.#settleToolEvent(turn, event);
      return;
    }
    const pending = (turn.pendingSubagentLookups ??= new Map());
    const timer = setTimeout(() => {
      pending.delete(event.toolCallId);
      if (turn.cancelled || turn.ended || !turn.tracker) return;
      const nativeOutput = turn.dbPath
        ? readNativeGenericToolOutputSync(
            turn.dbPath,
            event.toolCallId,
            turn.compactionAfterStep ?? -1,
          )
        : undefined;
      if (nativeOutput) {
        this.#settleToolEvent(turn, { ...event, rawOutput: nativeOutput });
        return;
      }
      this.#deferSubagentToolCompletion(turn, event, attempt + 1);
    }, delayMs);
    timer.unref?.();
    pending.set(event.toolCallId, { event, timer });
  }
  #flushPendingSubagentLookups(turn: ActiveTurn, settle: boolean): void {
    const pending = turn.pendingSubagentLookups;
    if (!pending?.size) return;
    const entries = [...pending.values()];
    pending.clear();
    for (const { event, timer } of entries) {
      clearTimeout(timer);
      if (!settle || !turn.tracker || turn.cancelled) continue;
      const nativeOutput = turn.dbPath
        ? readNativeGenericToolOutputSync(
            turn.dbPath,
            event.toolCallId,
            turn.compactionAfterStep ?? -1,
          )
        : undefined;
      this.#settleToolEvent(turn, nativeOutput ? { ...event, rawOutput: nativeOutput } : event);
    }
  }
  #appendText(turn: ActiveTurn, type: "agentMessage" | "reasoning", text: string): void {
    if (!text) return;
    this.#syncReplyBoundaries(turn);
    let item = turn.textItem;
    if (item?.type !== type) {
      this.#completeText(turn, { status: "succeeded" }, true);
      item = undefined;
    }
    if (!item) {
      const itemId = hostItemIdSchema.parse(randomUUID());
      item =
        type === "agentMessage"
          ? { type: "agentMessage", itemId, text: "" }
          : { type: "reasoning", itemId, text: "" };
      turn.textItem = item;
      if (item.type === "agentMessage") {
        turn.replyItems.push(item);
        turn.openReplies.add(item);
      }
      this.#emit({ type: "item.started", turnId: turn.turnId, item: { ...item } });
    }
    item.text += text;
    this.#emit({
      type: "item.updated",
      turnId: turn.turnId,
      itemId: item.itemId,
      update: { type: "text.append", text },
    });
  }
  #completeText(turn: ActiveTurn, outcome: HostItemOutcome, deferReplies = false): void {
    // Intermediate boundaries can precede native confirmation. Defer nonempty replies;
    // empty placeholders can settle now so they do not block later boundary matching.
    for (const item of turn.openReplies) {
      if (deferReplies && item.text.trim()) continue;
      this.#completeReply(turn, item, outcome);
    }
    if (turn.textItem?.type === "reasoning") {
      this.#emit({
        type: "item.completed",
        turnId: turn.turnId,
        snapshot: { item: { ...turn.textItem }, outcome },
      });
    }
    turn.textItem = undefined;
  }
  #completeReply(turn: ActiveTurn, item: HostAgentMessageItem, outcome: HostItemOutcome): void {
    if (!turn.openReplies.delete(item)) return;
    this.#emit({
      type: "item.completed",
      turnId: turn.turnId,
      snapshot: { item: { ...item }, outcome },
    });
    if (turn.textItem === item) turn.textItem = undefined;
  }
  #promoteReply(turn: ActiveTurn, item: HostAgentMessageItem): void {
    if (!turn.openReplies.has(item) || item.phase !== undefined || !item.text.trim()) return;
    item.phase = "final_answer";
    this.#completeReply(turn, item, { status: "succeeded" });
  }
  #syncReplyBoundaries(turn: ActiveTurn): void {
    if (turn.cancelled || !turn.replyBoundaries) return;
    const messages = turn.replyBoundaries.read(this.currentPromptWindows());
    while (turn.nativeReplyCursor < messages.length) {
      const native = messages[turn.nativeReplyCursor];
      const live = turn.replyItems[turn.replyCursor];
      if (!native || !live) return;
      if (!native.text.trim()) {
        // A whitespace-only planner response still pairs with its live Item. Once a tool boundary
        // completed that Item it can never match text, so stepping past it keeps later replies
        // from merging into one Item. An Item still streaming waits for its own text.
        if (live.text.trim() || turn.openReplies.has(live)) return;
        turn.replyCursor++;
        turn.nativeReplyCursor++;
        continue;
      }
      if (live.text !== native.text && live.text.trim() !== native.text.trim()) {
        // Already appended text cannot be shortened by item.completed. Preserve it until
        // the native boundary matches; late-commit correction needs an explicit protocol operation.
        return;
      } else if (native.final) {
        this.#promoteReply(turn, live);
      } else {
        this.#completeReply(turn, live, { status: "succeeded" });
      }
      turn.replyCursor++;
      turn.nativeReplyCursor++;
    }
  }
  #scheduleTurnCompactionSync(turn: ActiveTurn): void {
    if (!this.#isCurrent(turn) || turn.cancelled || this.#abort.signal.aborted) return;
    if (turn.compactionTimer) return;
    const elapsed = Date.now() - (turn.compactionLastSyncAtMs ?? 0);
    if (!turn.compactionWork && elapsed >= COMPACTION_SYNC_DEBOUNCE_MS) {
      void this.#syncTurnCompactions(turn);
      return;
    }
    const delay = turn.compactionWork
      ? COMPACTION_SYNC_DEBOUNCE_MS
      : Math.max(1, COMPACTION_SYNC_DEBOUNCE_MS - elapsed);
    turn.compactionTimer = setTimeout(() => {
      turn.compactionTimer = undefined;
      void this.#syncTurnCompactions(turn);
    }, delay);
    turn.compactionTimer.unref();
  }
  async #syncTurnCompactions(turn: ActiveTurn, force = false): Promise<void> {
    if (force && turn.compactionTimer) {
      clearTimeout(turn.compactionTimer);
      turn.compactionTimer = undefined;
    }
    if (turn.compactionWork) {
      turn.compactionDirty = true;
      if (force) turn.compactionForce = true;
      await turn.compactionWork;
      return;
    }
    const drain = async () => {
      try {
        await this.#runTurnCompactionSync(turn, force);
        while (turn.compactionWork === tracked && turn.compactionDirty) {
          const rerunForce = turn.compactionForce === true;
          turn.compactionDirty = false;
          turn.compactionForce = false;
          await this.#runTurnCompactionSync(turn, rerunForce);
        }
      } finally {
        if (turn.compactionWork === tracked) turn.compactionWork = undefined;
      }
    };
    const tracked = drain();
    turn.compactionWork = tracked;
    await tracked;
  }
  async #runTurnCompactionSync(turn: ActiveTurn, force: boolean): Promise<void> {
    if (
      !this.#isCurrent(turn) ||
      turn.cancelled ||
      turn.dbPath === undefined ||
      turn.compactionAfterStep === undefined
    )
      return;
    turn.compactionLastSyncAtMs = Date.now();
    const fingerprint = await readNativeDbFingerprint(turn.dbPath);
    if (!this.#isCurrent(turn) || turn.cancelled) return;
    if (!force && fingerprint !== null && fingerprint === turn.compactionDbFingerprint) return;
    const compactions = await readNativeTurnCompactions(
      turn.dbPath,
      turn.compactionAfterStep,
      (createdAtMs) =>
        createdAtMs !== undefined &&
        turn.submittedAtMs !== undefined &&
        createdAtMs >= turn.submittedAtMs &&
        (turn.returnedAtMs === undefined || createdAtMs <= turn.returnedAtMs),
    );
    if (!this.#isCurrent(turn) || turn.cancelled) return;
    if (fingerprint !== null) turn.compactionDbFingerprint = fingerprint;
    for (const compaction of compactions) {
      if (turn.emittedCompactions.has(compaction.stepIndex)) continue;
      turn.emittedCompactions.add(compaction.stepIndex);
      this.#completeText(turn, { status: "succeeded" }, true);
      const item = {
        type: "contextCompaction" as const,
        itemId: compactionItemId(compaction.stepIndex),
      };
      this.#emit({ type: "item.started", turnId: turn.turnId, item });
      this.#emit({
        type: "item.completed",
        turnId: turn.turnId,
        snapshot: { item, outcome: compactionOutcome(compaction) },
      });
    }
  }
  #finish(
    turn: ActiveTurn,
    outcome: TurnOutcome,
    nativeTurnRef?: NativeTurnRef,
    options?: { preservePendingIdentity?: boolean },
  ): void {
    if (!this.#isCurrent(turn)) return;
    turn.backgroundWait?.stop();
    if (turn.compactionTimer) {
      clearTimeout(turn.compactionTimer);
      turn.compactionTimer = undefined;
    }
    this.#flushPendingSubagentLookups(turn, outcome.status === "succeeded");
    if (outcome.status === "succeeded") {
      this.#syncReplyBoundaries(turn);
      if (
        turn.textItem?.type === "agentMessage" &&
        turn.textItem.phase === undefined &&
        turn.textItem.text.trim()
      ) {
        turn.textItem.phase = "final_answer";
      }
    }
    this.#completeText(turn, outcome);
    const pendingToolCallIds = new Set(
      [...this.#pending.values()]
        .filter(
          (pending) =>
            pending.owner === turn &&
            pending.interaction.type === "question" &&
            pending.toolCallId !== undefined,
        )
        .map((pending) => pending.toolCallId as string),
    );
    const detachedIds =
      outcome.status === "succeeded"
        ? (turn.tracker?.detachPending(pendingToolCallIds) ?? new Set())
        : new Set<string>();
    const detachedAtMs = Date.now();
    turn.detachedToolCallIds = new Map(
      [...detachedIds].map((toolCallId) => [
        toolCallId,
        { detachedAtMs, lastUpdatedAtMs: detachedAtMs },
      ]),
    );
    this.#closeInteractions("cancelled", turn, outcome.status === "succeeded");
    turn.tracker?.finishPending(outcome);
    for (const [toolCallId, owner] of this.#toolOwners) {
      if (owner === turn && !turn.detachedToolCallIds.has(toolCallId)) {
        this.#toolOwners.delete(toolCallId);
        this.#markToolSettled(toolCallId);
      }
    }
    turn.ended = true;
    turn.steerConfirmAbort.abort();
    this.#active = undefined;
    const hasSubstantiveOutput =
      turn.hasToolCalls === true ||
      turn.emittedCompactions.size > 0 ||
      turn.replyItems.some((item) => item.text.trim().length > 0);
    const identityPending =
      !nativeTurnRef &&
      outcome.status === "succeeded" &&
      options?.preservePendingIdentity === true &&
      hasSubstantiveOutput;
    this.#emit({
      type: "turn.completed",
      turnId: turn.turnId,
      ...(nativeTurnRef
        ? { nativeTurnRef }
        : identityPending
          ? { identityPending: true as const }
          : outcome.status === "succeeded"
            ? { ephemeral: true as const }
            : {}),
      outcome,
    });
    if (this.#postPromptWake && !this.#closed && !this.#faulted) this.#wakes?.observe();
    this.#postPromptWake = false;
    // Older CLIs or unlucky timing can miss the realtime session_info_update; a
    // successful Turn that still has no title falls back to one stored-title read.
    if (
      outcome.status === "succeeded" &&
      !this.#publishedTitle &&
      !this.#closed &&
      !this.#faulted
    ) {
      const nativeSessionId = this.nativeRef?.nativeSessionId;
      if (nativeSessionId) void this.#refreshStoredTitle(nativeSessionId);
    }
  }
  #permission(
    turn: ActiveTurn,
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    const ref = this.nativeRef;
    const toolCallId = request.toolCall.toolCallId;
    if (
      turn.cancelled ||
      !ref ||
      request.sessionId !== ref.nativeSessionId ||
      !this.#isCurrent(turn)
    )
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    if (toolCallId !== undefined) {
      const detached = turn.detachedToolCallIds.get(toolCallId);
      if (detached) detached.lastUpdatedAtMs = Date.now();
    }
    const interactionId = hostInteractionIdSchema.parse(randomUUID());
    const projected = projectAcpApprovalInteraction({
      interactionId,
      sessionId: ref.nativeSessionId,
      turnId: turn.turnId,
      cwd: this.#options.cwd,
      request,
    });
    return new Promise((resolve) => {
      this.#pending.set(interactionId, {
        owner: turn,
        toolCallId,
        interaction: projected.interaction,
        cancelValue: { outcome: { outcome: "cancelled" } },
        resolve: (value) => resolve(value as RequestPermissionResponse),
        respond: (command) => {
          if (command.response.type !== "approval")
            throw new Error("Mismatched interaction response");
          return buildAcpPermissionResponse({
            actionId: command.response.actionId,
            actionToOptionId: projected.actionToOptionId,
          });
        },
      });
      turn.backgroundWait?.onInteractionStart();
      this.#channel.emit({ kind: "interaction", interaction: projected.interaction });
    });
  }
  #ensureWakeInteractionOwner(
    toolCallId: string | undefined,
    sessionId: string | undefined,
  ): ActiveTurn | undefined {
    const ref = this.nativeRef;
    if (
      this.#closed ||
      this.#faulted ||
      this.#opening ||
      this.#historyOperation ||
      !ref ||
      (sessionId !== undefined && sessionId !== ref.nativeSessionId) ||
      !this.#transport?.hasParkedPrompt?.()
    )
      return undefined;
    if (toolCallId !== undefined && this.#settledToolCallIds.has(toolCallId)) {
      return undefined;
    }
    const active = this.#active;
    if (active) {
      return active.wakeInteraction && !active.ended && !active.cancelled ? active : undefined;
    }
    const wakeTurnId = hostTurnIdSchema.parse(randomUUID());
    const owner: ActiveTurn = {
      turnId: wakeTurnId,
      cancelled: false,
      ended: false,
      promptPhase: "notSubmitted",
      wakeInteraction: true,
      accounting: new AbortController(),
      steerConfirmAbort: new AbortController(),
      detachedToolCallIds: new Map(),
      emittedCompactions: new Set(),
      replyItems: [],
      openReplies: new Set(),
      replyCursor: 0,
      nativeReplyCursor: 0,
    };
    this.#active = owner;
    this.#emit({ type: "turn.autonomous.started", turnId: wakeTurnId, input: [] });
    this.#emit({ type: "turn.started", turnId: wakeTurnId });
    return owner;
  }
  #maybeFinishWakeInteractionOwner(turn: ActiveTurn): void {
    if (!turn.wakeInteraction || !this.#isCurrent(turn)) return;
    for (const pending of this.#pending.values()) {
      if (pending.owner === turn) return;
    }
    this.#finish(turn, { status: turn.cancelled ? "cancelled" : "succeeded" });
  }
  #sessionPermission(request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const toolCallId =
      typeof request.toolCall.toolCallId === "string" && request.toolCall.toolCallId.length > 0
        ? request.toolCall.toolCallId
        : undefined;
    const existingOwner = toolCallId ? this.#toolOwners.get(toolCallId) : undefined;
    if (existingOwner) return this.#permission(existingOwner, request);
    const wakeOwner = this.#ensureWakeInteractionOwner(toolCallId, request.sessionId);
    if (!wakeOwner) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    if (toolCallId !== undefined) this.#toolOwners.set(toolCallId, wakeOwner);
    return this.#permission(wakeOwner, request);
  }
  #question(
    turn: ActiveTurn,
    request: CreateElicitationRequest,
  ): Promise<CreateElicitationResponse> {
    const ref = this.nativeRef;
    const toolCallId =
      "toolCallId" in request && typeof request.toolCallId === "string"
        ? request.toolCallId
        : undefined;
    if (
      turn.cancelled ||
      !ref ||
      ("sessionId" in request && request.sessionId !== ref.nativeSessionId) ||
      (!this.#isCurrent(turn) &&
        (toolCallId === undefined || !turn.detachedToolCallIds.has(toolCallId)))
    )
      return Promise.resolve({ action: "cancel" });
    if (toolCallId !== undefined) {
      const detached = turn.detachedToolCallIds.get(toolCallId);
      if (detached) detached.lastUpdatedAtMs = Date.now();
    }
    const interactionId = hostInteractionIdSchema.parse(randomUUID());
    const itemId = toolCallId ? turn.tracker?.activeToolItemId(toolCallId) : undefined;
    const rawInput = toolCallId ? turn.tracker?.rawToolInput(toolCallId) : undefined;
    const rawQuestions =
      rawInput && typeof rawInput === "object" && "questions" in rawInput
        ? rawInput.questions
        : rawInput;
    const projected = projectAcpQuestionInteraction({
      interactionId,
      sessionId: ref.nativeSessionId,
      turnId: turn.turnId,
      ...(itemId ? { itemId } : {}),
      request,
      ...(rawQuestions !== undefined ? { rawQuestions } : {}),
    });
    return new Promise((resolve) => {
      this.#pending.set(interactionId, {
        owner: turn,
        ...(toolCallId ? { toolCallId } : {}),
        interaction: projected.interaction,
        cancelValue: { action: "cancel" },
        resolve: (value) => resolve(value as CreateElicitationResponse),
        respond: (command) => {
          if (command.response.type !== "question")
            throw new Error("Mismatched interaction response");
          return buildAcpElicitationResponse({
            response: command.response,
            fieldMap: projected.fieldMap,
          });
        },
      });
      turn.backgroundWait?.onInteractionStart();
      this.#channel.emit({ kind: "interaction", interaction: projected.interaction });
    });
  }
  #sessionQuestion(request: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    const toolCallId =
      "toolCallId" in request &&
      typeof request.toolCallId === "string" &&
      request.toolCallId.length > 0
        ? request.toolCallId
        : undefined;
    const sessionId =
      "sessionId" in request && typeof request.sessionId === "string"
        ? request.sessionId
        : undefined;
    const existingOwner = toolCallId ? this.#toolOwners.get(toolCallId) : undefined;
    if (existingOwner) return this.#question(existingOwner, request);
    const wakeOwner = this.#ensureWakeInteractionOwner(toolCallId, sessionId);
    if (!wakeOwner) return Promise.resolve({ action: "cancel" });
    if (toolCallId !== undefined) this.#toolOwners.set(toolCallId, wakeOwner);
    return this.#question(wakeOwner, request);
  }
  #respond(command: InteractionRespondCommand): HarnessResult<InteractionRespondAccepted> {
    const pending = this.#pending.get(command.interactionId);
    if (!pending || pending.owner.cancelled || this.#closed || this.#faulted)
      return err("invalidState", "Interaction is no longer active");
    const interaction = pending.interaction;
    let error: HarnessError | null;
    if (interaction.type === "approval" && command.response.type === "approval")
      error = validateHostApprovalResponse(interaction, command.response);
    else if (interaction.type === "question" && command.response.type === "question")
      error = validateHostQuestionResponse(interaction, command.response);
    else return err("invalidRequest", "Mismatched interaction response");
    if (error) return { ok: false, error };
    const value = pending.respond(command);
    this.#pending.delete(command.interactionId);
    pending.owner.backgroundWait?.onInteractionEnd();
    if (pending.toolCallId !== undefined) {
      const detached = pending.owner.detachedToolCallIds.get(pending.toolCallId);
      if (detached) {
        detached.lastUpdatedAtMs = Date.now();
      }
    }
    pending.resolve(value);
    this.#emit({
      type: "interaction.closed",
      interactionId: command.interactionId,
      turnId: interaction.turnId,
      reason: "responded",
    });
    this.#maybeFinishWakeInteractionOwner(pending.owner);
    return ok({ accepted: true });
  }
  #closeInteractions(
    reason: "cancelled",
    owner?: ActiveTurn,
    preserveDetached = false,
    toolCallId?: string,
  ): void {
    for (const [id, pending] of this.#pending) {
      if (owner && pending.owner !== owner) continue;
      if (toolCallId !== undefined && pending.toolCallId !== toolCallId) continue;
      if (
        preserveDetached &&
        pending.interaction.type === "question" &&
        pending.toolCallId !== undefined &&
        pending.owner.detachedToolCallIds.has(pending.toolCallId)
      )
        continue;
      this.#pending.delete(id);
      pending.owner.backgroundWait?.onInteractionEnd();
      pending.resolve(pending.cancelValue);
      this.#emit({
        type: "interaction.closed",
        interactionId: hostInteractionIdSchema.parse(id),
        turnId: pending.interaction.turnId,
        reason,
      });
    }
  }
  #settleDetachedOwners(outcome: HostItemOutcome): void {
    const owners = new Set(this.#toolOwners.values());
    for (const owner of owners) {
      if (owner.detachedToolCallIds.size === 0) continue;
      owner.tracker?.finishDetached(outcome);
      for (const toolCallId of owner.detachedToolCallIds.keys()) {
        this.#toolOwners.delete(toolCallId);
        this.#markToolSettled(toolCallId);
      }
      owner.detachedToolCallIds.clear();
    }
  }
  handleTransportFault(error: AntigravityTransportError): void {
    if (this.#closed || this.#faulted) return;
    this.#faulted = true;
    this.#active?.backgroundWait?.stop();
    this.#schedules.clearAll();
    this.#resetCommandCatalog();
    clearTimeout(this.#usageRetry);
    this.#abort.abort();
    this.#wakes?.close();
    this.#postPromptWake = false;
    this.#closeInteractions("cancelled");
    const active = this.#active;
    if (this.nativeRef) {
      const recorded = active
        ? this.#recordPromptWindow(active, this.nativeRef.nativeSessionId)
        : false;
      if (!recorded && this.#unsavedPromptWindows.length) {
        void this.#flushPromptWindows(this.nativeRef.nativeSessionId);
      }
    }
    if (active) this.#finish(active, { status: "failed", error: normalizeAntigravityError(error) });
    this.#settleDetachedOwners({ status: "failed", error: normalizeAntigravityError(error) });
    this.#emit({ type: "session.faulted", error: normalizeAntigravityError(error) });
    this.#channel.end();
    this.#subagents.stop();
    void this.#transport?.close().catch(() => undefined);
  }
  close(): Promise<void> {
    return (this.#closing ??= this.#close().catch((error) => {
      this.#closing = undefined;
      throw error;
    }));
  }
  async #close(): Promise<void> {
    this.#closed = true;
    this.#active?.backgroundWait?.stop();
    this.#schedules.clearAll();
    this.#resetCommandCatalog();
    clearTimeout(this.#usageRetry);
    this.#abort.abort();
    this.#wakes?.close();
    this.#postPromptWake = false;
    this.#pendingTitle = undefined;
    this.#closeInteractions("cancelled");
    const active = this.#active;
    if (active && this.nativeRef) this.#recordPromptWindow(active, this.nativeRef.nativeSessionId);
    if (active) this.#finish(active, { status: "cancelled", reason: "Session closed" });
    this.#settleDetachedOwners({ status: "cancelled", reason: "Session closed" });
    this.#channel.end();
    this.#transport?.setSessionEventHandler(null);
    this.#transport?.setSessionInteractionHandler(null);
    try {
      if (active?.promptPhase === "submitted" && !active.cancelled) {
        const cancelTimeoutMs = Math.min(this.#options.adapter.closeTimeoutMs ?? 2_000, 2_000);
        let cancelTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          this.#transport?.cancel().catch(() => undefined) ?? Promise.resolve(),
          new Promise<void>((resolve) => {
            cancelTimer = setTimeout(resolve, cancelTimeoutMs);
            cancelTimer.unref?.();
          }),
        ]);
        if (cancelTimer) clearTimeout(cancelTimer);
      }
      await Promise.all([this.#transport?.close(), this.#subagents.close()]);
      await this.#promptWindowWrites;
      if (this.nativeRef && this.#unsavedPromptWindows.length) {
        await this.#flushPromptWindows(this.nativeRef.nativeSessionId, { propagateError: true });
      }
    } finally {
      this.#options.onClosed(this);
    }
  }
}

/** Host text input can carry inline image data URIs without changing the public text contract. */
function promptParts(command: Pick<TurnStartCommand, "input">): AntigravityPromptInputPart[] {
  return command.input.flatMap((part): AntigravityPromptInputPart[] => {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([a-zA-Z0-9+/=\r\n]+)$/u.exec(
      part.text.trim(),
    );
    return match
      ? [
          {
            type: "image",
            mimeType: match[1] ?? "image/png",
            data: (match[2] ?? "").replace(/\s/gu, ""),
          },
        ]
      : [{ type: "text", text: part.text }];
  });
}

function mergePromptUsage(
  left: AntigravityPromptUsage | undefined,
  right: AntigravityPromptUsage | undefined,
): AntigravityPromptUsage | undefined {
  if (!left) return right;
  if (!right) return left;
  const sum = (a: number | undefined, b: number | undefined): number | undefined =>
    a !== undefined && b !== undefined ? a + b : undefined;
  const inputTokens = sum(left.inputTokens, right.inputTokens);
  const outputTokens = sum(left.outputTokens, right.outputTokens);
  const cachedReadTokens = sum(left.cachedReadTokens, right.cachedReadTokens);
  const cachedWriteTokens = sum(left.cachedWriteTokens, right.cachedWriteTokens);
  const thoughtTokens = sum(left.thoughtTokens, right.thoughtTokens);
  const totalTokens = sum(left.totalTokens, right.totalTokens);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

export class AntigravityAdapter implements HarnessAdapter {
  readonly harnessId = harnessId;
  readonly auth: AntigravityAuthController;
  readonly commandCatalog = ANTIGRAVITY_COMMAND_CATALOG;
  readonly liveCommandCatalog = true;
  readonly normalizeStoredModelRef = normalizeAntigravityStoredModelRef;
  readonly recoverStoredThinkingOption = recoverAntigravityStoredThinkingOption;
  readonly sessionImport: AntigravitySessionImport;
  readonly usageStatistics: ReturnType<typeof createAntigravityUsageStatistics>;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #sessions = new Set<AntigravitySession>();
  readonly #recentOwnNativeSessionIds = new Map<string, number>();
  readonly #cache = new Map<string, HarnessInspection>();
  readonly #inflight = new Map<string, Promise<HarnessInspection>>();
  readonly #abort = new AbortController();
  #closed = false;
  #quota: AntigravityQuotaReading | null = null;
  #quotaFetchedAt = Number.NEGATIVE_INFINITY;
  #quotaFailureCount = 0;
  #quotaGeneration = 0;
  #quotaRefresh: Promise<AntigravityQuotaReading | null> | undefined;
  #quotaRefreshForce = false;
  #quotaCwd = process.cwd();
  #activePlan: string | undefined;
  #planProbe: Promise<string | undefined> | undefined;
  readonly #activeProbes = new Set<{ abort: AbortController; done: Promise<void> }>();
  constructor(readonly options: AntigravityAdapterOptions = {}) {
    this.#environment = options.environment ?? process.env;
    this.auth = new AntigravityAuthController({
      ...(options.command ? { command: options.command } : {}),
      environment: this.#environment,
      ...(options.authSlotsDir ? { authSlotsDir: options.authSlotsDir } : {}),
      ...(options.authDependencies ? { dependencies: options.authDependencies } : {}),
      hasActiveTurn: () => [...this.#sessions].some((session) => session.hasActiveTurn),
      closeIdleSessions: async () => {
        const sessions = [...this.#sessions];
        await Promise.all([
          ...sessions.map((session) => session.close()),
          this.#abortAndAwaitLiveProbes(),
        ]);
      },
      ownNativeSessionIds: () => this.#ownNativeSessionIds(),
      onAuthChanged: () => this.#invalidateAuthCaches(),
    });
    this.sessionImport = new AntigravitySessionImport(this.#environment);
    this.usageStatistics = createAntigravityUsageStatistics(this.#environment);
  }
  #recordOwnNativeSessionId(nativeSessionId: string | undefined): void {
    if (!nativeSessionId) return;
    const now = Date.now();
    this.#recentOwnNativeSessionIds.set(nativeSessionId, now);
    const cutoff = now - 5 * 60_000;
    for (const [id, seenAt] of this.#recentOwnNativeSessionIds) {
      if (seenAt < cutoff) this.#recentOwnNativeSessionIds.delete(id);
    }
  }
  #ownNativeSessionIds(): Set<string> {
    const ids = new Set<string>();
    const cutoff = Date.now() - 5 * 60_000;
    for (const [id, seenAt] of this.#recentOwnNativeSessionIds) {
      if (seenAt >= cutoff) ids.add(id);
      else this.#recentOwnNativeSessionIds.delete(id);
    }
    for (const session of this.#sessions) {
      const id = session.nativeRef?.nativeSessionId;
      if (id) ids.add(id);
    }
    return ids;
  }
  async #abortAndAwaitLiveProbes(): Promise<void> {
    const probes = [...this.#activeProbes];
    for (const probe of probes) {
      probe.abort.abort();
    }
    await Promise.allSettled(probes.map((probe) => probe.done));
  }
  #invalidateAuthCaches(): void {
    this.#cache.clear();
    this.#inflight.clear();
    this.#quotaGeneration += 1;
    this.#quota = null;
    this.#quotaFetchedAt = Number.NEGATIVE_INFINITY;
    this.#quotaFailureCount = 0;
    this.#quotaRefreshForce = false;
    this.#activePlan = undefined;
    this.#planProbe = undefined;
    for (const probe of this.#activeProbes) {
      probe.abort.abort();
    }
  }
  #knownCatalog(cwd: string): HarnessModelCatalog | undefined {
    const exact = this.#cache.get(`${path.resolve(cwd)}\0catalog`);
    if (exact?.status === "ready" && exact.catalog.models.length > 0) return exact.catalog;
    for (const [key, entry] of this.#cache) {
      if (
        key.endsWith("\0catalog") &&
        entry.status === "ready" &&
        entry.catalog.models.length > 0
      ) {
        return entry.catalog;
      }
    }
    return undefined;
  }
  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    if (this.#closed)
      return {
        status: "unavailable",
        error: { code: "invalidState", message: "Adapter is closed", retryable: false },
      };
    const cwd = path.resolve(input.cwd ?? process.cwd());
    const key = `${cwd}\0${input.purpose ?? "catalog"}`;
    const cached = this.#cache.get(key);
    const inFlight = this.#inflight.get(key);
    if (!input.refresh && cached) return cached;
    if (!input.refresh && inFlight) return inFlight;
    if (input.refresh) {
      this.#cache.clear();
      this.#inflight.clear();
    }
    const pending = this.#inspect(cwd, input.purpose)
      .then((result) => {
        if (!this.#closed && this.#inflight.get(key) === pending && result.status === "ready")
          this.#cache.set(key, result);
        return result;
      })
      .finally(() => {
        if (this.#inflight.get(key) === pending) this.#inflight.delete(key);
      });
    this.#inflight.set(key, pending);
    return pending;
  }
  async #inspect(cwd: string, purpose?: "availability"): Promise<HarnessInspection> {
    try {
      const command = resolveAntigravityExecutable({
        ...(this.options.command ? { command: this.options.command } : {}),
        environment: this.#environment,
      });
      if (!command)
        return {
          status: "notInstalled",
          error: {
            code: "notInstalled",
            message: "Antigravity CLI (agy) is not installed",
            retryable: false,
          },
        };
      const versionOutput = await runCli(
        command,
        ["--version"],
        cwd,
        this.#environment,
        this.options.inspectTimeoutMs ?? 20_000,
        this.#abort.signal,
      );
      const version = /\b(\d+)\.(\d+)\.(\d+)\b/u.exec(versionOutput);
      const minimum = ANTIGRAVITY_MIN_ACP_VERSION.split(".").map(Number);
      const supported =
        version &&
        [1, 2, 3].reduce(
          (comparison, index) =>
            comparison || Math.sign(Number(version[index]) - Number(minimum[index - 1])),
          0,
        ) >= 0;
      if (!supported)
        return {
          status: "unavailable",
          error: {
            code: "unsupported",
            message: `Antigravity ACP requires agy >= ${ANTIGRAVITY_MIN_ACP_VERSION}; upgrade the CLI. Detected: ${version?.[0] ?? "unknown"}`,
            retryable: false,
          },
        };
      this.#quotaCwd = cwd;
      const catalog =
        purpose === "availability"
          ? { models: [], thinkingOptions: [] }
          : parseAntigravityModels(
              await runCli(
                command,
                ["models"],
                cwd,
                this.#environment,
                this.options.inspectTimeoutMs ?? 20_000,
                this.#abort.signal,
              ),
            );
      return {
        status: "ready",
        catalog,
        capabilities: antigravitySessionCapabilities,
        permissionModes: ANTIGRAVITY_PERMISSION_MODE_CATALOG,
      };
    } catch (error) {
      const normalized = normalizeAntigravityError(error);
      return {
        status: normalized.code === "notInstalled" ? "notInstalled" : "error",
        error: normalized,
      };
    }
  }
  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closed) return err("invalidState", "Adapter is closed");
    if (!input.cwd || !path.isAbsolute(input.cwd))
      return err("invalidRequest", "cwd must be an absolute directory");
    try {
      if (!(await stat(input.cwd)).isDirectory())
        return err("invalidRequest", "cwd is not a directory");
    } catch {
      return err("invalidRequest", "cwd is unavailable");
    }
    if (input.kind === "fork" || input.kind === "rollbackLastTurn") {
      const source = [...this.#sessions].find(
        (session) => session.nativeRef?.nativeSessionId === input.sourceRef.nativeSessionId,
      );
      // A live fork reads only a WAL snapshot. It never reserves the writer's Session.
      const liveSource = input.kind === "fork" && source?.isActive ? source : undefined;
      const release = liveSource ? undefined : source?.reserveHistoryOperation();
      if (source && !liveSource && !release)
        return err("sessionBusy", "Source Session is busy; retry when idle", true);
      const common = {
        harnessId,
        adapterEnvironment: this.#environment,
        ...(source ? { sourcePromptWindows: () => source.currentPromptWindows() } : {}),
        openSession: async (resume: Extract<OpenSessionInput, { kind: "resume" }>) => {
          const result = await this.open(resume);
          if (!result.ok || !(result.value instanceof AntigravitySession)) return result;
          try {
            // Derived Sessions must confirm the target cwd and configuration before publication.
            await result.value.initialize();
            if (this.#closed) {
              await result.value.close();
              return err("invalidState", "Adapter is closed");
            }
            return result;
          } catch (error) {
            await result.value.close().catch(() => undefined);
            return { ok: false as const, error: normalizeAntigravityError(error) };
          }
        },
      };
      try {
        return await (input.kind === "fork"
          ? forkAntigravitySession({
              ...common,
              input,
              ...(liveSource ? { sourceSession: liveSource } : {}),
            })
          : rollbackAntigravityLastTurn({ ...common, input }));
      } finally {
        release?.();
      }
    }
    if (input.kind === "resume" && !validNativeSessionRef(input.nativeRef, harnessId))
      return err("invalidRequest", "Invalid Antigravity Native Session");
    const locator = input.kind === "resume" ? input.nativeRef.locator : undefined;
    const unattended =
      input.kind === "create"
        ? input.executionPolicy === "unattended-full-access"
        : !!locator &&
          typeof locator === "object" &&
          !Array.isArray(locator) &&
          locator.executionPolicy === "unattended-full-access";
    if (unattended && input.permissionModeId && input.permissionModeId !== SKIP)
      return err("invalidRequest", "Unattended execution requires Skip permissions");
    if (input.permissionModeId) {
      try {
        decodeAntigravityPermissionModeId(input.permissionModeId);
      } catch {
        return err("invalidRequest", "Unknown Antigravity Permission Mode");
      }
    }
    const savedSkip =
      locator &&
      typeof locator === "object" &&
      !Array.isArray(locator) &&
      locator.permissionModeId === SKIP;
    const session = new AntigravitySession({
      cwd: input.cwd,
      environment: { ...this.#environment, ...input.environment },
      model: input.model,
      thinkingOptionId: input.thinkingOptionId,
      permissionModeId: unattended
        ? harnessPermissionModeIdSchema.parse(SKIP)
        : (input.permissionModeId ??
          (input.kind === "create"
            ? ANTIGRAVITY_DEFAULT_PERMISSION_MODE_ID
            : savedSkip
              ? harnessPermissionModeIdSchema.parse(SKIP)
              : undefined)),
      ...(input.kind === "resume" ? { nativeRef: input.nativeRef } : {}),
      unattended,
      adapter: this.options,
      liveAccount: () => this.auth.liveAccountEmail(),
      knownCatalog: () => this.#knownCatalog(input.cwd),
      quota: {
        read: (modelId) => (this.#quota ? projectAntigravityQuota(this.#quota, modelId) : null),
        refresh: (options) => void this.#refreshQuota(false, options).catch(() => undefined),
      },
      onClosed: (closed) => {
        this.#recordOwnNativeSessionId(closed.nativeRef?.nativeSessionId);
        this.#sessions.delete(closed);
      },
    });
    if (input.kind === "resume") {
      this.#recordOwnNativeSessionId(input.nativeRef.nativeSessionId);
    }
    this.#sessions.add(session);
    try {
      if (this.#closed) {
        await session.close();
        return err("invalidState", "Adapter is closed");
      }
      return ok(session);
    } catch (error) {
      await session.close().catch(() => undefined);
      return { ok: false, error: normalizeAntigravityError(error) };
    }
  }
  async readSnapshot(input: ReadThreadSnapshotInput): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#closed) return err("invalidState", "Adapter is closed");
    if (!validNativeSessionRef(input.nativeRef, harnessId)) {
      return err("invalidRequest", "Invalid Antigravity Native Session");
    }
    try {
      const environment: NodeJS.ProcessEnv = { ...this.#environment };
      if (input.environment) {
        for (const [key, value] of Object.entries(input.environment)) {
          if (value !== undefined) environment[key] = value;
        }
      }
      const promptWindows = await readPromptWindows(
        input.nativeRef.nativeSessionId,
        environment,
      ).catch(() => []);
      const { events, eventTimestamps } = await readNativeHistory(
        input.nativeRef.nativeSessionId,
        antigravityHome(environment),
        { promptWindows },
      );
      const turns = projectReplayedEventsToTurns({
        nativeSessionId: input.nativeRef.nativeSessionId,
        cwd: input.cwd,
        events,
        eventTimestamps,
        ...(this.options.toolOutputLimit !== undefined
          ? { outputLimit: this.options.toolOutputLimit }
          : {}),
      });
      return ok({ turns });
    } catch {
      return err("nativeFailure", "Antigravity history unavailable");
    }
  }

  readonly subagents: HarnessSubagentCapability = {
    supportsAvailableOnly: true,
    readStatus: async (input) => {
      if (this.#closed) return null;
      if (!validNativeSessionRef(input.parent, harnessId)) return null;
      return readNativeSubagentStatus(
        antigravityHome(this.#environment),
        input.parent.nativeSessionId,
        input.nativeSubagentId,
      );
    },
    readSnapshot: async (input) => {
      if (this.#closed) return err("invalidState", "Adapter is closed");
      if (!validNativeSessionRef(input.parent, harnessId))
        return err("invalidRequest", "Invalid parent Native Session");
      const home = antigravityHome(this.#environment);
      const status = await readNativeSubagentStatus(
        home,
        input.parent.nativeSessionId,
        input.nativeSubagentId,
      );
      if (!status)
        return err("sessionNotFound", "Native Subagent does not belong to this parent Session");
      return readSubagentTranscript({
        parentId: input.parent.nativeSessionId,
        childId: input.nativeSubagentId,
        cwd: input.cwd,
        status,
        outputLimit: this.options.toolOutputLimit ?? 64_000,
        home,
      });
    },
  };
  credits(): AntigravityQuotaSnapshot | null {
    return this.#quota ? projectAntigravityQuota(this.#quota) : null;
  }
  async refreshCredits(): Promise<AntigravityQuotaSnapshot | null> {
    const activeTurn = [...this.#sessions].some((session) => session.hasActiveTurn);
    const quota = await this.#refreshQuota(false, { activeTurn });
    return quota ? projectAntigravityQuota(quota) : null;
  }
  #quotaCooldownMs(): number {
    return Math.min(
      QUOTA_REFRESH_MAX_BACKOFF_MS,
      QUOTA_REFRESH_COOLDOWN_MS *
        2 ** Math.min(this.#quotaFailureCount, QUOTA_BACKOFF_MAX_EXPONENT),
    );
  }
  async #refreshQuota(
    force = false,
    options?: { activeTurn?: boolean },
  ): Promise<AntigravityQuotaReading | null> {
    if (this.#closed) return null;
    if (!force && !this.#quotaRefresh) {
      if (options?.activeTurn && this.#quotaFetchedAt !== Number.NEGATIVE_INFINITY) {
        return this.#quota;
      }
      if (Date.now() - this.#quotaFetchedAt < this.#quotaCooldownMs()) {
        return this.#quota;
      }
    }
    if (force) this.#quotaRefreshForce = true;
    const generation = this.#quotaGeneration;
    const flight = (this.#quotaRefresh ??= (async () => {
      const command = resolveAntigravityExecutable({
        ...(this.options.command ? { command: this.options.command } : {}),
        environment: this.#environment,
      });
      let severeFailure = false;
      const quota = command
        ? await fetchAntigravityQuota((args) =>
            runQuotaCli(
              command,
              args,
              this.#quotaCwd,
              this.#environment,
              this.options.inspectTimeoutMs ?? 20_000,
              this.#abort.signal,
              (stderr) => {
                if (QUOTA_SEVERE_ERROR_PATTERN.test(stderr)) severeFailure = true;
              },
            ),
          )
        : null;
      if (!this.#closed && generation === this.#quotaGeneration) {
        if (quota) {
          this.#quota = quota;
          this.#quotaFailureCount = 0;
        } else {
          if (this.#quotaRefreshForce) this.#quota = null;
          this.#quotaFailureCount = Math.min(
            QUOTA_BACKOFF_MAX_EXPONENT,
            this.#quotaFailureCount + (severeFailure ? 2 : 1),
          );
        }
      }
      return this.#closed || generation !== this.#quotaGeneration ? null : quota;
    })().finally(() => {
      if (!this.#closed && generation === this.#quotaGeneration) this.#quotaFetchedAt = Date.now();
      this.#quotaRefresh = undefined;
      this.#quotaRefreshForce = false;
    }));
    const quota = await flight;
    if (this.#closed) return null;
    if (quota) return quota;
    return force ? null : this.#quota;
  }
  async #resolveActivePlan(force: boolean, persistedPlan?: string): Promise<string | undefined> {
    if (!force && this.#activePlan) return this.#activePlan;
    if (!force && persistedPlan) {
      this.#activePlan = persistedPlan;
      return persistedPlan;
    }
    if (this.#planProbe) return this.#planProbe;
    const command = resolveAntigravityExecutable({
      ...(this.options.command ? { command: this.options.command } : {}),
      environment: this.#environment,
    });
    if (!command) return this.#activePlan;
    const generation = this.#quotaGeneration;
    const probeAbort = new AbortController();
    const onAdapterAbort = () => probeAbort.abort();
    if (this.#abort.signal.aborted) {
      probeAbort.abort();
    } else {
      this.#abort.signal.addEventListener("abort", onAdapterAbort, { once: true });
    }
    const flight = probeAntigravityAcpTier(command, this.#environment, {
      timeoutMs: Math.min(this.options.inspectTimeoutMs ?? 12_000, 12_000),
      signal: probeAbort.signal,
    })
      .then((plan) => {
        if (!this.#closed && generation === this.#quotaGeneration && plan) {
          this.#activePlan = plan;
          void this.auth.recordActiveSlotPlan(plan).catch(() => undefined);
        }
        return plan ?? this.#activePlan;
      })
      .catch(() => this.#activePlan)
      .finally(() => {
        this.#abort.signal.removeEventListener("abort", onAdapterAbort);
        if (this.#planProbe === flight) this.#planProbe = undefined;
      });
    const probeEntry = {
      abort: probeAbort,
      done: flight.then(
        () => undefined,
        () => undefined,
      ),
    };
    this.#activeProbes.add(probeEntry);
    void probeEntry.done.finally(() => {
      this.#activeProbes.delete(probeEntry);
    });
    this.#planProbe = flight;
    return flight;
  }
  async inspectAccount(input?: InspectHarnessAccountInput) {
    const force = input?.refresh === true;
    const activeTurn = [...this.#sessions].some((session) => session.hasActiveTurn);
    const [quota, activeProfile] = await Promise.all([
      this.#refreshQuota(force, force ? undefined : { activeTurn }),
      this.auth.readActiveSlotProfile(),
    ]);
    const credits = quota ? projectAntigravityQuota(quota) : null;
    if (!credits) return null;
    const plan = activeProfile.plan ?? this.#activePlan;
    if (activeProfile.email && (force || !plan)) {
      void this.#resolveActivePlan(force, activeProfile.plan).catch(() => undefined);
    }
    const projectedCredits = {
      usedPercent: credits.usedPercent,
      periodType: credits.periodType,
      ...(credits.label ? { label: credits.label } : {}),
      ...(credits.scope ? { scope: credits.scope } : {}),
      ...(credits.resetsAt ? { resetsAt: credits.resetsAt } : {}),
      ...(credits.productUsage ? { productUsage: credits.productUsage } : {}),
    };
    void this.auth
      .recordActiveSlotCredits(projectedCredits, quota?.fetchedAt, plan)
      .catch(() => undefined);
    return {
      ...(activeProfile.email ? { email: activeProfile.email } : {}),
      ...(plan ? { plan } : {}),
      credits: projectedCredits,
    };
  }
  async close(): Promise<void> {
    this.#closed = true;
    this.#abort.abort();
    this.#cache.clear();
    this.#inflight.clear();
    this.#quotaGeneration += 1;
    this.#quota = null;
    this.#quotaFetchedAt = Number.NEGATIVE_INFINITY;
    this.#quotaFailureCount = 0;
    this.#quotaRefreshForce = false;
    this.#activePlan = undefined;
    this.#planProbe = undefined;
    await Promise.resolve(this.auth.dispose?.()).catch(() => undefined);
    await Promise.all([
      ...[...this.#sessions].map((session) => session.close()),
      this.#abortAndAwaitLiveProbes(),
    ]);
    this.#sessions.clear();
  }
}
