import {
  configureSubagentEvent,
  configureSubagentSnapshot,
  type SubagentConfiguration,
} from "@codexhost/harness-adapter";
import { claudeUsageHistory, type ClaudeUsageRecord } from "./claude-usage.js";
import { createClaudeUsageStatistics } from "./claude-usage-statistics.js";
import {
  claudePromptCacheFromMessages,
  claudePromptCacheIndicators,
  claudePromptCacheTtlSeconds,
  type ClaudePromptCacheTtlSeconds,
} from "./claude-prompt-cache.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { loadClaudeSdk } from "./claude-sdk.js";
import {
  HarnessOutputChannel,
  parseHostUsage,
  sanitizeDiagnosticTail,
  validateHostApprovalResponse,
  validateHostQuestionResponse,
  type HarnessAdapter,
  type HarnessAuthCapability,
  type HarnessCommandAccepted,
  type HarnessCommandCapability,
  type HarnessCommandInvocation,
  type HarnessError,
  type HarnessInspection,
  type HarnessModelRef,
  type HarnessPermissionModeId,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionCapabilities,
  type HarnessSessionImportCapability,
  type HarnessSessionState,
  type HarnessSubagentCapability,
  type HostAgentMessageItem,
  type HostApprovalInteraction,
  type HostCommand,
  type HostContextCompactionItem,
  type HostEvent,
  type HostItemOutcome,
  type HostQuestionInteraction,
  type HostReasoningItem,
  type HostUsage,
  type HostUsageRequest,
  type InspectHarnessInput,
  type InteractionRespondAccepted,
  type InteractionRespondCommand,
  type ModelSelectCommand,
  type ModelSelectCompleted,
  type OpenSessionInput,
  type PermissionModeSelectCommand,
  type PermissionModeSelectCompleted,
  type ReadThreadSnapshotInput,
  type HostThreadSnapshot,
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
  accountCreditsSnapshotSchema,
  catalogModelForRef,
  harnessCommandCatalogSchema,
  type HarnessCommandCatalog,
  harnessIdSchema,
  hostInteractionIdSchema,
  hostItemIdSchema,
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
  type AccountBalanceSnapshot,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
  type HarnessId,
  type HarnessModelCatalog,
  type HarnessSessionImportCandidate,
  type HarnessThinkingOptionId,
  type HostInteractionId,
  type NativeSessionRef,
  type NativeTurnRef,
} from "@codexhost/shared-contracts";

import { ClaudeBackgroundOccupancy } from "./background-occupancy.js";
import { ClaudeAuthController, type ClaudeAuthDependencies } from "./claude-auth.js";
import {
  probeClaudeCustomProviderAccounts,
  type ClaudeCustomProviderAccountsProbeResult,
} from "./custom-provider-quota.js";
import { ClaudeUltracodeUnavailableError, claudeUltracodeFailure } from "./ultracode.js";
import { ClaudeSessionImportIndex } from "./claude-session-import.js";
import { SessionImportScope } from "@codexhost/harness-adapter/session-import";
import { ClaudeCodeExecutableError, resolveClaudeCodeExecutable } from "./command.js";
import { ClaudePendingSessions, isPendingClaudeSession } from "./pending-session.js";
import { forkClaudeSession } from "./claude-fork.js";
import { remapForkedSessionReferences } from "./claude-fork-references.js";
import {
  isPersistedClaudeMessageId,
  mapClaudeSnapshot,
  mapClaudeSubagentSnapshot,
} from "./claude-history.js";
import { claudeTranscriptItemId } from "./item-identity.js";
import { readClaudeTranscript } from "./claude-transcript.js";
import { readClaudeQueuedCommand } from "./claude-queued-command.js";
import { withCloseFailureDetail } from "./close-diagnostics.js";
import {
  CLAUDE_DEFAULT_MODEL_REF,
  claudeModelValue,
  normalizeClaudeModelCatalog,
  normalizeStoredClaudeModelRef,
} from "./model-catalog.js";
import {
  CLAUDE_BYPASS_PERMISSIONS_UNAVAILABLE_MESSAGE,
  CLAUDE_DEFAULT_PERMISSION_MODE_ID,
  claudeBypassPermissionsAvailable,
  claudePermissionModeCatalogForModels,
  decodeClaudePermissionModeId,
  encodeClaudePermissionModeId,
  type ClaudePermissionMode,
} from "./permission-modes.js";
import { ClaudeSdkModelInspector, ClaudeSdkTransport } from "./sdk-transport.js";
import { DEFAULT_WINDOWS_CLOSE_TIMEOUT_MS } from "./process-fence.js";
import {
  CLAUDE_DEFAULT_THINKING_OPTION_ID,
  CLAUDE_THINKING_OPTIONS,
  fitClaudeThinkingOptionId,
  parseClaudeThinkingOptionId,
} from "./thinking-options.js";
import { claudeDynamicCommandPrompt, claudeLiveCommandCatalog } from "./slash-commands.js";
import { claudePlanReviewResponse, createClaudePlanReview } from "./plan-review.js";
import { ClaudeSubagentLifecycle } from "./subagent-lifecycle.js";
import { ClaudeWorkflowLifecycle } from "./workflow-lifecycle.js";
import { ClaudeTaskTracker } from "./task-tracker.js";
import { ClaudeBackgroundCommandItems } from "./background-command-items.js";
import { ClaudeToolLifecycle } from "./tool-lifecycle.js";
import { estimateClaudeRequestCostUsd } from "./usage-estimate.js";
import { ClaudeSteerMissedTurnError } from "./transport.js";
import { claudeUserContent } from "./turn-input.js";
import type {
  ClaudeAdapterDependencies,
  ClaudeApprovalRequest,
  ClaudeInteractionRequest,
  ClaudeInteractionResponse,
  ClaudeLastRequestUsage,
  ClaudeModelInspector,
  ClaudePlanApprovalRequest,
  ClaudePlanLimitEvent,
  ClaudePlanLimitWindow,
  ClaudeQuestionRequest,
  ClaudeTransportFailureKind,
  ClaudeTransportTurnResult,
  ClaudeTurnEvent,
  ClaudeTurnTransport,
} from "./transport.js";

export interface ClaudeCodeAdapterOptions {
  command?: string;
  environment?: NodeJS.ProcessEnv;
  authSlotsDir?: string;
  authDependencies?: ClaudeAuthDependencies;
  closeTimeoutMs?: number;
  cancelTimeoutMs?: number;
  toolOutputLimit?: number;
  continuationQuiescenceMs?: number;
}

type SessionPhase = "open" | "closing" | "closed" | "faulted";

type ActiveInteraction =
  | {
      type: "approval";
      interaction: HostApprovalInteraction;
      request: ClaudeApprovalRequest;
    }
  | {
      type: "question";
      interaction: HostQuestionInteraction;
      request: ClaudeQuestionRequest;
    }
  | {
      type: "planApproval";
      interaction: HostQuestionInteraction;
      request: ClaudePlanApprovalRequest;
    };

interface ContextUsageRefreshRequest {
  transport: ClaudeTurnTransport;
  turnId?: TurnStartCommand["turnId"];
  generation: number;
  retryDelaysMs: readonly number[];
  detail: "summary" | "full";
}

interface RequestUsageRefreshRequest {
  turnId: TurnStartCommand["turnId"];
  messageId: string;
  boundary: number;
  generation: number;
}

/**
 * A cancelled Turn that owned background tasks ends only after Claude Code confirms they
 * stopped and stays quiet: Claude answers a stopped Subagent's notification on its own.
 */
interface TurnCancellation {
  /** Native stops not yet confirmed. */
  stopping: boolean;
  /** A Root Segment Claude started during the cancellation is being interrupted. */
  interrupting: boolean;
  quiet: ReturnType<typeof setTimeout> | null;
  /** A Segment Result that did not prove its interruption; the Turn fails once stops end. */
  failure: HarnessError | null;
}

interface ActiveTurn {
  command: TurnStartCommand;
  compactionItem: HostContextCompactionItem | null;
  item: HostAgentMessageItem | null;
  agentMessageOrdinal: number;
  assistantMessageId: string | null;
  reasoningItems: Map<string, HostReasoningItem>;
  reasoningOrdinal: number;
  pendingSubagentTranscriptCalls: Set<string>;
  subagents: ClaudeSubagentLifecycle;
  workflows: ClaudeWorkflowLifecycle;
  tools: ClaudeToolLifecycle;
  interactions: Map<HostInteractionId, ActiveInteraction>;
  interactionByRequestId: Map<string, HostInteractionId>;
  /** Native requests raised by agents; they stay open while a held Turn waits for them. */
  agentScopedRequestIds: Set<string>;
  checkpointId: string | null;
  /** Submitted or observed native User UUID, independent of the opaque Turn identity. */
  userMessageId: string | null;
  nativeTurnKey: string;
  nativeTurnRef: NativeTurnRef | null;
  cancellationRequested: boolean;
  usageRequestIds: Set<string>;
  promptCacheTtlObserved: boolean;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedCostUsd: number;
  estimatedCostAvailable: boolean;
  usageTokensCalibrated: boolean;
  usageCostCalibrated: boolean;
  held: boolean;
  /** Set while a cancelled Turn waits for its background work to stop. */
  cancellation: TurnCancellation | null;
  /** True while Claude can still produce a native result for the current Root Segment. */
  rootSegmentActive: boolean;
  /** Written steers Claude has not yet drained into a native turn; the Turn must stay open. */
  steersAwaitingNative: Set<string>;
  completion: Promise<void>;
  resolveCompletion(): void;
}

const claudeCodeHarnessId = harnessIdSchema.parse("claude-code");
export const claudeCommandCatalog = harnessCommandCatalogSchema.parse({
  commands: [
    {
      id: "claude.compact",
      invocation: "/compact",
      localizations: {
        es: {
          label: "Compactar contexto",
          description: "Compacta el contexto de la conversación actual",
        },
        "zh-CN": { label: "压缩上下文", description: "压缩当前对话上下文" },
      },
      label: "Compact context",
      description: "Compact the current conversation context",
      argumentMode: "text",
    },
    {
      id: "claude.init",
      invocation: "/init",
      label: "Initialize CLAUDE.md",
      description: "Generate a CLAUDE.md guide for this project",
      argumentMode: "none",
    },
    {
      id: "claude.recap",
      invocation: "/recap",
      label: "Recap session",
      description: "Generate a one-line session recap",
      argumentMode: "none",
    },
  ],
});

type ClaudeHarnessCommand =
  | { id: "claude.compact"; text: string | undefined }
  | { id: "claude.init" }
  | { id: "claude.recap" }
  | { id: "slash"; text: string };

function parseClaudeHarnessCommand(
  command: HarnessCommandInvocation,
): HarnessResult<ClaudeHarnessCommand> {
  if (command.commandId === "claude.init" || command.commandId === "claude.recap") {
    if (command.arguments && Object.keys(command.arguments).length > 0) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: `Claude Code ${command.commandId} command does not accept arguments`,
          retryable: false,
        },
      };
    }
    return { ok: true, value: { id: command.commandId } };
  }
  if (command.commandId !== "claude.compact") {
    return {
      ok: false,
      error: {
        code: "unsupported",
        message: `Claude Code does not expose Harness command '${command.commandId}'`,
        retryable: false,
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
        message: "Claude Code compact command argument 'text' must be a string",
        retryable: false,
      },
    };
  }
  if (arguments_ && Object.keys(arguments_).some((key) => key !== "text")) {
    return {
      ok: false,
      error: {
        code: "invalidRequest",
        message: "Claude Code compact command has an unknown argument",
        retryable: false,
      },
    };
  }
  return { ok: true, value: { id: "claude.compact", text: customInstructions } };
}
/**
 * Unix closes converge on signals; Windows `taskkill /T /F` on a loaded machine needs far longer
 * than 7s and still has to fit the Host ExternalThreadIdleRelease 60s budget.
 */
const DEFAULT_CLOSE_TIMEOUT_MS = 7_000;
const DEFAULT_CANCEL_TIMEOUT_MS = 2_000;
const DEFAULT_TOOL_OUTPUT_LIMIT = 64_000;
const CONTEXT_USAGE_RETRY_DELAYS_MS = [0, 1_000, 2_000] as const;
const CONTEXT_USAGE_TTL_MS = 10_000;
const CONTEXT_USAGE_FAILURE_COOLDOWN_MS = 5_000;
const REQUEST_USAGE_RETRY_DELAYS_MS = [0, 100, 250, 500, 1_000] as const;
// Claude opens the continuation Segment within milliseconds of the Segment that
// observed a task notification, and the number of Segments it spends on queued
// notifications is not observable. The user task is therefore idle once the
// native Session stops opening Segments for this long.
const DEFAULT_CONTINUATION_QUIESCENCE_MS = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const SYNTHETIC_AUTONOMOUS_TURN_KEY_PATTERN = /^autonomous-\d+$/u;

function safeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function transcriptRequestUsage(
  messages: readonly unknown[],
  messageId: string,
): ClaudeLastRequestUsage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index];
    if (
      !isRecord(entry) ||
      entry.type !== "assistant" ||
      (entry.parent_tool_use_id !== null && entry.parent_tool_use_id !== undefined) ||
      !isRecord(entry.message) ||
      entry.message.id !== messageId ||
      !isRecord(entry.message.usage)
    ) {
      continue;
    }
    const inputTokens = entry.message.usage.input_tokens;
    const outputTokens = entry.message.usage.output_tokens;
    const cacheCreationInputTokens = entry.message.usage.cache_creation_input_tokens;
    const cacheReadInputTokens = entry.message.usage.cache_read_input_tokens;
    if (
      safeNonNegativeInteger(inputTokens) &&
      safeNonNegativeInteger(outputTokens) &&
      safeNonNegativeInteger(cacheCreationInputTokens) &&
      safeNonNegativeInteger(cacheReadInputTokens)
    ) {
      const promptCacheTtlSeconds = claudePromptCacheTtlSeconds(entry.message.usage);
      return {
        requestId:
          typeof entry.request_id === "string" && entry.request_id.length > 0
            ? entry.request_id
            : messageId,
        ...(typeof entry.message.model === "string" && entry.message.model.length > 0
          ? { model: entry.message.model }
          : {}),
        ...(typeof entry.provider === "string" && entry.provider.length > 0
          ? { provider: entry.provider }
          : typeof entry.message.provider === "string" && entry.message.provider.length > 0
            ? { provider: entry.message.provider }
            : {}),
        inputTokens,
        outputTokens,
        cacheCreationInputTokens,
        cacheReadInputTokens,
        ...(promptCacheTtlSeconds !== undefined ? { promptCacheTtlSeconds } : {}),
      };
    }
  }
  return undefined;
}

function invalidState(message: string): HarnessError {
  return { code: "invalidState", message, retryable: false };
}

function transportFailure(kind: ClaudeTransportFailureKind, resetsAtUnix?: number): HarnessError {
  if (kind === "authentication") {
    return {
      code: "authenticationRequired",
      message: "Claude Code authentication is required",
      retryable: true,
    };
  }
  if (kind === "protocol") {
    return {
      code: "protocolError",
      message: "Claude Code returned an invalid Tool lifecycle",
      retryable: false,
    };
  }
  const resetsAt =
    resetsAtUnix !== undefined &&
    Number.isSafeInteger(resetsAtUnix) &&
    resetsAtUnix > 0 &&
    resetsAtUnix <= 8_640_000_000_000
      ? isoFromUnix(resetsAtUnix)
      : undefined;
  if (kind === "rateLimited") {
    return {
      code: "rateLimited",
      message: resetsAt
        ? `Claude Code rate limit reached (resets at ${resetsAt})`
        : "Claude Code rate limit reached",
      retryable: true,
      ...(resetsAt ? { resetsAt } : {}),
    };
  }
  if (kind === "quotaExhausted") {
    return {
      code: "quotaExhausted",
      message: resetsAt
        ? `Claude Code usage limit reached (resets at ${resetsAt})`
        : "Claude Code usage limit reached",
      retryable: true,
      ...(resetsAt ? { resetsAt } : {}),
    };
  }
  if (kind === "billing") {
    return {
      code: "quotaExhausted",
      message: "Claude Code billing or credit limit reached",
      retryable: false,
    };
  }
  return {
    code: "nativeFailure",
    message:
      kind === "textConflict"
        ? "Claude Code returned inconsistent streamed text"
        : kind === "cancellationUnproven"
          ? "Claude Code cancellation could not be proven"
          : "Claude Code Turn failed",
    retryable: kind !== "textConflict",
  };
}

function startupFailure(error: unknown): HarnessError {
  if (error instanceof ClaudeCodeExecutableError) {
    return { code: "notInstalled", message: error.message, retryable: false };
  }
  if (error instanceof ClaudeUltracodeUnavailableError) return claudeUltracodeFailure(error);
  const text = error instanceof Error ? error.message.toLowerCase() : "";
  if (
    text.includes("not logged in") ||
    text.includes("authentication") ||
    text.includes("api key")
  ) {
    return {
      code: "authenticationRequired",
      message: "Claude Code authentication is required",
      retryable: true,
    };
  }
  return {
    code: "unavailable",
    message: "Claude Code could not start",
    retryable: true,
  };
}

function faultError(): HarnessError {
  return {
    code: "processExited",
    message: "Claude Code Session became unavailable",
    retryable: true,
  };
}

/** Keeps actionable native rejection reasons instead of one generic Permission Mode failure. */
function claudePermissionModeSelectionFailure(
  permissionMode: ClaudePermissionMode,
  error: unknown,
): HarnessError {
  const nativeMessage = error instanceof Error ? error.message.toLowerCase() : "";
  if (permissionMode === "auto" && nativeMessage.includes("auto mode unavailable")) {
    return {
      code: "nativeFailure",
      message: "Auto mode is unavailable for the current Claude Code Model",
      retryable: true,
    };
  }
  if (permissionMode === "bypassPermissions") {
    if (nativeMessage.includes("not launched with --dangerously-skip-permissions")) {
      return {
        code: "nativeFailure",
        message:
          "Claude Code started this Session without bypass permissions support; when running as root, set IS_SANDBOX=1 for the codexhost Host, restart it, and reopen the Session",
        retryable: false,
      };
    }
    if (nativeMessage.includes("disabled by settings or configuration")) {
      return {
        code: "nativeFailure",
        message:
          "Bypass permissions is disabled by Claude Code settings (permissions.disableBypassPermissionsMode) or organization policy",
        retryable: false,
      };
    }
  }
  const detail = sanitizeDiagnosticTail(error instanceof Error ? error.message : String(error));
  return {
    code: "nativeFailure",
    message: `Claude Code rejected the Permission Mode selection${detail ? `: ${detail}` : ""}`,
    retryable: true,
  };
}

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

/**
 * Cache hit rate for the latest request only, never a Session cumulative value.
 * Every addend must be present; the denominator must be positive.
 */
function claudeCacheHitRatePercent(usage: {
  inputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}): number | undefined {
  const denominator =
    usage.inputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens;
  if (denominator <= 0) return undefined;
  return Math.min(100, Math.max(0, (usage.cacheReadInputTokens / denominator) * 100));
}

/**
 * Projects the Adapter's cached plan-limit observation into the generic
 * `AccountCreditsSnapshot` shape the Renderer's credits pill/popover expect.
 * The 5-hour window leads (it's the more actionable of the two — it resets
 * soonest); the 7-day window, when known, rides along as a secondary entry
 * rather than a fabricated "product". Falls back to the 7-day window alone
 * if a 5-hour observation hasn't arrived yet.
 */
function isoFromUnix(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString();
}

function unixFromIso(iso: string): number | undefined {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  const unix = Math.trunc(ms / 1000);
  return Number.isSafeInteger(unix) ? unix : undefined;
}

function planLimitWindowFromCredits(
  utilizationPercent: number,
  resetsAt: string | undefined,
): ClaudePlanLimitWindow {
  const resetsAtUnix = resetsAt === undefined ? undefined : unixFromIso(resetsAt);
  return {
    utilizationPercent,
    ...(resetsAtUnix !== undefined ? { resetsAtUnix } : {}),
  };
}

/** Inverse of `projectClaudePlanLimitToCredits`, for seeding the cache from an account inspection. */
export function planLimitFromAccountCredits(
  credits: AccountCreditsSnapshot | null | undefined,
): ClaudePlanLimitEvent | null {
  if (!credits || credits.usedPercent === undefined) return null;
  const event: ClaudePlanLimitEvent = {};
  if (credits.periodType === "five_hour") {
    event.fiveHour = planLimitWindowFromCredits(credits.usedPercent, credits.resetsAt);
    const sevenDay = credits.productUsage?.find(
      (product) => product.periodType === "seven_day" && !product.scope,
    );
    if (sevenDay) {
      event.sevenDay = planLimitWindowFromCredits(sevenDay.usagePercent, sevenDay.resetsAt);
    }
  } else if (credits.periodType === "seven_day" && !credits.scope) {
    event.sevenDay = planLimitWindowFromCredits(credits.usedPercent, credits.resetsAt);
  } else {
    return null;
  }
  if (!accountCreditsSnapshotSchema.safeParse(projectClaudePlanLimitToCredits(event)).success) {
    return null;
  }
  return event.fiveHour || event.sevenDay ? event : null;
}

export function projectClaudePlanLimitToCredits(
  planLimit: ClaudePlanLimitEvent | null,
): AccountCreditsSnapshot | null {
  if (!planLimit) return null;
  const { fiveHour, sevenDay } = planLimit;
  if (!fiveHour && !sevenDay) return null;

  const primary = fiveHour ?? sevenDay;
  if (!primary) return null;
  const periodType: AccountCreditsSnapshot["periodType"] = fiveHour ? "five_hour" : "seven_day";
  const other = fiveHour && sevenDay ? sevenDay : undefined;

  return {
    usedPercent: primary.utilizationPercent,
    periodType,
    ...(primary.resetsAtUnix !== undefined ? { resetsAt: isoFromUnix(primary.resetsAtUnix) } : {}),
    ...(other
      ? {
          productUsage: [
            {
              product: "7-day window",
              periodType: "seven_day",
              usagePercent: other.utilizationPercent,
              ...(other.resetsAtUnix !== undefined
                ? { resetsAt: isoFromUnix(other.resetsAtUnix) }
                : {}),
            },
          ],
        }
      : {}),
  };
}

class ClaudeHarnessSession implements HarnessSession {
  readonly harnessId: HarnessId = claudeCodeHarnessId;
  readonly capabilities: HarnessSessionCapabilities = ((session) => ({
    configuration: {
      selectModel: true,
      selectThinkingOption: true,
      selectPermissionMode: true,
      permissionModeScope: "live" as const,
    },
    history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
    subagents: { observe: true, readTranscript: true },
    // Native tasks (TaskCreate/TaskUpdate) persist across Turns of the conversation.
    persistentPlan: true,
    // Read live: native delivery joins this Turn while a root tool call runs, or while a held
    // Turn's continuation waits on background work, on a CLI that confirms steers
    // (`msg_lifecycle_v1`). A Turn whose cancellation is in flight must not take more input;
    // every other case stops and restarts.
    confirmedSteer: "textAndImages" as const,
    get steer(): boolean {
      return (
        session.#transport?.canSteerActiveTurn?.() === true &&
        session.#active?.cancellationRequested !== true
      );
    },
  }))(this);
  readonly commands: HarnessCommandCapability;
  readonly initialState: HarnessSessionState;
  readonly initialUsage: HostUsage | null;
  readonly outputs: AsyncIterable<HarnessOutput>;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly #cancelTimeoutMs: number;
  readonly #closeTimeoutMs: number;
  readonly #closeBudgetMs: number;
  readonly #createTransport: ClaudeAdapterDependencies["createTransport"];
  readonly #bypassPermissionsAvailable: boolean;
  readonly #cwd: string;
  readonly #nativeRef: NativeSessionRef;
  readonly #onClosed: () => void;
  readonly #onPlanLimitObserved: (
    planLimit: ClaudePlanLimitEvent,
  ) => { planLimit: ClaudePlanLimitEvent; replace: boolean } | null;
  #openMode: "create" | "resume";
  readonly #pendingSessions: ClaudePendingSessions;
  #pendingClaimed = false;
  #claimRelease: Promise<void> | null = null;
  #submittedInput = false;
  #startupTask: Promise<ClaudeTurnTransport> | null = null;
  readonly #randomUUID: () => string;
  #requestedModel: HarnessModelRef | undefined;
  #requestedPermissionModeId: HarnessPermissionModeId;
  #requestedThinkingOptionId: HarnessThinkingOptionId;
  /** This Session's folder's inspected catalog, which says what Thinking each Model accepts. */
  readonly #modelCatalog: () => HarnessModelCatalog | undefined;
  readonly #readSessionMessages: ClaudeAdapterDependencies["readSessionMessages"];
  readonly #sessionId: string;
  readonly #toolOutputLimit: number;
  readonly #backgroundCommands: ClaudeBackgroundCommandItems;
  readonly #continuationQuiescenceMs: number;
  readonly #taskTracker = new ClaudeTaskTracker();
  /** MCP server names the latest native Segment reported; they disambiguate MCP Tool names. */
  #mcpServers: readonly string[] = [];
  #acceptingTurn = false;
  #active: ActiveTurn | null = null;
  #closePromise: Promise<void> | null = null;
  #configurationTask: Promise<void> | null = null;
  #phase: SessionPhase = "open";
  #readingHistory = false;
  #state: HarnessSessionState;
  #statePublished = false;
  #unpersistedMessageIds: string[] = [];
  #transport: ClaudeTurnTransport | null = null;
  readonly #transportCloses = new WeakMap<ClaudeTurnTransport, Promise<void>>();
  #hardCancelTask: Promise<void> | null = null;
  #usageGeneration = 0;
  #latestUsage: HostUsage | null = null;
  #latestUsageTurnId: TurnStartCommand["turnId"] | undefined;
  #lastAssistantResponseAtUnix: number | undefined;
  #promptCacheTtlSeconds: ClaudePromptCacheTtlSeconds | undefined;
  #accountCreditsSupported: boolean;
  #minimumContextUsedTokens: number | null = null;
  #calibratedInputTokens = 0;
  #calibratedOutputTokens = 0;
  #calibratedCostUsd = 0;
  #contextRefreshInFlight: Promise<void> | null = null;
  #contextRefreshPending: ContextUsageRefreshRequest | null = null;
  #contextRefreshWake: (() => void) | null = null;
  #contextUsageFreshUntilMs = 0;
  #contextUsageCooldownUntilMs = 0;
  #contextSummaryCooldownUntilMs = 0;
  #resumedSession: boolean;
  #requestUsageBoundary = 0;
  #autonomousOrdinal = 0;
  /** The Host Turn that receives the native Segment Claude started on its own. */
  #autonomousTarget: ActiveTurn | null = null;
  #occupancy = new ClaudeBackgroundOccupancy();
  #cancelEscalation: ReturnType<typeof setTimeout> | null = null;
  #continuationQuiescence: ReturnType<typeof setTimeout> | null = null;

  constructor(
    cwd: string,
    dependencies: ClaudeAdapterDependencies,
    closeTimeoutMs: number,
    onClosed: () => void,
    onPlanLimitObserved: (
      planLimit: ClaudePlanLimitEvent,
    ) => { planLimit: ClaudePlanLimitEvent; replace: boolean } | null,
    options: {
      environment?: NodeJS.ProcessEnv;
      bypassPermissionsAvailable: boolean;
      openMode: "create" | "resume";
      sessionId: string;
      nativeRef?: NativeSessionRef;
      pendingSessions: ClaudePendingSessions;
      knownConfiguration?: boolean;
      requestedModel?: HarnessModelRef;
      requestedPermissionModeId: HarnessPermissionModeId;
      requestedThinkingOptionId: HarnessThinkingOptionId;
      modelCatalog: () => HarnessModelCatalog | undefined;
      toolOutputLimit: number;
      cancelTimeoutMs: number;
      /** Shutdown budget: wider than the wait for transcript writes on Windows. */
      closeBudgetMs: number;
      continuationQuiescenceMs: number;
      /** Native requests already in the transcript, replayed for Host usage metering. */
      usageHistory: {
        requests: HostUsageRequest[];
        complete: boolean;
        lastResponseAtUnix?: number;
        promptCacheTtlSeconds?: ClaudePromptCacheTtlSeconds;
      };
      accountCreditsSupported: boolean;
    },
  ) {
    this.#cwd = cwd;
    this.#lastAssistantResponseAtUnix = options.usageHistory.lastResponseAtUnix;
    this.#promptCacheTtlSeconds = options.usageHistory.promptCacheTtlSeconds;
    this.#accountCreditsSupported = options.accountCreditsSupported;
    const composerIndicators = claudePromptCacheIndicators(
      this.#accountCreditsSupported,
      this.#lastAssistantResponseAtUnix,
      this.#promptCacheTtlSeconds,
    );
    this.initialUsage = composerIndicators.length ? { composerIndicators } : null;
    this.#latestUsage = this.initialUsage;
    this.#pendingSessions = options.pendingSessions;
    const environment = options.environment;
    this.#createTransport = environment
      ? (input) => dependencies.createTransport({ ...input, environment })
      : dependencies.createTransport;
    this.#bypassPermissionsAvailable = options.bypassPermissionsAvailable;
    this.#randomUUID = dependencies.randomUUID;
    this.#readSessionMessages = dependencies.readSessionMessages;
    this.#cancelTimeoutMs = options.cancelTimeoutMs;
    this.#closeTimeoutMs = closeTimeoutMs;
    this.#closeBudgetMs = options.closeBudgetMs;
    this.#onClosed = onClosed;
    this.#onPlanLimitObserved = onPlanLimitObserved;
    this.#openMode = options.openMode;
    this.#resumedSession = options.openMode === "resume";
    this.#requestedModel = options.requestedModel;
    this.#requestedPermissionModeId = options.requestedPermissionModeId;
    this.#modelCatalog = options.modelCatalog;
    this.#requestedThinkingOptionId = fitClaudeThinkingOptionId(
      options.requestedThinkingOptionId,
      this.#supportedThinkingOptionIds(
        options.requestedModel ??
          (this.#openMode === "create" ? CLAUDE_DEFAULT_MODEL_REF : undefined),
      ),
    );
    this.#sessionId = options.sessionId;
    this.#toolOutputLimit = options.toolOutputLimit;
    this.#backgroundCommands = new ClaudeBackgroundCommandItems({
      outputLimit: options.toolOutputLimit,
      emit: (event) => this.#event(event),
    });
    this.#continuationQuiescenceMs = options.continuationQuiescenceMs;
    this.#nativeRef =
      options.nativeRef ??
      nativeSessionRefSchema.parse({
        harnessId: this.harnessId,
        nativeSessionId: this.#sessionId,
        formatVersion: 1,
      });
    this.commands = {
      list: async () => ({ ok: true, value: this.#liveCommandCatalog() }),
      execute: (command) => this.#executeHarnessCommand(command),
    };
    const durable = this.#openMode === "resume" || options.nativeRef !== undefined;
    this.initialState = durable
      ? {
          nativeRef: this.#nativeRef,
          ...(options.knownConfiguration
            ? {
                ...(options.requestedModel ? { effectiveModel: options.requestedModel } : {}),
                effectiveThinkingOptionId: this.#requestedThinkingOptionId,
                effectivePermissionModeId: this.#requestedPermissionModeId,
              }
            : {}),
        }
      : {};
    this.#state = this.initialState;
    this.#statePublished = durable;
    this.outputs = this.#channel.outputs;
    for (const request of options.usageHistory.requests) {
      this.#event({ type: "usage.request", request });
    }
    this.#event({ type: "usage.history", complete: options.usageHistory.complete });
  }

  get nativeWriterRef(): NativeSessionRef {
    return this.#nativeRef;
  }

  #subagentConfiguration(): SubagentConfiguration {
    const state = this.#state;
    const model = state.effectiveModel ? claudeModelValue(state.effectiveModel) : undefined;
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
    if (this.#phase !== "open") {
      return { ok: false, error: invalidState("Claude Code Session is not open") };
    }
    if (this.#active || this.#acceptingTurn || this.#configurationTask || this.#readingHistory) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Claude Code Session cannot read history during another operation",
          retryable: true,
        },
      };
    }
    if (!this.#statePublished) return { ok: true, value: { turns: [], state: this.#state } };

    this.#readingHistory = true;
    try {
      let messages: unknown[];
      // Native result frames can arrive before the transcript batch is written.
      const deadline = Date.now() + this.#closeTimeoutMs;
      for (;;) {
        try {
          messages =
            (await this.#readSessionMessages({
              cwd: this.#cwd,
              sessionId: this.#sessionId,
            })) ?? [];
        } catch {
          return {
            ok: false,
            error: {
              code: "nativeFailure",
              message: "Claude Code history could not be read",
              retryable: true,
            },
          };
        }
        let ids: Set<string>;
        try {
          ids = new Set(
            messages.flatMap((message) => {
              if (!isRecord(message) || typeof message.uuid !== "string") return [];
              const queued = readClaudeQueuedCommand(message, this.#sessionId);
              return queued ? [message.uuid, queued.sourceUuid] : [message.uuid];
            }),
          );
        } catch {
          return {
            ok: false,
            error: {
              code: "protocolError",
              message: "Claude Code history is invalid",
              retryable: false,
            },
          };
        }
        if (this.#unpersistedMessageIds.every((id) => isPersistedClaudeMessageId(id, ids))) {
          this.#unpersistedMessageIds = [];
          break;
        }
        if (Date.now() >= deadline || this.#phase !== "open") {
          return {
            ok: false,
            error: {
              code: "sessionBusy",
              message: "Claude Code history is still being persisted",
              retryable: true,
            },
          };
        }
        await delay(25);
      }
      if (messages.length === 0 && isPendingClaudeSession(this.#nativeRef)) {
        try {
          const pending = await this.#pendingSessions.read(this.#nativeRef, this.#cwd);
          if (!pending.started) return { ok: true, value: { turns: [], state: this.#state } };
        } catch {
          return {
            ok: false,
            error: {
              code: "sessionNotFound",
              message: "Claude Code pending Session is unavailable",
              retryable: false,
            },
          };
        }
      }
      if (messages.length === 0) {
        return {
          ok: false,
          error: {
            code: "sessionNotFound",
            message: "Claude Code Native Session is unavailable",
            retryable: false,
          },
        };
      }
      try {
        const tasks = new ClaudeTaskTracker();
        const snapshot = mapClaudeSnapshot(messages, this.#sessionId, this.#mcpServers, tasks);
        // Native tasks outlive a Turn; later status-only updates apply to the restored list.
        this.#taskTracker.replaceWith(tasks);
        return { ok: true, value: { ...snapshot, state: this.#state } };
      } catch {
        return {
          ok: false,
          error: {
            code: "protocolError",
            message: "Claude Code history is invalid",
            retryable: false,
          },
        };
      }
    } finally {
      this.#readingHistory = false;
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
      return { ok: false, error: invalidState("Claude Code Session is not open") };
    }
    if (command.type === "turn.cancel") return this.#cancel(command);
    if (command.type === "turn.steer") return this.#steer(command);
    if (command.type === "interaction.respond") return this.#respond(command);
    if (command.type === "model.select") return this.#selectModel(command);
    if (command.type === "permissionMode.select") return this.#selectPermissionMode(command);
    if (command.type === "thinking.select") return this.#selectThinking(command);
    if (this.#acceptingTurn || this.#active || this.#configurationTask || this.#readingHistory) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Claude Code Session already has an active Turn",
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
          message: "Claude Code text Turn must not be empty",
          retryable: false,
        },
      };
    }

    this.#acceptingTurn = true;
    const content = await claudeUserContent(text);
    const startingTransport = this.#transport === null;
    let transport: ClaudeTurnTransport;
    try {
      transport = await this.#ensureTransport();
    } catch (error) {
      this.#acceptingTurn = false;
      return { ok: false, error: startupFailure(error) };
    }
    this.#acceptingTurn = false;
    if (this.#phase !== "open") {
      return { ok: false, error: invalidState("Claude Code Session closed during startup") };
    }
    // Native Root output can start an autonomous Turn while transport admission yields.
    if (this.#active) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Claude Code Session already has an active Turn",
          retryable: true,
        },
      };
    }
    if (startingTransport) this.#publishState();
    this.#usageGeneration += 1;
    this.#contextUsageFreshUntilMs = 0;
    this.#contextUsageCooldownUntilMs = 0;
    this.#contextSummaryCooldownUntilMs = 0;
    let resolveCompletion = (): void => undefined;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const nativeTurnKey = this.#randomUUID();
    const item: HostAgentMessageItem = {
      type: "agentMessage",
      itemId: claudeTranscriptItemId(nativeTurnKey, "agentMessage", 1),
      text: "",
    };
    const active: ActiveTurn = {
      command,
      compactionItem: null,
      item,
      agentMessageOrdinal: 1,
      assistantMessageId: null,
      reasoningItems: new Map(),
      reasoningOrdinal: 0,
      pendingSubagentTranscriptCalls: new Set(),
      subagents: new ClaudeSubagentLifecycle({
        newItemId: () => hostItemIdSchema.parse(this.#randomUUID()),
        emit: (event) => this.#event(event),
      }),
      workflows: new ClaudeWorkflowLifecycle({
        newItemId: () => hostItemIdSchema.parse(this.#randomUUID()),
        emit: (event) => this.#event(event),
      }),
      tools: new ClaudeToolLifecycle({
        cwd: this.#cwd,
        outputLimit: this.#toolOutputLimit,
        taskTracker: this.#taskTracker,
        mcpServers: () => this.#mcpServers,
        nativeTurnKey,
        newItemId: () => hostItemIdSchema.parse(this.#randomUUID()),
        emit: (event) => this.#event(event),
        onDetached: (command) => this.#backgroundCommands.follow(command),
      }),
      interactions: new Map(),
      interactionByRequestId: new Map(),
      agentScopedRequestIds: new Set(),
      checkpointId: null,
      userMessageId: null,
      nativeTurnKey,
      nativeTurnRef: null,
      cancellationRequested: false,
      steersAwaitingNative: new Set(),
      usageRequestIds: new Set(),
      promptCacheTtlObserved: false,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      estimatedCostUsd: 0,
      estimatedCostAvailable: false,
      usageTokensCalibrated: false,
      usageCostCalibrated: false,
      held: false,
      cancellation: null,
      rootSegmentActive: true,
      completion,
      resolveCompletion,
    };
    this.#active = active;
    this.#submittedInput = true;
    this.#event({ type: "turn.started", turnId: command.turnId });
    this.#event({ type: "item.started", turnId: command.turnId, item });
    try {
      const nativeTurnRef = nativeTurnRefSchema.parse({
        harnessId: this.harnessId,
        nativeSessionId: this.#sessionId,
        nativeTurnKey,
        formatVersion: 1,
      });
      const running = transport.runTurn(content, nativeTurnRef.nativeTurnKey, (event) => {
        this.#handleTurnEvent(active, event);
      });
      // Claude preserves caller-assigned User Message UUIDs in native history.
      active.userMessageId = nativeTurnRef.nativeTurnKey;
      active.nativeTurnRef = nativeTurnRef;
      void running.then(
        (result) => this.#finishResult(active, result),
        () => this.#handleTurnTransportFailure(active),
      );
    } catch {
      this.#finishFailed(active, faultError());
    }
    return { ok: true, value: { turnId: command.turnId } };
  }

  async #steer(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>> {
    const text = command.input.map((input) => input.text).join("\n");
    if (text.length === 0) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Claude Code steer text must not be empty",
          retryable: false,
        },
      };
    }
    // Attachments are read before the target checks, so the Turn cannot end in between.
    const content = await claudeUserContent(text, { steer: true, imagePaths: command.imagePaths });
    if (
      command.imagePaths?.length &&
      (!Array.isArray(content) || content.length !== command.imagePaths.length + 1)
    ) {
      return {
        ok: false,
        error: invalidState("Claude Code cannot include every image in this steer"),
      };
    }
    const active = this.#active;
    if (!active || active.command.turnId !== command.turnId) {
      return { ok: false, error: invalidState("Claude Code steer target is not the active Turn") };
    }
    if (active.cancellationRequested) {
      // A cancelled Turn must not take more input; its Segments are being interrupted.
      return { ok: false, error: invalidState("Claude Code steer target is being cancelled") };
    }
    const transport = this.#transport;
    if (!transport) {
      return { ok: false, error: invalidState("Claude Code steer missed the active Turn") };
    }
    if (transport.supportsNativeSteer?.() !== true) {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: "This Claude Code version does not confirm native steering",
          retryable: false,
        },
      };
    }
    // The write happens synchronously inside steer(); claim the keep-open before it, so neither
    // the Root result nor continuation quiescence finishes the Turn before Claude drains the steer.
    const messageId = this.#randomUUID();
    active.steersAwaitingNative.add(messageId);
    try {
      await transport.steer(content, messageId, (started) =>
        this.#takeOverSteer(active, messageId, started),
      );
    } catch (error) {
      if (error instanceof ClaudeSteerMissedTurnError) {
        // Nothing was written, or the Session died after writing and the Turn ends anyway.
        this.#takeOverSteer(active, messageId, false);
        return { ok: false, error: invalidState("Claude Code steer missed the active Turn") };
      }
      throw error;
    }
    return { ok: true, value: { accepted: true } };
  }

  /** Built-ins plus the live commands and skills of the started native Session. */
  #liveCommandCatalog(): HarnessCommandCatalog {
    return claudeLiveCommandCatalog(
      claudeCommandCatalog,
      this.#transport?.slashCommands?.() ?? null,
    );
  }

  async #executeHarnessCommand(
    command: HarnessCommandInvocation,
  ): Promise<HarnessResult<HarnessCommandAccepted>> {
    if (this.#phase !== "open") {
      return { ok: false, error: invalidState("Claude Code Session is not open") };
    }
    const argumentText = command.arguments?.text;
    const dynamicPrompt = claudeDynamicCommandPrompt(
      this.#liveCommandCatalog(),
      command.commandId,
      typeof argumentText === "string" ? argumentText : undefined,
    );
    const parsed: HarnessResult<ClaudeHarnessCommand> =
      dynamicPrompt === null
        ? parseClaudeHarnessCommand(command)
        : { ok: true, value: { id: "slash", text: dynamicPrompt } };
    if (!parsed.ok) return parsed;
    if (this.#acceptingTurn || this.#active || this.#configurationTask || this.#readingHistory) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Claude Code Session already has an active operation",
          retryable: true,
        },
      };
    }

    this.#acceptingTurn = true;
    const startingTransport = this.#transport === null;
    let transport: ClaudeTurnTransport;
    try {
      transport = await this.#ensureTransport();
    } catch (error) {
      this.#acceptingTurn = false;
      return { ok: false, error: startupFailure(error) };
    }
    this.#acceptingTurn = false;
    if (this.#phase !== "open") {
      return { ok: false, error: invalidState("Claude Code Session closed during startup") };
    }
    // Commands must not replace a continuation that began during transport admission.
    if (this.#active) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Claude Code Session already has an active operation",
          retryable: true,
        },
      };
    }
    if (startingTransport) this.#publishState();
    this.#usageGeneration += 1;
    this.#contextUsageFreshUntilMs = 0;
    this.#contextUsageCooldownUntilMs = 0;
    this.#contextSummaryCooldownUntilMs = 0;
    let resolveCompletion = (): void => undefined;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const nativeTurnKey = this.#randomUUID();
    const startAgentItem = parsed.value.id !== "claude.compact";
    const item: HostAgentMessageItem | null = startAgentItem
      ? {
          type: "agentMessage",
          itemId: claudeTranscriptItemId(nativeTurnKey, "agentMessage", 1),
          text: "",
        }
      : null;
    const active: ActiveTurn = {
      command: { type: "turn.start", turnId: command.turnId, input: [] },
      compactionItem: null,
      item,
      agentMessageOrdinal: startAgentItem ? 1 : 0,
      assistantMessageId: null,
      reasoningItems: new Map(),
      reasoningOrdinal: 0,
      pendingSubagentTranscriptCalls: new Set(),
      subagents: new ClaudeSubagentLifecycle({
        newItemId: () => hostItemIdSchema.parse(this.#randomUUID()),
        emit: (event) => this.#event(event),
      }),
      workflows: new ClaudeWorkflowLifecycle({
        newItemId: () => hostItemIdSchema.parse(this.#randomUUID()),
        emit: (event) => this.#event(event),
      }),
      tools: new ClaudeToolLifecycle({
        cwd: this.#cwd,
        outputLimit: this.#toolOutputLimit,
        taskTracker: this.#taskTracker,
        mcpServers: () => this.#mcpServers,
        nativeTurnKey,
        newItemId: () => hostItemIdSchema.parse(this.#randomUUID()),
        emit: (event) => this.#event(event),
        onDetached: (command) => this.#backgroundCommands.follow(command),
      }),
      interactions: new Map(),
      interactionByRequestId: new Map(),
      agentScopedRequestIds: new Set(),
      checkpointId: null,
      userMessageId: null,
      nativeTurnKey,
      nativeTurnRef: null,
      cancellationRequested: false,
      steersAwaitingNative: new Set(),
      usageRequestIds: new Set(),
      promptCacheTtlObserved: false,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      estimatedCostUsd: 0,
      estimatedCostAvailable: false,
      usageTokensCalibrated: false,
      usageCostCalibrated: false,
      held: false,
      cancellation: null,
      rootSegmentActive: true,
      completion,
      resolveCompletion,
    };
    this.#active = active;
    this.#submittedInput = true;
    this.#event({ type: "turn.started", turnId: command.turnId });
    if (item) this.#event({ type: "item.started", turnId: command.turnId, item });
    const running =
      parsed.value.id === "claude.compact"
        ? transport.compact(nativeTurnKey, parsed.value.text, (event) =>
            this.#handleTurnEvent(active, event),
          )
        : parsed.value.id === "claude.init"
          ? transport.init(nativeTurnKey, (event) => this.#handleTurnEvent(active, event))
          : parsed.value.id === "slash"
            ? transport.runTurn(parsed.value.text, nativeTurnKey, (event) =>
                this.#handleTurnEvent(active, event),
              )
            : transport.recap(nativeTurnKey, (event) => this.#handleTurnEvent(active, event));
    try {
      void running.then(
        (result) => this.#finishResult(active, result),
        () => this.#handleTurnTransportFailure(active),
      );
    } catch {
      this.#finishFailed(active, faultError());
    }
    return { ok: true, value: { turnId: command.turnId } };
  }

  /** Closing the native process stops its background tasks, so they keep the Session. */
  hasBackgroundWork(): boolean {
    return this.#transport?.hasBackgroundTasks() ?? false;
  }

  async stopBackgroundWork(): Promise<HarnessResult<void>> {
    const transport = this.#transport;
    if (!transport) return { ok: true, value: undefined };
    try {
      await Promise.all(
        this.#backgroundCommands.taskIds().map((taskId) => transport.stopBackgroundTask(taskId)),
      );
      return { ok: true, value: undefined };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: "nativeFailure",
          message: error instanceof Error ? error.message : String(error),
          retryable: true,
        },
      };
    }
  }

  async refreshUsage(): Promise<void> {
    // A passive summary must not suppress an explicit full count.
    await this.#contextRefreshInFlight;
    if (this.#phase !== "open" || !this.#transport) return;
    const now = Date.now();
    if (now < this.#contextUsageFreshUntilMs || now < this.#contextUsageCooldownUntilMs) {
      return;
    }
    this.#requestContextUsage(
      this.#transport,
      this.#active?.command.turnId,
      CONTEXT_USAGE_RETRY_DELAYS_MS,
    );
    await this.#contextRefreshInFlight;
  }

  blocksRollback(sessionId: string): boolean {
    return (
      this.#sessionId === sessionId &&
      (this.#phase !== "open" ||
        this.#active !== null ||
        this.#acceptingTurn ||
        this.#configurationTask !== null ||
        this.#readingHistory)
    );
  }

  async prepareRollback(sessionId: string): Promise<HarnessResult<unknown>> {
    return this.#sessionId === sessionId ? this.readSnapshot() : { ok: true, value: null };
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    const first = this.#phase !== "closing";
    this.#phase = "closing";
    const attempt = Promise.resolve().then(() => this.#close(first));
    this.#closePromise = attempt;
    void attempt.catch(() => {
      if (this.#closePromise === attempt) this.#closePromise = null;
    });
    return attempt;
  }

  async #selectModel(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>> {
    if (this.#acceptingTurn || this.#configurationTask || this.#readingHistory) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Claude Code Session cannot select a Model during another operation",
          retryable: true,
        },
      };
    }
    let model: string | undefined;
    try {
      model = claudeModelValue(command.model);
    } catch {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Claude Code Model Ref is invalid",
          retryable: false,
        },
      };
    }
    this.#usageGeneration += 1;
    this.#contextUsageFreshUntilMs = 0;
    this.#contextUsageCooldownUntilMs = 0;
    this.#contextSummaryCooldownUntilMs = 0;
    let resolveConfiguration = (): void => undefined;
    this.#configurationTask = new Promise<void>((resolve) => {
      resolveConfiguration = resolve;
    });
    try {
      const thinkingOptionId = fitClaudeThinkingOptionId(
        this.#requestedThinkingOptionId,
        this.#supportedThinkingOptionIds(command.model),
      );
      const transport = this.#transport;
      if (transport) {
        try {
          await transport.setModel(model, thinkingOptionId);
        } catch (error) {
          return {
            ok: false,
            error:
              error instanceof ClaudeUltracodeUnavailableError
                ? claudeUltracodeFailure(error)
                : {
                    code: "nativeFailure",
                    message: "Claude Code rejected the Model selection",
                    retryable: true,
                  },
          };
        }
      }
      this.#requestedModel = command.model;
      this.#requestedThinkingOptionId = thinkingOptionId;
      const persistenceError = await this.#savePendingConfiguration();
      if (persistenceError) return { ok: false, error: persistenceError };
      this.#publishState(this.#configuredState());
      return { ok: true, value: { completed: true } };
    } finally {
      resolveConfiguration();
      this.#configurationTask = null;
    }
  }

  async #selectThinking(
    command: ThinkingSelectCommand,
  ): Promise<HarnessResult<ThinkingSelectCompleted>> {
    if (this.#acceptingTurn || this.#configurationTask || this.#readingHistory) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Claude Code Session cannot select Thinking during another operation",
          retryable: true,
        },
      };
    }
    let thinkingOptionId: HarnessThinkingOptionId;
    try {
      thinkingOptionId = parseClaudeThinkingOptionId(command.thinkingOptionId);
    } catch {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Claude Code Thinking option is invalid",
          retryable: false,
        },
      };
    }
    const supported = this.#supportedThinkingOptionIds(this.#effectiveModelRef());
    if (supported && !supported.includes(thinkingOptionId)) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Claude Code Thinking option is unavailable for the selected Model",
          retryable: false,
        },
      };
    }
    this.#usageGeneration += 1;
    this.#contextUsageFreshUntilMs = 0;
    this.#contextUsageCooldownUntilMs = 0;
    this.#contextSummaryCooldownUntilMs = 0;
    let resolveConfiguration = (): void => undefined;
    this.#configurationTask = new Promise<void>((resolve) => {
      resolveConfiguration = resolve;
    });
    try {
      const transport = this.#transport;
      if (transport) {
        try {
          await transport.setThinkingOption(thinkingOptionId);
        } catch (error) {
          return {
            ok: false,
            error:
              error instanceof ClaudeUltracodeUnavailableError
                ? claudeUltracodeFailure(error)
                : {
                    code: "nativeFailure",
                    message: "Claude Code rejected the Thinking selection",
                    retryable: true,
                  },
          };
        }
      }
      this.#requestedThinkingOptionId = thinkingOptionId;
      const persistenceError = await this.#savePendingConfiguration();
      if (persistenceError) return { ok: false, error: persistenceError };
      this.#publishState(this.#configuredState());
      return { ok: true, value: { completed: true } };
    } finally {
      resolveConfiguration();
      this.#configurationTask = null;
    }
  }

  async #selectPermissionMode(
    command: PermissionModeSelectCommand,
  ): Promise<HarnessResult<PermissionModeSelectCompleted>> {
    if (this.#configurationTask) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Claude Code Session is already selecting Permission Mode",
          retryable: true,
        },
      };
    }
    let permissionMode: ClaudePermissionMode;
    try {
      permissionMode = decodeClaudePermissionModeId(command.permissionModeId);
    } catch {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Claude Code Permission Mode is invalid",
          retryable: false,
        },
      };
    }
    let permissionModeId = command.permissionModeId;
    if (permissionMode === "bypassPermissions" && !this.#bypassPermissionsAvailable) {
      if (this.#transport || this.#startupTask) {
        return {
          ok: false,
          error: {
            code: "unsupported",
            message: CLAUDE_BYPASS_PERMISSIONS_UNAVAILABLE_MESSAGE,
            retryable: false,
          },
        };
      }
      // Before Claude Code starts, this only restores a saved mode (the catalog never offers it).
      // Starting in bypass would make Claude Code exit, so keep the Thread usable in the default.
      permissionMode = "default";
      permissionModeId = CLAUDE_DEFAULT_PERMISSION_MODE_ID;
    }
    this.#usageGeneration += 1;
    this.#contextUsageFreshUntilMs = 0;
    this.#contextUsageCooldownUntilMs = 0;
    this.#contextSummaryCooldownUntilMs = 0;
    let resolveConfiguration = (): void => undefined;
    this.#configurationTask = new Promise<void>((resolve) => {
      resolveConfiguration = resolve;
    });
    try {
      const transport = this.#transport;
      if (transport) {
        try {
          await transport.setPermissionMode(permissionMode);
        } catch (error) {
          return {
            ok: false,
            error: claudePermissionModeSelectionFailure(permissionMode, error),
          };
        }
      }
      this.#requestedPermissionModeId = transport
        ? encodeClaudePermissionModeId(transport.getPermissionMode())
        : permissionModeId;
      const persistenceError = await this.#savePendingConfiguration();
      if (persistenceError) return { ok: false, error: persistenceError };
      this.#publishState(this.#configuredState());
      return { ok: true, value: { completed: true } };
    } finally {
      resolveConfiguration();
      this.#configurationTask = null;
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
        error: invalidState(
          "Claude Code Interaction Response must reference a pending Interaction",
        ),
      };
    }
    const transport = this.#transport;
    if (!transport) {
      return { ok: false, error: invalidState("Claude Code transport is unavailable") };
    }

    let response: ClaudeInteractionResponse;
    if (pending.type === "approval") {
      if (command.response.type !== "approval") {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Claude Code Approval requires an Approval Response",
            retryable: false,
          },
        };
      }
      const validationError = validateHostApprovalResponse(pending.interaction, command.response);
      if (validationError) return { ok: false, error: validationError };
      const actionId = command.response.actionId;
      const action = pending.interaction.actions.find(({ id }) => id === actionId);
      if (!action) {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Claude Code Approval action is unavailable",
            retryable: false,
          },
        };
      }
      response = {
        type: "approval",
        requestId: pending.request.requestId,
        decision: action.effect,
      };
    } else {
      if (command.response.type !== "question") {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Claude Code Question requires a Question Response",
            retryable: false,
          },
        };
      }
      const validationError = validateHostQuestionResponse(pending.interaction, command.response);
      if (validationError) return { ok: false, error: validationError };
      if (pending.type === "planApproval") {
        response = claudePlanReviewResponse(pending.request, command.response);
      } else if (command.response.cancelled) {
        response = {
          type: "question",
          requestId: pending.request.requestId,
          cancelled: true,
        };
      } else {
        const answers: Record<string, string> = {};
        for (const [index, question] of pending.request.questions.entries()) {
          answers[question.question] =
            command.response.answers[`question-${index + 1}`]?.join(", ") ?? "";
        }
        response = {
          type: "question",
          requestId: pending.request.requestId,
          answers,
        };
      }
    }
    try {
      await transport.respondToInteraction(response);
      return { ok: true, value: { accepted: true } };
    } catch {
      return {
        ok: false,
        error: {
          code: "nativeFailure",
          message: "Claude Code Interaction response failed",
          retryable: false,
        },
      };
    }
  }

  async #cancel(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>> {
    const active = this.#active;
    if (!active || active.command.turnId !== command.turnId) {
      return {
        ok: false,
        error: invalidState("Claude Code Turn Cancel must reference the active Turn"),
      };
    }
    if (active.cancellationRequested) {
      return { ok: true, value: { cancellationRequested: true } };
    }
    active.cancellationRequested = true;
    const transport = this.#transport;
    const taskIds = this.#backgroundTaskIds(active);
    if (
      transport &&
      (taskIds.length > 0 ||
        // A written steer survives the interrupt and runs as Claude's next native turn, so the
        // Turn stays open to interrupt that turn too instead of leaking it into the next one.
        active.steersAwaitingNative.size > 0 ||
        (active.held && (active.rootSegmentActive || this.#occupancy.awaitingContinuation)))
    ) {
      await this.#cancelBackgroundWork(active, transport, taskIds);
      return { ok: true, value: { cancellationRequested: true } };
    }
    if (active.held) {
      this.#finish(active, { status: "cancelled", reason: "Cancelled by user" });
      return { ok: true, value: { cancellationRequested: true } };
    }
    const timeout = rejectAfter(this.#cancelTimeoutMs, "Claude Code interrupt timed out");
    try {
      await Promise.race([this.#transport?.abort() ?? Promise.resolve(), timeout.promise]);
    } catch {
      this.#hardCancel(active);
      return { ok: true, value: { cancellationRequested: true } };
    } finally {
      timeout.cancel();
    }
    if (this.#active === active) this.#armCancelEscalation(active);
    return { ok: true, value: { cancellationRequested: true } };
  }

  /** Background Subagents and Workflow runs of this Turn that Claude Code still runs. */
  #backgroundTaskIds(active: ActiveTurn): string[] {
    return [...new Set([...active.workflows.taskIds(), ...this.#occupancy.runningTaskIds()])];
  }

  /**
   * Stops the Turn's background tasks and interrupts its Root Segment, if one runs. The Turn
   * ends once Claude Code confirms the stops and stays quiet; a stop or interrupt it does not
   * confirm closes the native process, which ends every task it runs.
   */
  async #cancelBackgroundWork(
    active: ActiveTurn,
    transport: ClaudeTurnTransport,
    taskIds: readonly string[],
  ): Promise<void> {
    const cancellation: TurnCancellation = {
      stopping: taskIds.length > 0,
      interrupting: false,
      quiet: null,
      failure: null,
    };
    active.cancellation = cancellation;
    this.#clearContinuationQuiescence();
    const timeout = rejectAfter(this.#cancelTimeoutMs, "Claude Code cancellation timed out");
    try {
      await Promise.race([
        Promise.all([
          taskIds.length > 0 ? transport.stopTasks(taskIds) : undefined,
          active.rootSegmentActive ? this.#interruptCancelledSegment(active) : undefined,
        ]),
        timeout.promise,
      ]);
    } catch {
      this.#hardCancel(active);
      return;
    } finally {
      timeout.cancel();
    }
    cancellation.stopping = false;
    this.#settleCancellation(active);
  }

  /** Claude answers stopped work on its own; a cancelled Turn interrupts that answer too. */
  async #interruptCancelledSegment(active: ActiveTurn): Promise<void> {
    const cancellation = active.cancellation;
    const transport = this.#transport;
    if (!cancellation || cancellation.interrupting || !transport) return;
    cancellation.interrupting = true;
    this.#clearCancellationQuiet(cancellation);
    await transport.abortContinuation();
    // The interrupted Segment still owes its native terminal.
    if (this.#active === active && cancellation.interrupting) this.#armCancelEscalation(active);
  }

  #settleCancellation(active: ActiveTurn): void {
    const cancellation = active.cancellation;
    if (this.#active !== active || !cancellation || this.#hardCancelTask) return;
    if (cancellation.stopping || cancellation.interrupting || active.rootSegmentActive) return;
    if (active.steersAwaitingNative.size > 0) {
      this.#armCancelEscalation(active);
      return;
    }
    this.#clearCancelEscalation();
    this.#clearCancellationQuiet(cancellation);
    const quiet = setTimeout(() => {
      cancellation.quiet = null;
      if (
        this.#active !== active ||
        active.cancellation !== cancellation ||
        cancellation.interrupting ||
        active.rootSegmentActive
      ) {
        return;
      }
      if (cancellation.failure) this.#finishFailed(active, cancellation.failure);
      else this.#finish(active, { status: "cancelled", reason: "Cancelled by user" });
    }, this.#continuationQuiescenceMs);
    quiet.unref();
    cancellation.quiet = quiet;
  }

  #clearCancellationQuiet(cancellation: TurnCancellation): void {
    if (!cancellation.quiet) return;
    clearTimeout(cancellation.quiet);
    cancellation.quiet = null;
  }

  #closeTransport(transport: ClaudeTurnTransport | null): Promise<void> | undefined {
    if (!transport) return undefined;
    const pending = this.#transportCloses.get(transport);
    if (pending) return pending;
    // A Session timeout does not cancel native cleanup. Only a rejection permits another attempt.
    const attempt = Promise.resolve().then(() => transport.close());
    this.#transportCloses.set(transport, attempt);
    void attempt.catch(() => {
      if (this.#transportCloses.get(transport) === attempt) this.#transportCloses.delete(transport);
    });
    return attempt;
  }

  async #close(first: boolean): Promise<void> {
    if (first) {
      this.#usageGeneration += 1;
      this.#contextUsageFreshUntilMs = 0;
      this.#contextUsageCooldownUntilMs = 0;
      this.#contextSummaryCooldownUntilMs = 0;
      this.#contextRefreshPending = null;
      this.#requestUsageBoundary += 1;
      this.#contextRefreshWake?.();
      this.#contextRefreshWake = null;
      this.#clearCancelEscalation();
      this.#clearContinuationQuiescence();
    }
    const failures: unknown[] = [];
    // Windows closes are one bounded budget with a little headroom over the Transport's own, so the
    // Transport's specific failure surfaces instead of a generic timeout here. Per-stage guards
    // would multiply 45s past the Host ExternalThreadIdleRelease 60s budget; Unix keeps its backstop.
    // Proportional headroom: a fixed 2s would swamp an explicit short timeout while still giving the
    // default Windows budget room for the Transport's own failure to surface instead of a generic one.
    const settleDeadline =
      process.platform === "win32"
        ? Date.now() + this.#closeBudgetMs + Math.min(2_000, this.#closeBudgetMs)
        : null;
    const settle = async (task: Promise<unknown> | undefined): Promise<void> => {
      if (!task) return;
      const timeout = rejectAfter(
        settleDeadline === null
          ? this.#closeBudgetMs * 4
          : Math.max(1, settleDeadline - Date.now()),
        "Claude Code Session close timed out",
      );
      try {
        await Promise.race([task, timeout.promise]);
      } catch (error) {
        failures.push(error);
      } finally {
        timeout.cancel();
      }
    };
    // Closing the transport also releases in-flight configuration/initialization RPCs.
    const closingTransport = this.#transport;
    await settle(this.#closeTransport(closingTransport));
    await settle(this.#configurationTask ?? undefined);
    await settle(
      this.#startupTask?.then(
        () => undefined,
        () => undefined,
      ),
    );
    if (this.#transport !== closingTransport) await settle(this.#closeTransport(this.#transport));
    if (failures.length === 0) await settle(this.#releaseUnusedClaim());
    if (first) {
      const active = this.#active;
      if (active)
        this.#finishFailed(active, invalidState("Claude Code Session closed during active Turn"));
      this.#backgroundCommands.abandonAll("Claude Code Session closed");
      this.#channel.end();
    }
    if (failures.length > 0)
      throw new AggregateError(
        failures,
        // The summary stays first for Host diagnostics and existing callers; the concrete reason
        // follows it so a blocked Thread reports why shutdown could not be confirmed.
        withCloseFailureDetail("Claude Code Session could not stop safely", failures),
      );
    this.#phase = "closed";
    this.#onClosed();
  }

  #ensureTransport(): Promise<ClaudeTurnTransport> {
    if (this.#startupTask) return this.#startupTask;
    if (this.#transport) return Promise.resolve(this.#transport);
    const task = this.#startTransport();
    this.#startupTask = task;
    void task
      .finally(() => {
        if (this.#startupTask === task) this.#startupTask = null;
      })
      .catch(() => undefined);
    return task;
  }

  async #startTransport(): Promise<ClaudeTurnTransport> {
    if (this.#openMode === "create" && isPendingClaudeSession(this.#nativeRef)) {
      await this.#pendingSessions.claim(this.#nativeRef, this.#cwd);
      this.#pendingClaimed = true;
      this.#claimRelease = null;
    }
    if (this.#phase !== "open") {
      await this.#releaseUnusedClaim();
      throw new Error("Claude Code Session closed during startup");
    }
    const selectedModel =
      this.#requestedModel ?? (this.#openMode === "create" ? CLAUDE_DEFAULT_MODEL_REF : undefined);
    const model = selectedModel ? claudeModelValue(selectedModel) : undefined;
    const permissionMode = decodeClaudePermissionModeId(this.#requestedPermissionModeId);
    let transport: ClaudeTurnTransport;
    try {
      transport = this.#createTransport({
        cwd: this.#cwd,
        sessionId: this.#sessionId,
        openMode: this.#openMode,
        ...(model ? { model } : {}),
        thinkingOptionId: this.#requestedThinkingOptionId,
        permissionMode,
        allowDangerouslySkipPermissions: this.#bypassPermissionsAvailable,
        onPermissionModeChanged: (mode) => this.#handlePermissionModeChanged(mode),
        onFault: () => this.#fault(faultError()),
        onPlanLimit: (planLimit) => this.#handlePlanLimit(planLimit),
      });
      this.#transport = transport;
      transport.setAutonomousTurnHandler({
        start: (nativeTurnKey, userMessageId) => {
          this.#autonomousTarget = this.#startAutonomousTurn(nativeTurnKey, userMessageId);
        },
        onEvent: (event) => this.#deliverLiveEvent(this.#autonomousTarget, event),
        onTerminal: (result) => {
          const target = this.#autonomousTarget;
          this.#autonomousTarget = null;
          if (target) this.#finishResult(target, result);
        },
      });
      transport.setThreadEventHandler((event) => {
        // Thread-level events (e.g. a background Subagent settling) are not
        // Turn-scoped and must not be gated on an active Turn.
        if (event.type === "subagent.settled") this.#settleNativeTask(event);
      });
      transport.setIdleTurnHandler({
        onEvent: (event) => this.#deliverLiveEvent(this.#active, event),
        onTerminal: (result) => {
          const active = this.#active;
          if (active) this.#finishResult(active, result);
        },
      });
      await transport.start();
      this.#state = {
        ...this.#configuredState(true),
        effectivePermissionModeId: encodeClaudePermissionModeId(transport.getPermissionMode()),
      };
    } catch (error) {
      if (this.#phase !== "open") throw error;
      try {
        await this.#closeTransport(this.#transport);
      } catch (closeError) {
        this.#fault(faultError(), false);
        throw closeError;
      }
      this.#transport = null;
      await this.#releaseUnusedClaim();
      throw error;
    }
    this.#openMode = "resume";
    this.#transport = transport;
    return transport;
  }

  async #releaseUnusedClaim(): Promise<void> {
    if (!this.#pendingClaimed || this.#submittedInput) return;
    // Unlink may already have succeeded even if the durability step failed. Never unlink
    // again for the same claim: another owner could have acquired it in the meantime.
    await (this.#claimRelease ??= this.#pendingSessions.release(this.#nativeRef, this.#cwd));
    this.#pendingClaimed = false;
    this.#openMode = "create";
  }

  async #savePendingConfiguration(): Promise<HarnessError | null> {
    if (!isPendingClaudeSession(this.#nativeRef)) return null;
    const configuration = { ...this.#configuredState() };
    delete configuration.nativeRef;
    try {
      await this.#pendingSessions.saveConfiguration(this.#nativeRef, this.#cwd, configuration);
      return null;
    } catch {
      const error: HarnessError = {
        code: "nativeFailure",
        message: "Claude Code pending configuration could not be persisted",
        retryable: false,
      };
      this.#fault(error);
      return error;
    }
  }

  #configuredState(nativeReady = this.#state.nativeRef !== undefined): HarnessSessionState {
    const effectiveModel = this.#effectiveModelRef();
    const supported = this.#supportedThinkingOptionIds(effectiveModel);
    return {
      ...(nativeReady ? { nativeRef: this.#nativeRef } : {}),
      ...(effectiveModel ? { effectiveModel } : {}),
      effectiveThinkingOptionId: this.#requestedThinkingOptionId,
      // A live Claude Code keeps running a choice made before the catalog arrived; it stays
      // listed until the next Model switch fits it.
      availableThinkingOptions: CLAUDE_THINKING_OPTIONS.filter(
        ({ id }) => !supported || supported.includes(id) || id === this.#requestedThinkingOptionId,
      ),
      effectivePermissionModeId: this.#requestedPermissionModeId,
    };
  }

  #effectiveModelRef(): HarnessModelRef | undefined {
    return (
      this.#requestedModel ??
      (this.#openMode === "create" ? CLAUDE_DEFAULT_MODEL_REF : this.#state.effectiveModel)
    );
  }

  #supportedThinkingOptionIds(
    model: HarnessModelRef | undefined,
  ): readonly HarnessThinkingOptionId[] | undefined {
    return catalogModelForRef(this.#modelCatalog(), model)?.supportedThinkingOptionIds;
  }

  /**
   * Fits the requested Thinking to a catalog inspected after this Session opened, so the choice
   * Claude Code starts with is the one shown. A live Claude Code already runs the earlier choice.
   */
  refitThinking(cwd: string): void {
    if (this.#phase !== "open" || cwd !== this.#cwd || this.#transport) return;
    this.#requestedThinkingOptionId = fitClaudeThinkingOptionId(
      this.#requestedThinkingOptionId,
      this.#supportedThinkingOptionIds(this.#effectiveModelRef()),
    );
    if (this.#state.effectiveThinkingOptionId === undefined) return;
    const state = this.#configuredState();
    if (
      state.effectiveThinkingOptionId !== this.#state.effectiveThinkingOptionId ||
      !isDeepStrictEqual(state.availableThinkingOptions, this.#state.availableThinkingOptions)
    ) {
      this.#publishState(state);
    }
  }

  #publishState(state: HarnessSessionState = this.#state): void {
    this.#state = state;
    this.#statePublished = true;
    this.#event({ type: "session.state.changed", state });
  }

  #handlePermissionModeChanged(permissionMode: ClaudePermissionMode): void {
    if (this.#phase !== "open") return;
    const effectivePermissionModeId = encodeClaudePermissionModeId(permissionMode);
    if (this.#state.effectivePermissionModeId === effectivePermissionModeId) return;
    this.#requestedPermissionModeId = effectivePermissionModeId;
    this.#publishState({ ...this.#state, effectivePermissionModeId });
  }

  #handleTurnEvent(active: ActiveTurn, event: ClaudeTurnEvent): void {
    // Usage belongs to the Session, so a request settling after its Turn ended still counts.
    if (event.type === "usage.request") {
      if (this.#phase !== "closed" && this.#phase !== "faulted") {
        this.#meterUsage(event.record);
        if (event.promptCacheTtlSeconds !== undefined) {
          active.promptCacheTtlObserved = true;
          this.#observePromptCacheTtl(event.promptCacheTtlSeconds);
        }
      }
      return;
    }
    if (this.#active !== active || this.#phase === "closed" || this.#phase === "faulted") return;
    switch (event.type) {
      case "segment.started":
        if (event.mcpServers) this.#mcpServers = event.mcpServers;
        this.#observeRootOutput(active);
        if (active.cancellation && !active.cancellation.interrupting) {
          this.#interruptCancelledSegment(active).catch(() => this.#hardCancel(active));
        }
        return;
      case "subagents.live":
        this.#occupancy.observeLive(event.nativeSubagentIds);
        this.#armContinuationQuiescence(active);
        return;
      case "compaction.started":
        this.#observeRootOutput(active);
        this.#startCompaction(active);
        return;
      case "compaction.completed":
        this.#completeCompaction(active, event.outcome);
        return;
      case "text.delta":
        if (event.delta.length > 0) this.#observeRootOutput(active);
        this.#appendText(active, event.messageId, event.delta);
        return;
      case "narration.completed":
        this.#observeRootOutput(active);
        if (event.completeOnly) active.reasoningOrdinal += 1;
        this.#appendText(active, event.messageId, event.text, "commentary");
        this.#completeAgentItem(active, { status: "succeeded" }, false);
        return;
      case "reasoning.delta":
        if (event.delta.length > 0) this.#observeRootOutput(active);
        this.#activateAssistantMessage(active, event.messageId);
        this.#appendReasoning(active, event.messageId, event.delta);
        return;
      case "reasoning.completed":
        this.#completeReasoning(active, event.messageId, { status: "succeeded" });
        return;
      case "message.completed": {
        if (!event.localCommand) {
          if (event.lastRequestUsage?.promptCacheTtlSeconds !== undefined) {
            active.promptCacheTtlObserved = true;
            this.#promptCacheTtlSeconds = event.lastRequestUsage.promptCacheTtlSeconds;
          }
          this.#lastAssistantResponseAtUnix = Math.floor(Date.now() / 1000);
          this.publishAccountCreditsSupport(this.#accountCreditsSupported);
        }
        // A continuation may complete its message without emitting text (for example
        // after a tool or interaction). Keep the quiescence timer from closing the
        // held Turn until the native result confirms this Segment is done.
        this.#observeRootOutput(active);
        if (event.lastRequestUsage) {
          this.#requestUsageBoundary += 1;
          this.#applyLatestRequestUsage(active, event.lastRequestUsage);
        } else if (!event.localCommand) {
          // Local command output and synthetic notices have no transcript
          // message carrying usage; reading the JSONL for their ids would
          // only burn the retry budget. Real assistant completions keep it.
          this.#requestLatestRequestUsage(active, event.messageId);
        }
        if (event.checkpointId) active.checkpointId = event.checkpointId;
        this.#completeReasoning(active, event.messageId, { status: "succeeded" });
        if (
          active.tools.size > 0 ||
          active.subagents.size > 0 ||
          active.workflows.pendingCount > 0 ||
          this.#hasRootInteractions(active) ||
          active.compactionItem
        ) {
          return;
        }
        this.#completeAgentItem(active, { status: "succeeded" }, false);
        return;
      }
      case "tool.started":
        this.#observeRootOutput(active);
        for (const messageId of [...active.reasoningItems.keys()]) {
          this.#completeReasoning(active, messageId, { status: "succeeded" });
        }
        this.#completeAgentItem(active, { status: "succeeded" }, false);
        active.tools.start(active.command.turnId, event);
        return;
      case "tool.progress":
        active.tools.progress(event);
        return;
      case "tool.completed":
        active.tools.complete(active.command.turnId, event, active.cancellationRequested);
        return;
      case "subagent.started":
        this.#observeRootOutput(active);
        for (const messageId of [...active.reasoningItems.keys()]) {
          this.#completeReasoning(active, messageId, { status: "succeeded" });
        }
        this.#completeAgentItem(active, { status: "succeeded" }, false);
        active.subagents.start(active.command.turnId, event);
        if (event.operation === "spawn" && event.background) {
          this.#occupancy.occupySpawn(event.callId, event.nativeSubagentId);
        }
        return;
      case "subagent.updated":
        active.subagents.update(active.command.turnId, event);
        if (event.nativeSubagentId) this.#occupancy.bind(event.callId, event.nativeSubagentId);
        if (
          event.status === "completed" ||
          event.status === "failed" ||
          event.status === "interrupted"
        ) {
          this.#settleBackgroundSubagent(
            event.status,
            event.nativeSubagentId,
            event.callId,
            event.resultSummary,
          );
        }
        if (active.pendingSubagentTranscriptCalls.delete(event.callId)) {
          const nativeSubagentId = active.subagents.nativeSubagentId(event.callId);
          if (nativeSubagentId) {
            this.#event({ type: "subagent.transcript.changed", nativeSubagentId });
          }
        }
        return;
      case "subagent.completed": {
        const { operation, subagent } = active.subagents.complete(
          active.command.turnId,
          event,
          active.cancellationRequested,
        );
        if (operation === "send") {
          // Delivery creates new work only when accepted. A refused send says nothing
          // about an already-running Agent or its pending Root continuation.
          if (subagent.status === "running" && subagent.nativeSubagentId) {
            this.#occupancy.occupyAgent(subagent.nativeSubagentId);
          }
          return;
        }
        if (subagent.status === "running") {
          // Claude Code may run an Agent asynchronously without `run_in_background`; the
          // Tool Result is then the first proof that it owes the Root a continuation.
          this.#occupancy.occupySpawn(event.callId, subagent.nativeSubagentId);
          return;
        }
        this.#occupancy.release(event.callId, subagent.nativeSubagentId);
        return;
      }
      case "workflow.started":
        this.#observeRootOutput(active);
        for (const messageId of [...active.reasoningItems.keys()]) {
          this.#completeReasoning(active, messageId, { status: "succeeded" });
        }
        this.#completeAgentItem(active, { status: "succeeded" }, false);
        active.workflows.start(event);
        return;
      case "workflow.updated":
        this.#refreshSubagentTranscripts(active.workflows.update(active.command.turnId, event));
        return;
      case "workflow.activity":
        this.#refreshSubagentTranscripts(active.workflows.activity(event.callId));
        return;
      case "workflow.launched": {
        const launched = active.workflows.launched(
          active.command.turnId,
          event,
          active.cancellationRequested,
        );
        // A launched run owes the Root a continuation, like a background Subagent.
        if (launched) this.#occupancy.occupySpawn(launched.callId, launched.taskId);
        return;
      }
      case "subagent.settled":
        this.#settleNativeTask(event);
        return;
      case "subagent.transcript.changed": {
        const nativeSubagentId = active.subagents.nativeSubagentId(event.callId);
        if (nativeSubagentId) {
          this.#event({ type: "subagent.transcript.changed", nativeSubagentId });
        } else {
          active.pendingSubagentTranscriptCalls.add(event.callId);
        }
        return;
      }
      case "interaction.requested":
        if (event.agentScoped) {
          active.agentScopedRequestIds.add(event.request.requestId);
        } else {
          this.#observeRootOutput(active);
        }
        this.#startInteraction(active, event.request);
        return;
      case "interaction.closed":
        this.#closeInteraction(active, event.requestId, event.reason);
        return;
      case "usage.result":
        this.#applyResultUsage(active, event);
        return;
    }
  }

  /** Publishes one live request to Host metering; an unusable one marks history incomplete. */
  #meterUsage(record: ClaudeUsageRecord): void {
    if (record.kind === "request") this.#event({ type: "usage.request", request: record.request });
    else this.#event({ type: "usage.history", complete: false });
  }

  #startCompaction(active: ActiveTurn): void {
    if (active.compactionItem) throw new Error("Claude Code Compaction started more than once");
    const item: HostContextCompactionItem = {
      type: "contextCompaction",
      itemId: hostItemIdSchema.parse(this.#randomUUID()),
    };
    active.compactionItem = item;
    this.#event({ type: "item.started", turnId: active.command.turnId, item });
  }

  #completeCompaction(active: ActiveTurn, result: "succeeded" | "failed"): void {
    if (result === "succeeded") this.#minimumContextUsedTokens = null;
    const outcome: HostItemOutcome =
      result === "succeeded"
        ? { status: "succeeded" }
        : {
            status: "failed",
            error: {
              code: "nativeFailure",
              message: "Claude Code context compaction failed",
              retryable: true,
            },
          };
    this.#completeCompactionItem(active, outcome);
  }

  #completeCompactionItem(active: ActiveTurn, outcome: HostItemOutcome): void {
    const item = active.compactionItem;
    if (!item) throw new Error("Claude Code Compaction completed without starting");
    active.compactionItem = null;
    this.#event({
      type: "item.completed",
      turnId: active.command.turnId,
      snapshot: { item, outcome },
    });
  }

  #startInteraction(active: ActiveTurn, request: ClaudeInteractionRequest): void {
    if (active.interactionByRequestId.has(request.requestId)) {
      throw new Error("Claude Code Interaction started more than once");
    }
    const interactionId = hostInteractionIdSchema.parse(this.#randomUUID());
    let pending: ActiveInteraction;
    if (request.type === "approval") {
      const interaction: HostApprovalInteraction = {
        type: "approval",
        interactionId,
        turnId: active.command.turnId,
        title: request.title,
        ...(request.description ? { description: request.description } : {}),
        subject: { type: "nativeAction" },
        actions: [
          { id: "allowOnce", label: "Allow once", effect: "allowOnce" },
          ...(request.suggestedScope === "session"
            ? [
                {
                  id: "allowForSession",
                  label: "Allow this conversation",
                  effect: "allowForSession" as const,
                },
              ]
            : request.suggestedScope === "always"
              ? [
                  {
                    id: "allowAlways",
                    label: "Always allow",
                    effect: "allowAlways" as const,
                  },
                ]
              : []),
          { id: "deny", label: "Deny", effect: "deny" },
        ],
      };
      pending = { type: "approval", interaction, request };
    } else if (request.type === "planApproval") {
      // Question prompts are plain text in a fixed composer panel. Keep the
      // unabridged Markdown in the transcript so long plans remain readable.
      if (request.plan) {
        const item: HostAgentMessageItem = {
          type: "agentMessage",
          itemId: hostItemIdSchema.parse(this.#randomUUID()),
          text: request.plan,
        };
        this.#event({ type: "item.started", turnId: active.command.turnId, item });
        this.#event({
          type: "item.completed",
          turnId: active.command.turnId,
          snapshot: { item, outcome: { status: "succeeded" } },
        });
      }
      pending = {
        type: "planApproval",
        interaction: createClaudePlanReview(request, interactionId, active.command.turnId),
        request,
      };
    } else {
      const firstQuestion = request.questions[0];
      if (!firstQuestion) throw new Error("Claude Code Question request is empty");
      const interaction: HostQuestionInteraction = {
        type: "question",
        interactionId,
        turnId: active.command.turnId,
        title: request.questions.length === 1 ? firstQuestion.header : "Claude Code",
        questions: request.questions.map((question, index) => ({
          id: `question-${index + 1}`,
          type: "choice",
          prompt: question.question,
          options: question.options.map((option) => ({
            value: option.label,
            label: option.label,
            description: option.description,
          })),
          multiple: question.multiSelect,
          allowOther: true,
          optional: false,
        })),
      };
      pending = { type: "question", interaction, request };
    }
    active.interactions.set(interactionId, pending);
    active.interactionByRequestId.set(request.requestId, interactionId);
    this.#channel.emit({ kind: "interaction", interaction: pending.interaction });
  }

  #closeInteraction(
    active: ActiveTurn,
    requestId: string,
    reason: "responded" | "cancelled" | "superseded",
  ): void {
    const interactionId = active.interactionByRequestId.get(requestId);
    if (!interactionId)
      throw new Error("Claude Code Interaction close references an unknown request");
    active.interactionByRequestId.delete(requestId);
    active.agentScopedRequestIds.delete(requestId);
    active.interactions.delete(interactionId);
    this.#event({
      type: "interaction.closed",
      interactionId,
      turnId: active.command.turnId,
      reason,
    });
  }

  #closeActiveInteractions(
    active: ActiveTurn,
    reason: "cancelled" | "superseded",
    keepAgentScoped = false,
  ): void {
    for (const [interactionId, pending] of active.interactions) {
      if (keepAgentScoped && active.agentScopedRequestIds.has(pending.request.requestId)) continue;
      active.interactions.delete(interactionId);
      active.interactionByRequestId.delete(pending.request.requestId);
      active.agentScopedRequestIds.delete(pending.request.requestId);
      this.#event({
        type: "interaction.closed",
        interactionId,
        turnId: active.command.turnId,
        reason,
      });
    }
  }

  #hasRootInteractions(active: ActiveTurn): boolean {
    for (const requestId of active.interactionByRequestId.keys()) {
      if (!active.agentScopedRequestIds.has(requestId)) return true;
    }
    return false;
  }

  #refreshSubagentTranscripts(nativeSubagentIds: readonly string[]): void {
    for (const nativeSubagentId of new Set(nativeSubagentIds)) {
      this.#event({ type: "subagent.transcript.changed", nativeSubagentId });
    }
  }

  #activateAssistantMessage(active: ActiveTurn, messageId: string): void {
    if (active.assistantMessageId === messageId) return;
    if (active.assistantMessageId !== null) {
      this.#completeReasoning(active, active.assistantMessageId, { status: "succeeded" });
      this.#completeAgentItem(active, { status: "succeeded" }, false);
    }
    if (!active.item) {
      active.agentMessageOrdinal += 1;
      active.item = {
        type: "agentMessage",
        itemId: claudeTranscriptItemId(
          active.nativeTurnKey,
          "agentMessage",
          active.agentMessageOrdinal,
        ),
        text: "",
      };
      this.#event({ type: "item.started", turnId: active.command.turnId, item: active.item });
    }
    active.assistantMessageId = messageId;
  }

  #appendText(active: ActiveTurn, messageId: string, delta: string, phase?: "commentary"): void {
    if (this.#active !== active || delta.length === 0) return;
    this.#activateAssistantMessage(active, messageId);
    if (!active.item) throw new Error("Claude Assistant text has no active Item");
    active.item = { ...active.item, ...(phase ? { phase } : {}), text: active.item.text + delta };
    this.#event({
      type: "item.updated",
      turnId: active.command.turnId,
      itemId: active.item.itemId,
      update: { type: "text.append", text: delta },
    });
  }

  #completeAgentItem(active: ActiveTurn, outcome: HostItemOutcome, completeEmpty: boolean): void {
    active.assistantMessageId = null;
    const item = active.item;
    if (!item || (!completeEmpty && item.text.length === 0)) return;
    active.item = null;
    this.#event({
      type: "item.completed",
      turnId: active.command.turnId,
      snapshot: { item, outcome },
    });
  }

  #appendReasoning(active: ActiveTurn, messageId: string, delta: string): void {
    if (this.#active !== active || delta.length === 0) return;
    let item = active.reasoningItems.get(messageId);
    if (!item) {
      active.reasoningOrdinal += 1;
      item = {
        type: "reasoning",
        itemId: claudeTranscriptItemId(active.nativeTurnKey, "reasoning", active.reasoningOrdinal),
        text: "",
      };
      active.reasoningItems.set(messageId, item);
      this.#event({ type: "item.started", turnId: active.command.turnId, item });
    }
    item = { ...item, text: item.text + delta };
    active.reasoningItems.set(messageId, item);
    this.#event({
      type: "item.updated",
      turnId: active.command.turnId,
      itemId: item.itemId,
      update: { type: "text.append", text: delta },
    });
  }

  #completeReasoning(active: ActiveTurn, messageId: string, outcome: HostItemOutcome): void {
    const item = active.reasoningItems.get(messageId);
    if (!item) return;
    active.reasoningItems.delete(messageId);
    this.#event({
      type: "item.completed",
      turnId: active.command.turnId,
      snapshot: { item, outcome },
    });
  }

  /**
   * Claude started Root output in a Segment no requested Turn owns. A held Turn continues with
   * it; otherwise it becomes a live autonomous Turn, so the Thread shows it running and a new
   * request waits instead of absorbing it.
   */
  #startAutonomousTurn(segmentKey: string, userMessageId: string | null): ActiveTurn | null {
    if (this.#phase !== "open") return null;
    const current = this.#active;
    if (current?.held) return current;
    // A requested Turn still owns the Session; never merge this Segment into it.
    if (current) return null;
    this.#autonomousOrdinal += 1;
    const turnId = hostTurnIdSchema.parse(this.#randomUUID());
    let resolveCompletion = (): void => undefined;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const nativeTurnKey = segmentKey || `autonomous-${this.#autonomousOrdinal}`;
    const item: HostAgentMessageItem = {
      type: "agentMessage",
      itemId: claudeTranscriptItemId(nativeTurnKey, "agentMessage", 1),
      text: "",
    };
    const active: ActiveTurn = {
      command: { type: "turn.start", turnId, input: [] },
      compactionItem: null,
      steersAwaitingNative: new Set(),
      item,
      agentMessageOrdinal: 1,
      assistantMessageId: null,
      reasoningItems: new Map(),
      reasoningOrdinal: 0,
      pendingSubagentTranscriptCalls: new Set(),
      subagents: new ClaudeSubagentLifecycle({
        newItemId: () => hostItemIdSchema.parse(this.#randomUUID()),
        emit: (event) => this.#event(event),
      }),
      workflows: new ClaudeWorkflowLifecycle({
        newItemId: () => hostItemIdSchema.parse(this.#randomUUID()),
        emit: (event) => this.#event(event),
      }),
      tools: new ClaudeToolLifecycle({
        cwd: this.#cwd,
        outputLimit: this.#toolOutputLimit,
        taskTracker: this.#taskTracker,
        mcpServers: () => this.#mcpServers,
        nativeTurnKey,
        newItemId: () => hostItemIdSchema.parse(this.#randomUUID()),
        emit: (event) => this.#event(event),
        onDetached: (command) => this.#backgroundCommands.follow(command),
      }),
      interactions: new Map(),
      interactionByRequestId: new Map(),
      agentScopedRequestIds: new Set(),
      checkpointId: null,
      userMessageId,
      nativeTurnKey,
      nativeTurnRef: nativeTurnRefSchema.parse({
        harnessId: this.harnessId,
        nativeSessionId: this.#sessionId,
        nativeTurnKey,
        formatVersion: 1,
      }),
      cancellationRequested: false,
      usageRequestIds: new Set(),
      promptCacheTtlObserved: false,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      estimatedCostUsd: 0,
      estimatedCostAvailable: false,
      usageTokensCalibrated: false,
      usageCostCalibrated: false,
      held: false,
      cancellation: null,
      rootSegmentActive: true,
      completion,
      resolveCompletion,
    };
    this.#active = active;
    this.#event({ type: "turn.autonomous.started", turnId, input: [] });
    this.#event({ type: "turn.started", turnId });
    this.#event({ type: "item.started", turnId, item });
    return active;
  }

  /** Live native events outside a requested Root Segment; settlements stay Thread-level. */
  #deliverLiveEvent(target: ActiveTurn | null, event: ClaudeTurnEvent): void {
    // Requests belong to Session usage even when no foreground Turn owns the event.
    if (event.type === "usage.request") {
      if (this.#phase !== "closed" && this.#phase !== "faulted") {
        this.#meterUsage(event.record);
        if (event.promptCacheTtlSeconds !== undefined) {
          if (target && this.#active === target) target.promptCacheTtlObserved = true;
          this.#observePromptCacheTtl(event.promptCacheTtlSeconds);
        }
      }
      return;
    }
    if (target && this.#active === target) {
      this.#handleTurnEvent(target, event);
      return;
    }
    if (event.type === "subagent.settled") this.#settleNativeTask(event);
  }

  /**
   * A native `task_notification` names the tool call that started its task: a
   * followed background command settles here, anything else is a Subagent.
   */
  #settleNativeTask(event: Extract<ClaudeTurnEvent, { type: "subagent.settled" }>): void {
    if (this.#backgroundCommands.settle(event)) return;
    const active = this.#active;
    const workflow = active?.workflows.settle(active.command.turnId, event);
    if (workflow) {
      this.#refreshSubagentTranscripts(workflow.nativeSubagentIds);
      // The run stopped, but its Root continuation runs in a later Segment.
      this.#occupancy.notify(workflow.callId, workflow.taskId);
      if (active?.held) this.#armContinuationQuiescence(active);
      return;
    }
    this.#settleBackgroundSubagent(
      event.status,
      event.nativeSubagentId,
      event.callId,
      event.resultSummary,
    );
  }

  #settleBackgroundSubagent(
    status: "completed" | "failed" | "interrupted",
    nativeSubagentId?: string,
    callId?: string,
    resultSummary?: string,
  ): void {
    // The Subagent stopped, but its Root continuation runs in a later Segment.
    this.#occupancy.notify(callId, nativeSubagentId);
    const active = this.#active;
    if (active?.held) this.#armContinuationQuiescence(active);
    if (!nativeSubagentId) return;
    this.#event({
      type: "subagent.state.changed",
      nativeSubagentId,
      status,
      ...(resultSummary ? { resultSummary } : {}),
    });
  }

  #interruptBackgroundSubagents(status: "failed" | "interrupted"): void {
    for (const nativeSubagentId of this.#occupancy.interruptAll()) {
      this.#event({ type: "subagent.state.changed", nativeSubagentId, status });
    }
  }

  #finishResult(active: ActiveTurn, result: ClaudeTransportTurnResult): void {
    // A late native terminal cannot substitute for the process shutdown already in progress.
    if (this.#active !== active || this.#hardCancelTask) return;
    active.rootSegmentActive = false;
    active.promptCacheTtlObserved = false;
    if (active.cancellation) {
      // The Turn ends only once its background work is confirmed stopped; later Segments
      // still reach it through the idle handler. An unproven interruption still fails it.
      if (result.status === "failed") {
        active.cancellation.failure ??= transportFailure(result.kind, result.resetsAtUnix);
      }
      active.cancellation.interrupting = false;
      this.#clearCancelEscalation();
      if (!active.held) {
        active.held = true;
        this.#transport?.setIdleLive(true);
      }
      this.#settleCancellation(active);
      return;
    }
    if (
      result.status === "succeeded" &&
      (active.tools.size > 0 || active.subagents.size > 0 || active.workflows.pendingCount > 0)
    ) {
      this.#finishFailed(active, transportFailure("protocol"));
    } else if (result.status === "succeeded") {
      this.#finish(active, { status: "succeeded" });
    } else if (result.status === "cancelled") {
      this.#finish(active, { status: "cancelled", reason: result.reason });
    } else {
      this.#finishFailed(active, transportFailure(result.kind, result.resetsAtUnix));
    }
  }

  #requestContextUsage(
    transport: ClaudeTurnTransport,
    turnId: TurnStartCommand["turnId"] | undefined,
    retryDelaysMs: readonly number[],
    detail: "summary" | "full" = "full",
  ): void {
    if (this.#phase !== "open" || this.#transport !== transport) return;
    if (this.#contextRefreshInFlight) return;
    this.#contextRefreshPending = {
      transport,
      ...(turnId !== undefined ? { turnId } : {}),
      generation: this.#usageGeneration,
      retryDelaysMs,
      detail,
    };
    this.#contextRefreshInFlight = this.#drainContextUsage();
  }

  async #drainContextUsage(): Promise<void> {
    try {
      while (this.#contextRefreshPending) {
        const request = this.#contextRefreshPending;
        this.#contextRefreshPending = null;
        await this.#readContextUsage(request);
      }
    } finally {
      this.#contextRefreshInFlight = null;
      if (this.#contextRefreshPending && this.#phase === "open") {
        this.#contextRefreshInFlight = this.#drainContextUsage();
      }
    }
  }

  async #readContextUsage(request: ContextUsageRefreshRequest): Promise<void> {
    for (const retryDelayMs of request.retryDelaysMs) {
      if (retryDelayMs > 0 && (await this.#waitForContextRetry(retryDelayMs))) return;
      if (
        this.#phase !== "open" ||
        this.#transport !== request.transport ||
        this.#usageGeneration !== request.generation ||
        this.#contextRefreshPending !== null
      ) {
        return;
      }
      try {
        const context = await request.transport.getContextUsage(request.detail);
        if (
          this.#phase !== "open" ||
          this.#transport !== request.transport ||
          this.#usageGeneration !== request.generation ||
          this.#contextRefreshPending !== null
        ) {
          return;
        }
        if (context === null) continue;
        this.#contextSummaryCooldownUntilMs = 0;
        if (request.detail === "full") {
          this.#contextUsageFreshUntilMs = Date.now() + CONTEXT_USAGE_TTL_MS;
          this.#contextUsageCooldownUntilMs = 0;
        }
        this.#mergeAndPublishUsage(
          {
            contextUsedTokens: Math.max(context.usedTokens, this.#minimumContextUsedTokens ?? 0),
            contextWindowTokens: context.maxTokens,
          },
          request.turnId,
        );
        return;
      } catch {
        // Context Usage is an independent, best-effort projection.
      }
    }
    if (
      this.#phase === "open" &&
      this.#transport === request.transport &&
      this.#usageGeneration === request.generation
    ) {
      if (request.detail === "full") {
        this.#contextUsageCooldownUntilMs = Date.now() + CONTEXT_USAGE_FAILURE_COOLDOWN_MS;
      } else {
        this.#contextSummaryCooldownUntilMs = Date.now() + CONTEXT_USAGE_FAILURE_COOLDOWN_MS;
      }
    }
  }

  async #waitForContextRetry(milliseconds: number): Promise<boolean> {
    let wake = (): void => undefined;
    const superseded = new Promise<true>((resolve) => {
      wake = () => resolve(true);
    });
    this.#contextRefreshWake = wake;
    const result = await Promise.race([delay(milliseconds).then(() => false), superseded]);
    if (this.#contextRefreshWake === wake) this.#contextRefreshWake = null;
    return result;
  }

  #requestLatestRequestUsage(active: ActiveTurn, messageId: string): void {
    const request: RequestUsageRefreshRequest = {
      turnId: active.command.turnId,
      messageId,
      boundary: (this.#requestUsageBoundary += 1),
      generation: this.#usageGeneration,
    };
    void this.#readLatestRequestUsage(request);
  }

  async #readLatestRequestUsage(request: RequestUsageRefreshRequest): Promise<void> {
    for (const retryDelayMs of REQUEST_USAGE_RETRY_DELAYS_MS) {
      if (retryDelayMs > 0) await delay(retryDelayMs);
      if (
        this.#phase !== "open" ||
        this.#usageGeneration !== request.generation ||
        this.#requestUsageBoundary !== request.boundary
      ) {
        return;
      }
      try {
        const messages = await this.#readSessionMessages({
          cwd: this.#cwd,
          sessionId: this.#sessionId,
        });
        if (
          this.#phase !== "open" ||
          this.#usageGeneration !== request.generation ||
          this.#requestUsageBoundary !== request.boundary
        ) {
          return;
        }
        const usage = transcriptRequestUsage(messages ?? [], request.messageId);
        if (!usage) continue;
        const active = this.#active;
        if (!active || active.command.turnId !== request.turnId) return;
        this.#applyLatestRequestUsage(active, usage);
        return;
      } catch {
        // The transcript is written asynchronously; retry without affecting the Turn.
      }
    }
  }

  #applyLatestRequestUsage(active: ActiveTurn, usage: ClaudeLastRequestUsage): void {
    const requestId = usage.requestId ?? `${active.nativeTurnKey}:${usage.model ?? "unknown"}`;
    if (active.usageRequestIds.has(requestId)) return;
    active.usageRequestIds.add(requestId);
    active.estimatedInputTokens +=
      usage.inputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens;
    active.estimatedOutputTokens += usage.outputTokens;
    const estimatedCostUsd = estimateClaudeRequestCostUsd(usage);
    if (estimatedCostUsd !== undefined) {
      active.estimatedCostUsd += estimatedCostUsd;
      active.estimatedCostAvailable = true;
    }

    const promptTokens =
      usage.inputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens;
    if (promptTokens > 0) this.#minimumContextUsedTokens = promptTokens;
    const cacheHitRatePercent = claudeCacheHitRatePercent(usage);
    if (usage.promptCacheTtlSeconds !== undefined) {
      active.promptCacheTtlObserved = true;
      this.#promptCacheTtlSeconds = usage.promptCacheTtlSeconds;
    }
    const composerIndicators = claudePromptCacheIndicators(
      this.#accountCreditsSupported,
      this.#lastAssistantResponseAtUnix,
      this.#promptCacheTtlSeconds,
    );
    const indicatorChanged =
      composerIndicators[0]?.expiresAtUnix !==
      this.#latestUsage?.composerIndicators?.[0]?.expiresAtUnix;
    const contextWindowTokens = this.#latestUsage?.contextWindowTokens;
    this.#mergeAndPublishUsage(
      {
        ...(cacheHitRatePercent !== undefined ? { cacheHitRatePercent } : {}),
        ...(indicatorChanged ? { composerIndicators } : {}),
        inputTokens: this.#calibratedInputTokens + active.estimatedInputTokens,
        outputTokens: this.#calibratedOutputTokens + active.estimatedOutputTokens,
        ...(active.estimatedCostAvailable
          ? { totalCostUsd: this.#calibratedCostUsd + active.estimatedCostUsd }
          : {}),
        ...(contextWindowTokens !== undefined && promptTokens > 0
          ? { contextUsedTokens: promptTokens, contextWindowTokens }
          : {}),
      },
      active.command.turnId,
    );
    // A resumed Session does not know its effective context window until a Turn
    // completes; query the lightweight native summary once on the first live
    // request so the Context ring appears during long resumed Turns too.
    if (
      this.#resumedSession &&
      promptTokens > 0 &&
      contextWindowTokens === undefined &&
      this.#transport &&
      Date.now() >= this.#contextSummaryCooldownUntilMs
    ) {
      this.#requestContextUsage(this.#transport, active.command.turnId, [0], "summary");
    }
  }

  #applyResultUsage(
    active: ActiveTurn,
    event: Extract<ClaudeTurnEvent, { type: "usage.result" }>,
  ): void {
    const delta: Partial<HostUsage> = {};
    if (event.totalCostUsd !== undefined) {
      this.#calibratedCostUsd = event.totalCostUsd;
      active.estimatedCostUsd = 0;
      active.estimatedCostAvailable = false;
      active.usageCostCalibrated = true;
      delta.totalCostUsd = event.totalCostUsd;
    }
    if (event.modelUsage !== undefined) {
      let inputTokens = 0;
      let outputTokens = 0;
      for (const model of event.modelUsage) {
        inputTokens += model.inputTokens;
        outputTokens += model.outputTokens;
      }
      if (Number.isSafeInteger(inputTokens) && Number.isSafeInteger(outputTokens)) {
        this.#calibratedInputTokens = inputTokens;
        this.#calibratedOutputTokens = outputTokens;
        active.estimatedInputTokens = 0;
        active.estimatedOutputTokens = 0;
        active.usageTokensCalibrated = true;
        delta.inputTokens = inputTokens;
        delta.outputTokens = outputTokens;
      }
    }
    if (event.lastRequestUsage) {
      const cacheHitRatePercent = claudeCacheHitRatePercent(event.lastRequestUsage);
      if (cacheHitRatePercent !== undefined) delta.cacheHitRatePercent = cacheHitRatePercent;
      if (
        !active.promptCacheTtlObserved &&
        event.lastRequestUsage.promptCacheTtlSeconds !== undefined
      ) {
        this.#promptCacheTtlSeconds = event.lastRequestUsage.promptCacheTtlSeconds;
        const composerIndicators = claudePromptCacheIndicators(
          this.#accountCreditsSupported,
          this.#lastAssistantResponseAtUnix,
          this.#promptCacheTtlSeconds,
        );
        if (
          composerIndicators[0]?.expiresAtUnix !==
          this.#latestUsage?.composerIndicators?.[0]?.expiresAtUnix
        ) {
          delta.composerIndicators = composerIndicators;
        }
      }
    }
    // Result modelUsage describes Model capacity, not the Session's configured cap.
    // The native summary reads the effective window without count_tokens calls.
    if (
      this.#transport &&
      this.#minimumContextUsedTokens !== null &&
      event.modelUsage?.some(({ contextWindowTokens }) => contextWindowTokens !== undefined)
    ) {
      this.#requestContextUsage(this.#transport, active.command.turnId, [0], "summary");
    }
    this.#mergeAndPublishUsage(delta, active.command.turnId);
  }

  /**
   * Plan usage is account-wide, not Thread-scoped, so every observation is
   * offered to the Adapter's shared cache regardless of this Session's own
   * lifecycle phase. What this Thread then publishes is the value the Adapter
   * *accepted*, not the raw observation: a rejected push must not leave this
   * Thread's Usage popover showing a number the credits pill disagrees with.
   */
  #handlePlanLimit(planLimit: ClaudePlanLimitEvent): void {
    const effective = this.#onPlanLimitObserved(planLimit);
    if (!effective) return;
    if (effective.replace) this.replacePlanLimit(effective.planLimit);
    else this.publishPlanLimit(effective.planLimit);
  }

  #observePromptCacheTtl(ttlSeconds: ClaudePromptCacheTtlSeconds): void {
    this.#promptCacheTtlSeconds = ttlSeconds;
    this.publishAccountCreditsSupport(this.#accountCreditsSupported);
  }

  publishAccountCreditsSupport(supported: boolean): void {
    if (this.#phase !== "open") return;
    this.#accountCreditsSupported = supported;
    const composerIndicators = claudePromptCacheIndicators(
      supported,
      this.#lastAssistantResponseAtUnix,
      this.#promptCacheTtlSeconds,
    );
    if (
      composerIndicators[0]?.expiresAtUnix ===
      this.#latestUsage?.composerIndicators?.[0]?.expiresAtUnix
    )
      return;
    this.#mergeAndPublishUsage({ composerIndicators }, this.#active?.command.turnId);
  }

  publishPlanLimit(planLimit: ClaudePlanLimitEvent): void {
    if (this.#phase !== "open") return;
    const delta: Partial<HostUsage> = {};
    if (planLimit.fiveHour) {
      delta.planFiveHourUsedPercent = planLimit.fiveHour.utilizationPercent;
      if (planLimit.fiveHour.resetsAtUnix !== undefined) {
        delta.planFiveHourResetsAtUnix = planLimit.fiveHour.resetsAtUnix;
      }
    }
    if (planLimit.sevenDay) {
      delta.planSevenDayUsedPercent = planLimit.sevenDay.utilizationPercent;
      if (planLimit.sevenDay.resetsAtUnix !== undefined) {
        delta.planSevenDayResetsAtUnix = planLimit.sevenDay.resetsAtUnix;
      }
    }
    this.#mergeAndPublishUsage(delta, this.#active?.command.turnId);
  }

  /**
   * Replace all plan-limit fields on `#latestUsage`, clearing removed windows
   * when custom Provider quota changes or expires while preserving other usage.
   */
  replacePlanLimit(planLimit: ClaudePlanLimitEvent | null): void {
    if (this.#phase !== "open") return;
    const {
      planFiveHourUsedPercent: _fiveHourUsed,
      planFiveHourResetsAtUnix: _fiveHourReset,
      planSevenDayUsedPercent: _sevenDayUsed,
      planSevenDayResetsAtUnix: _sevenDayReset,
      ...base
    } = this.#latestUsage ?? {};
    const next: Partial<HostUsage> = { ...base };
    if (planLimit?.fiveHour) {
      next.planFiveHourUsedPercent = planLimit.fiveHour.utilizationPercent;
      if (planLimit.fiveHour.resetsAtUnix !== undefined) {
        next.planFiveHourResetsAtUnix = planLimit.fiveHour.resetsAtUnix;
      }
    }
    if (planLimit?.sevenDay) {
      next.planSevenDayUsedPercent = planLimit.sevenDay.utilizationPercent;
      if (planLimit.sevenDay.resetsAtUnix !== undefined) {
        next.planSevenDayResetsAtUnix = planLimit.sevenDay.resetsAtUnix;
      }
    }
    if (Object.keys(next).length === 0) {
      if (this.#latestUsage !== null) this.#publishUsage(null, this.#active?.command.turnId);
      return;
    }
    let usage: HostUsage;
    try {
      usage = parseHostUsage(next);
    } catch {
      return;
    }
    this.#publishUsage(usage, this.#active?.command.turnId);
  }

  /**
   * Every Usage observation replaces `#latestUsage` in full: unaffected fields
   * from the prior snapshot are carried forward, never cleared by an
   * incomplete new observation.
   */
  #mergeAndPublishUsage(
    delta: Partial<HostUsage>,
    turnId: TurnStartCommand["turnId"] | undefined,
  ): void {
    if (Object.keys(delta).length === 0) return;
    let usage: HostUsage;
    try {
      usage = parseHostUsage({ ...(this.#latestUsage ?? {}), ...delta });
    } catch {
      return;
    }
    this.#publishUsage(usage, turnId);
  }

  #publishUsage(usage: HostUsage | null, turnId: TurnStartCommand["turnId"] | undefined): void {
    if (this.#latestUsageTurnId === turnId && isDeepStrictEqual(this.#latestUsage, usage)) return;
    this.#latestUsageTurnId = usage === null ? undefined : turnId;
    this.#latestUsage = usage;
    this.#event({
      type: "session.usage.changed",
      ...(turnId !== undefined ? { observedForTurnId: turnId } : {}),
      usage,
    });
  }

  #finishFailed(active: ActiveTurn, error: HarnessError): void {
    this.#finish(active, { status: "failed", error });
  }

  /** Completes held work after a quiet period with no further Root output. */
  #armContinuationQuiescence(active: ActiveTurn): void {
    if (
      this.#active !== active ||
      !active.held ||
      active.cancellation ||
      active.rootSegmentActive ||
      this.#phase !== "open" ||
      !this.#occupancy.awaitingContinuation
    ) {
      return;
    }
    this.#clearContinuationQuiescence();
    const quiescence = setTimeout(() => {
      this.#continuationQuiescence = null;
      if (
        this.#active !== active ||
        !active.held ||
        active.rootSegmentActive ||
        active.steersAwaitingNative.size > 0 ||
        this.#phase !== "open"
      ) {
        return;
      }
      this.#occupancy.releaseContinuations();
      if (this.#occupancy.unsettled) return;
      this.#finish(active, { status: "succeeded" });
    }, this.#continuationQuiescenceMs);
    quiescence.unref();
    this.#continuationQuiescence = quiescence;
  }

  #clearContinuationQuiescence(): void {
    if (!this.#continuationQuiescence) return;
    clearTimeout(this.#continuationQuiescence);
    this.#continuationQuiescence = null;
  }

  #observeRootOutput(active: ActiveTurn): void {
    active.rootSegmentActive = true;
    this.#clearContinuationQuiescence();
  }

  /**
   * A drained steer runs in a native turn whose result still reaches this Turn, folded into the
   * running Root Segment or as the held Turn's next one. A steer that ends without one releases
   * its keep-open, so a Turn held only for it settles as if the steer had never been written.
   */
  #takeOverSteer(active: ActiveTurn, messageId: string, started: boolean): void {
    if (!active.steersAwaitingNative.delete(messageId) || this.#active !== active) return;
    if (started) {
      this.#handleTurnEvent(active, { type: "segment.started" });
      return;
    }
    if (active.cancellation) {
      this.#settleCancellation(active);
      return;
    }
    if (
      !active.held ||
      active.rootSegmentActive ||
      active.steersAwaitingNative.size > 0 ||
      this.#phase !== "open"
    ) {
      return;
    }
    if (this.#occupancy.awaitingContinuation) this.#armContinuationQuiescence(active);
    else if (!this.#occupancy.unsettled) this.#finish(active, { status: "succeeded" });
  }

  #finish(active: ActiveTurn, outcome: TurnOutcome): void {
    if (this.#active !== active) return;
    this.#requestUsageBoundary += 1;
    this.#clearCancelEscalation();
    if (active.cancellation) {
      this.#clearCancellationQuiet(active.cancellation);
      active.cancellation = null;
    }
    this.#clearContinuationQuiescence();
    const hold =
      outcome.status === "succeeded" &&
      !active.cancellationRequested &&
      (this.#occupancy.unsettled || active.steersAwaitingNative.size > 0);
    this.#closeActiveInteractions(
      active,
      outcome.status === "succeeded" ? "superseded" : "cancelled",
      hold,
    );
    const itemOutcome: HostItemOutcome = outcome;
    if (active.compactionItem) this.#completeCompactionItem(active, itemOutcome);
    active.tools.finalize(active.command.turnId, itemOutcome);
    active.subagents.finalize(active.command.turnId, itemOutcome);
    // Launched Workflow runs stay open on a held Turn; their agents report while it waits.
    if (!hold) active.workflows.finalize(active.command.turnId, itemOutcome);
    for (const messageId of [...active.reasoningItems.keys()]) {
      this.#completeReasoning(active, messageId, itemOutcome);
    }
    this.#completeAgentItem(active, itemOutcome, true);
    if (hold) {
      active.held = true;
      active.compactionItem = null;
      active.pendingSubagentTranscriptCalls.clear();
      this.#transport?.setIdleLive(true);
      this.#armContinuationQuiescence(active);
      return;
    }
    if (outcome.status !== "succeeded") {
      this.#interruptBackgroundSubagents(outcome.status === "cancelled" ? "interrupted" : "failed");
    }
    const checkpoint = active.checkpointId
      ? nativeCheckpointRefSchema.parse({
          harnessId: this.harnessId,
          nativeSessionId: this.#sessionId,
          checkpointId: active.checkpointId,
          formatVersion: 1,
        })
      : null;
    // New Segments cannot confirm that earlier Turns have reached the transcript.
    // Only readSnapshot clears IDs after observing them all in native history.
    // A Turn cancelled before producing any checkpoint may never reach disk; avoid
    // blocking later history reads forever on its unpersisted userMessageId.
    const trackUserMessageId =
      active.userMessageId !== null &&
      !SYNTHETIC_AUTONOMOUS_TURN_KEY_PATTERN.test(active.userMessageId) &&
      (outcome.status !== "cancelled" || active.checkpointId !== null);
    if (trackUserMessageId || active.checkpointId) {
      this.#unpersistedMessageIds = [
        ...new Set([
          ...this.#unpersistedMessageIds,
          ...(trackUserMessageId && active.userMessageId ? [active.userMessageId] : []),
          ...(active.checkpointId ? [active.checkpointId] : []),
        ]),
      ];
    }
    this.#event({
      type: "turn.completed",
      turnId: active.command.turnId,
      ...(active.nativeTurnRef ? { nativeTurnRef: active.nativeTurnRef } : {}),
      outcome: checkpoint ? { ...outcome, checkpoint } : outcome,
    });
    this.#active = null;
    this.#occupancy.clear();
    this.#transport?.setIdleLive(false);
    active.resolveCompletion();
  }

  #handleTurnTransportFailure(active: ActiveTurn): void {
    if (this.#active !== active) return;
    if (active.cancellationRequested) {
      this.#hardCancel(active);
      return;
    }
    this.#fault(faultError());
  }

  #armCancelEscalation(active: ActiveTurn): void {
    this.#clearCancelEscalation();
    const timer = setTimeout(() => {
      this.#cancelEscalation = null;
      if (this.#active !== active || this.#phase !== "open") return;
      this.#hardCancel(active);
    }, this.#cancelTimeoutMs);
    timer.unref();
    this.#cancelEscalation = timer;
  }

  #clearCancelEscalation(): void {
    if (!this.#cancelEscalation) return;
    clearTimeout(this.#cancelEscalation);
    this.#cancelEscalation = null;
  }

  #hardCancel(active: ActiveTurn): void {
    if (this.#active !== active || this.#hardCancelTask) return;
    this.#clearCancelEscalation();
    const transport = this.#transport;
    // Retain both the active Turn and its Transport until shutdown is confirmed. Session close
    // must still own this resource, and no new Turn may resume the same native history yet.
    this.#hardCancelTask = Promise.resolve(this.#closeTransport(transport))
      .then(
        () => {
          if (this.#phase !== "open" || this.#active !== active) return;
          this.#transport = null;
          this.#openMode = "resume";
          this.#resumedSession = true;
          this.#finish(active, { status: "cancelled", reason: "Cancelled by user" });
        },
        () => this.#fault(faultError(), false),
      )
      .finally(() => {
        this.#hardCancelTask = null;
      });
  }

  #fault(error: HarnessError, stopTransport = true): void {
    if (this.#phase === "closed" || this.#phase === "closing" || this.#phase === "faulted") return;
    this.#clearCancelEscalation();
    this.#usageGeneration += 1;
    this.#contextUsageFreshUntilMs = 0;
    this.#contextUsageCooldownUntilMs = 0;
    this.#contextSummaryCooldownUntilMs = 0;
    this.#contextRefreshPending = null;
    this.#requestUsageBoundary += 1;
    this.#contextRefreshWake?.();
    this.#contextRefreshWake = null;
    const active = this.#active;
    if (active) this.#finishFailed(active, error);
    this.#backgroundCommands.abandonAll("Claude Code Session faulted");
    this.#phase = "faulted";
    this.#event({ type: "session.faulted", error });
    this.#channel.end();
    if (stopTransport) void this.#closeTransport(this.#transport)?.catch(() => undefined);
    // Keep faulted resources owned until explicit close confirms resource shutdown.
  }

  #event(event: HostEvent): void {
    event = configureSubagentEvent(event, this.#subagentConfiguration());
    this.#channel.emit({ kind: "event", event });
  }
}

const CUSTOM_PROVIDER_REFRESH_INTERVAL_MS = 60_000;
const CUSTOM_PROVIDER_TRANSIENT_RETRY_MS = 15_000;

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly normalizeStoredModelRef = normalizeStoredClaudeModelRef;
  readonly commandCatalog = claudeCommandCatalog;
  readonly liveCommandCatalog = true;
  readonly harnessId: HarnessId = claudeCodeHarnessId;
  readonly auth: HarnessAuthCapability;
  readonly #authController: ClaudeAuthController;
  readonly sessionImport = Object.freeze({
    listCandidates: async (): Promise<HarnessResult<readonly HarnessSessionImportCandidate[]>> => {
      const result = await this.#importScope.read((signal) => this.#importIndex.list(signal));
      return result.ok
        ? { ok: true, value: result.value.map(({ candidate }) => candidate) }
        : result;
    },
    resolveCandidate: (nativeSessionId: string) =>
      this.#importScope.resolve((signal) => this.#importIndex.resolve(nativeSessionId, signal)),
  } satisfies HarnessSessionImportCapability);
  readonly usageStatistics: ReturnType<typeof createClaudeUsageStatistics>;
  async readSnapshot(input: ReadThreadSnapshotInput): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#closePromise) {
      return { ok: false, error: invalidState("Claude Code Adapter is closed") };
    }
    if (
      input.nativeRef.harnessId !== this.harnessId ||
      input.nativeRef.nativeSessionId.trim().length === 0
    ) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Claude Code Native Session reference is invalid",
          retryable: false,
        },
      };
    }
    let messages: unknown[];
    try {
      messages =
        (await this.#dependencies.readSessionMessages({
          cwd: input.cwd,
          sessionId: input.nativeRef.nativeSessionId,
        })) ?? [];
    } catch {
      return {
        ok: false,
        error: {
          code: "nativeFailure",
          message: "Claude Code history could not be read",
          retryable: true,
        },
      };
    }
    if (messages.length === 0 && isPendingClaudeSession(input.nativeRef)) {
      try {
        const pending = await this.#pendingSessions.read(input.nativeRef, input.cwd);
        if (!pending.started) return { ok: true, value: { turns: [] } };
      } catch {
        return {
          ok: false,
          error: {
            code: "sessionNotFound",
            message: "Claude Code pending Session is unavailable",
            retryable: false,
          },
        };
      }
    }
    if (messages.length === 0) {
      return {
        ok: false,
        error: {
          code: "sessionNotFound",
          message: "Claude Code Native Session is unavailable",
          retryable: false,
        },
      };
    }
    try {
      return {
        ok: true,
        value: {
          ...mapClaudeSnapshot(messages, input.nativeRef.nativeSessionId),
          persistentPlan: true,
        },
      };
    } catch {
      return {
        ok: false,
        error: {
          code: "protocolError",
          message: "Claude Code history is invalid",
          retryable: false,
        },
      };
    }
  }

  readonly subagents: HarnessSubagentCapability = {
    supportsAvailableOnly: true,
    readSnapshot: async (input) => {
      if (input.parent.harnessId !== this.harnessId || input.nativeSubagentId.trim().length === 0) {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Claude Code Subagent reference is invalid",
            retryable: false,
          },
        };
      }
      try {
        const [messages, parentMessages] = await Promise.all([
          this.#dependencies.readSubagentMessages({
            cwd: input.cwd,
            sessionId: input.parent.nativeSessionId,
            nativeSubagentId: input.nativeSubagentId,
          }),
          this.#dependencies.readSessionMessages({
            cwd: input.cwd,
            sessionId: input.parent.nativeSessionId,
          }),
        ]);
        return {
          ok: true,
          value: mapClaudeSubagentSnapshot(
            messages,
            input.parent.nativeSessionId,
            input.nativeSubagentId,
            parentMessages ?? [],
          ),
        };
      } catch {
        return {
          ok: false,
          error: {
            code: "protocolError",
            message: "Claude Code Subagent history is invalid",
            retryable: false,
          },
        };
      }
    },
  };
  readonly #cancelTimeoutMs: number;
  readonly #closeTimeoutMs: number;
  readonly #closeBudgetMs: number;
  readonly #dependencies: ClaudeAdapterDependencies;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #importIndex: ClaudeSessionImportIndex;
  readonly #importScope = new SessionImportScope({
    closedMessage: "Claude Code Adapter is closed",
    unavailableMessage:
      "Claude Code Session discovery failed; check storage access and duplicate Session identities, then retry after closing native clients",
    notFoundMessage: "Claude Code Session is no longer importable",
  });
  readonly #pendingSessions: ClaudePendingSessions;
  readonly #toolOutputLimit: number;
  readonly #continuationQuiescenceMs: number;
  readonly #inspectionCache = new Map<string, HarnessInspection>();
  readonly #inspectionInFlight = new Map<string, Promise<HarnessInspection>>();
  readonly #inspectionTasks = new Set<Promise<HarnessInspection>>();
  readonly #inspectors = new Set<ClaudeModelInspector>();
  readonly #sessions = new Set<ClaudeHarnessSession>();
  readonly #abortController = new AbortController();
  #closePromise: Promise<void> | null = null;
  #latestPlanLimit: ClaudePlanLimitEvent | null = null;
  // Seeded once on cold start (or by the first passive push / explicit account inspection);
  // runtime usage refreshes rely on passive `rate_limit_event` pushes without spawning probes.
  #creditsSeeded = false;
  #accountInspection: Promise<readonly HarnessAccountSnapshot[]> | null = null;
  #accountCreditsSupported = false;
  #quotaGeneration = 0;
  #committedQuotaGeneration = 0;
  #customProviderActive = false;
  #customProviderIdentity: string | null = null;
  #customProviderCredits: AccountCreditsSnapshot | null = null;
  #customProviderBalance: AccountBalanceSnapshot | null = null;
  #customProviderNextRefreshAt = Number.NEGATIVE_INFINITY;
  #customProviderTransientFailures = 0;
  #customProviderRefresh: Promise<void> | null = null;

  constructor(options: ClaudeCodeAdapterOptions = {}, dependencies?: ClaudeAdapterDependencies) {
    const environment = options.environment ?? process.env;
    this.#environment = environment;
    this.#authController = new ClaudeAuthController({
      ...(options.command ? { command: options.command } : {}),
      environment,
      ...(options.authSlotsDir ? { authSlotsDir: options.authSlotsDir } : {}),
      ...(options.authDependencies ? { dependencies: options.authDependencies } : {}),
      onAuthChanged: () => this.#invalidateAuthCaches(),
    });
    this.auth = this.#authController;
    this.#importIndex = new ClaudeSessionImportIndex(environment);
    this.usageStatistics = createClaudeUsageStatistics(environment);
    this.#pendingSessions = new ClaudePendingSessions(environment);
    // An explicit timeout stays authoritative; only the platform default differs. Windows needs the
    // longer budget for `taskkill` alone, so it applies to Session/Transport shutdown and not to
    // transcript reads or inspector waits, which the same value also bounds.
    this.#closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    this.#closeBudgetMs =
      options.closeTimeoutMs ??
      (process.platform === "win32" ? DEFAULT_WINDOWS_CLOSE_TIMEOUT_MS : DEFAULT_CLOSE_TIMEOUT_MS);
    this.#cancelTimeoutMs = options.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.#cancelTimeoutMs) || this.#cancelTimeoutMs <= 0) {
      throw new RangeError("Claude Code cancel timeout must be a positive safe integer");
    }
    this.#toolOutputLimit = options.toolOutputLimit ?? DEFAULT_TOOL_OUTPUT_LIMIT;
    if (!Number.isSafeInteger(this.#toolOutputLimit) || this.#toolOutputLimit <= 0) {
      throw new RangeError("Claude Code Tool output limit must be a positive safe integer");
    }
    this.#continuationQuiescenceMs =
      options.continuationQuiescenceMs ?? DEFAULT_CONTINUATION_QUIESCENCE_MS;
    if (
      !Number.isSafeInteger(this.#continuationQuiescenceMs) ||
      this.#continuationQuiescenceMs <= 0
    ) {
      throw new RangeError("Claude Code continuation quiescence must be a positive safe integer");
    }
    this.#dependencies = dependencies ?? {
      randomUUID,
      bypassPermissionsAvailable: (envOverride) =>
        claudeBypassPermissionsAvailable(envOverride ?? this.#effectiveEnvironment()),
      inspectInstallation: () => {
        resolveClaudeCodeExecutable({
          ...(options.command ? { command: options.command } : {}),
          environment: this.#effectiveEnvironment(),
        });
      },
      probeCustomProviderAccounts: (signal) =>
        probeClaudeCustomProviderAccounts({
          environment: this.#effectiveEnvironment(),
          ...(signal ? { signal } : {}),
        }),
      createInspector: (input) =>
        new ClaudeSdkModelInspector({
          ...input,
          ...(options.command ? { command: options.command } : {}),
          environment: input.environment ?? this.#effectiveEnvironment(),
          closeTimeoutMs: this.#closeTimeoutMs,
        }),
      createTransport: (input) =>
        new ClaudeSdkTransport({
          ...input,
          ...(options.command ? { command: options.command } : {}),
          environment: input.environment ?? this.#effectiveEnvironment(),
          closeTimeoutMs: this.#closeBudgetMs,
          abortTimeoutMs: this.#cancelTimeoutMs,
        }),
      deleteSession: async ({ cwd, sessionId }) =>
        (await loadClaudeSdk()).deleteSession(sessionId, { dir: cwd }),
      forkSession: async ({ checkpointId, cwd, sourceSessionId }) => {
        const forked = await (
          await loadClaudeSdk()
        ).forkSession(sourceSessionId, {
          dir: cwd,
          upToMessageId: checkpointId,
        });
        // An unresolved reference costs only prompt cache, never history, so a failure here
        // must not fail the Fork.
        await remapForkedSessionReferences({
          cwd,
          environment: options.environment ?? process.env,
          sessionId: forked.sessionId,
        }).catch(() => undefined);
        return forked;
      },
      getSessionInfo: async ({ sessionId }) => {
        const info = await (await loadClaudeSdk()).getSessionInfo(sessionId);
        if (!info) return undefined;
        return info.cwd ? { cwd: info.cwd } : {};
      },
      readSessionMessages: async ({ cwd, sessionId }) => {
        const transcript = await readClaudeTranscript({
          cwd,
          environment: options.environment ?? process.env,
          sessionId,
        });
        return transcript;
      },
      readSubagentMessages: async ({ cwd, sessionId, nativeSubagentId }) =>
        (await loadClaudeSdk()).getSubagentMessages(sessionId, nativeSubagentId, { dir: cwd }),
    };
  }

  #effectiveEnvironment(): NodeJS.ProcessEnv {
    return this.#authController.applyRuntimeEnvironment(this.#environment);
  }

  #invalidateAuthCaches(): void {
    this.#inspectionCache.clear();
    this.#inspectionInFlight.clear();
    this.#committedQuotaGeneration = ++this.#quotaGeneration;
    this.#latestPlanLimit = null;
    this.#creditsSeeded = false;
    this.#accountInspection = null;
    this.#accountCreditsSupported = false;
    this.#customProviderActive = false;
    this.#customProviderIdentity = null;
    this.#customProviderCredits = null;
    this.#customProviderBalance = null;
    this.#customProviderTransientFailures = 0;
    this.#customProviderNextRefreshAt = Number.NEGATIVE_INFINITY;
    this.#customProviderRefresh = null;
    for (const session of this.#sessions) {
      session.replacePlanLimit(null);
      session.publishAccountCreditsSupport(false);
    }
  }

  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    if (this.#closePromise) {
      return {
        status: "unavailable",
        error: invalidState("Claude Code Adapter is closing"),
      };
    }
    const cwd = path.resolve(input.cwd ?? process.cwd());
    if (input.refresh) {
      this.#inspectionCache.clear();
      this.#inspectionInFlight.clear();
    } else {
      const cached = this.#inspectionCache.get(cwd);
      if (cached) return cached;
      const current = this.#inspectionInFlight.get(cwd);
      if (current) return current;
    }
    const inspection = this.#inspectModels(cwd).then((result) => {
      if (result.status === "ready" && this.#inspectionInFlight.get(cwd) === inspection) {
        this.#inspectionCache.set(cwd, result);
        for (const session of this.#sessions) session.refitThinking(cwd);
      }
      return result;
    });
    this.#inspectionInFlight.set(cwd, inspection);
    this.#inspectionTasks.add(inspection);
    void inspection.finally(() => {
      this.#inspectionTasks.delete(inspection);
      if (this.#inspectionInFlight.get(cwd) === inspection) {
        this.#inspectionInFlight.delete(cwd);
      }
    });
    return inspection;
  }

  inspectAccounts(): Promise<readonly HarnessAccountSnapshot[]> {
    if (this.#closePromise) return Promise.resolve([]);
    if (this.#accountInspection) return this.#accountInspection;
    this.#accountInspection = this.#readAccounts().finally(() => {
      this.#accountInspection = null;
    });
    return this.#accountInspection;
  }

  async inspectAccount(): Promise<HarnessAccountSnapshot | null> {
    return (await this.inspectAccounts())[0] ?? null;
  }

  #applyCustomProviderAccounts(
    accounts: readonly HarnessAccountSnapshot[],
    generation: number,
  ): boolean {
    if (this.#closePromise || generation < this.#committedQuotaGeneration) return false;
    this.#committedQuotaGeneration = generation;
    const primary = accounts[0] ?? null;
    if (primary) this.#latestPlanLimit = null;
    this.#customProviderCredits = primary?.credits ?? null;
    this.#customProviderBalance = this.#customProviderCredits ? null : (primary?.balance ?? null);
    this.#accountCreditsSupported =
      this.#customProviderCredits !== null || this.#customProviderBalance !== null;
    const inspected = planLimitFromAccountCredits(this.#customProviderCredits);
    for (const session of this.#sessions) {
      if (inspected) {
        session.replacePlanLimit(inspected);
      } else if (this.#latestPlanLimit === null) {
        session.replacePlanLimit(null);
      }
      session.publishAccountCreditsSupport(this.#accountCreditsSupported);
    }
    return true;
  }

  async #probeCustomProviderAccounts(
    signal: AbortSignal,
  ): Promise<ClaudeCustomProviderAccountsProbeResult> {
    if (this.#dependencies.inspectCustomProviderAccounts) {
      try {
        const accounts = await this.#dependencies.inspectCustomProviderAccounts(signal);
        return accounts.length > 0
          ? { status: "ready", accounts }
          : { status: "unconfigured", accounts: [] };
      } catch {
        return { status: "transientError", accounts: [] };
      }
    }
    if (this.#dependencies.probeCustomProviderAccounts) {
      try {
        return await this.#dependencies.probeCustomProviderAccounts(signal);
      } catch {
        return { status: "transientError", accounts: [] };
      }
    }
    return { status: "unconfigured", accounts: [] };
  }

  #recordCustomProviderTransientFailure(generation: number, providerIdentity?: string): void {
    if (this.#closePromise || generation < this.#committedQuotaGeneration) return;
    // Only retain cached credits/balance across transient failures when the
    // configured custom Provider identity has not changed; if the user switched
    // endpoints or keys, revoke the previous account's cache before backing off.
    if (
      providerIdentity !== undefined &&
      this.#customProviderIdentity !== null &&
      providerIdentity !== this.#customProviderIdentity
    ) {
      if (!this.#applyCustomProviderAccounts([], generation)) return;
      this.#customProviderIdentity = providerIdentity;
      this.#customProviderTransientFailures = 0;
    }
    const exponent = Math.min(2, this.#customProviderTransientFailures);
    this.#customProviderTransientFailures = Math.min(3, this.#customProviderTransientFailures + 1);
    const delayMs = Math.min(
      CUSTOM_PROVIDER_REFRESH_INTERVAL_MS,
      CUSTOM_PROVIDER_TRANSIENT_RETRY_MS * 2 ** exponent,
    );
    this.#customProviderNextRefreshAt = Date.now() + delayMs;
  }

  #refreshCustomProvider(): Promise<void> {
    if (this.#closePromise) return Promise.resolve();
    if (this.#accountInspection) return this.#accountInspection.then(() => undefined);
    if (this.#customProviderRefresh) return this.#customProviderRefresh;
    const generation = ++this.#quotaGeneration;
    this.#customProviderRefresh = (async () => {
      if (this.#authController.needsRuntimeEnvironmentLoad()) {
        await this.#authController.ensureRuntimeEnvironmentLoaded();
        if (this.#closePromise) return;
      }
      const result = await this.#probeCustomProviderAccounts(this.#abortController.signal);
      if (this.#closePromise) return;
      if (result.status === "transientError") {
        this.#recordCustomProviderTransientFailure(generation, result.providerIdentity);
        return;
      }
      const committed = this.#applyCustomProviderAccounts(result.accounts, generation);
      if (committed && !this.#closePromise) {
        this.#customProviderIdentity =
          result.status === "ready" ? (result.providerIdentity ?? null) : null;
        this.#customProviderTransientFailures = 0;
        this.#customProviderNextRefreshAt = Date.now() + CUSTOM_PROVIDER_REFRESH_INTERVAL_MS;
      }
    })().finally(() => {
      this.#customProviderRefresh = null;
    });
    return this.#customProviderRefresh;
  }

  async #readAccounts(): Promise<readonly HarnessAccountSnapshot[]> {
    const generation = ++this.#quotaGeneration;
    if (this.#authController.needsRuntimeEnvironmentLoad()) {
      await this.#authController.ensureRuntimeEnvironmentLoaded();
      if (this.#closePromise) return [];
    }
    const customResult = await this.#probeCustomProviderAccounts(this.#abortController.signal);
    if (this.#closePromise) return [];
    if (customResult.status === "ready" && customResult.accounts.length > 0) {
      if (this.#applyCustomProviderAccounts(customResult.accounts, generation)) {
        this.#customProviderActive = true;
        this.#customProviderIdentity = customResult.providerIdentity ?? null;
        this.#creditsSeeded = true;
        this.#customProviderTransientFailures = 0;
        this.#customProviderNextRefreshAt = Date.now() + CUSTOM_PROVIDER_REFRESH_INTERVAL_MS;
      }
      return customResult.accounts;
    }
    if (customResult.status === "transientError") {
      this.#recordCustomProviderTransientFailure(generation, customResult.providerIdentity);
      return [];
    }
    if (customResult.status === "empty") {
      if (generation >= this.#committedQuotaGeneration) {
        this.#committedQuotaGeneration = generation;
        const hadQuota =
          this.#customProviderActive ||
          this.#customProviderCredits !== null ||
          this.#customProviderBalance !== null ||
          this.#latestPlanLimit !== null ||
          this.#accountCreditsSupported;
        this.#customProviderActive = false;
        this.#customProviderIdentity = null;
        this.#customProviderCredits = null;
        this.#customProviderBalance = null;
        this.#customProviderTransientFailures = 0;
        this.#customProviderNextRefreshAt = Number.NEGATIVE_INFINITY;
        this.#latestPlanLimit = null;
        this.#accountCreditsSupported = false;
        if (hadQuota) {
          for (const session of this.#sessions) {
            session.replacePlanLimit(null);
            session.publishAccountCreditsSupport(false);
          }
        }
      }
      this.#creditsSeeded = true;
      return [];
    }
    if (generation >= this.#committedQuotaGeneration) {
      this.#committedQuotaGeneration = generation;
      const hadCustomProvider = this.#customProviderActive || this.#customProviderCredits !== null;
      this.#customProviderActive = false;
      this.#customProviderIdentity = null;
      this.#customProviderCredits = null;
      this.#customProviderBalance = null;
      this.#customProviderTransientFailures = 0;
      this.#customProviderNextRefreshAt = Number.NEGATIVE_INFINITY;
      if (hadCustomProvider && this.#latestPlanLimit === null) {
        for (const session of this.#sessions) {
          session.replacePlanLimit(null);
        }
      }
    }
    let inspector: ClaudeModelInspector | undefined;
    try {
      this.#dependencies.inspectInstallation();
      inspector = this.#dependencies.createInspector({ cwd: process.cwd() });
      this.#inspectors.add(inspector);
      const account = (await inspector.inspectAccount?.()) ?? null;
      // A newer quota push or inspection received during this read takes precedence.
      if (!this.#closePromise && generation >= this.#committedQuotaGeneration) {
        this.#committedQuotaGeneration = generation;
        this.#accountCreditsSupported = account?.credits !== undefined;
        const inspected = planLimitFromAccountCredits(account?.credits);
        if (inspected) {
          const next: ClaudePlanLimitEvent = { ...(this.#latestPlanLimit ?? {}) };
          if (inspected.fiveHour) next.fiveHour = inspected.fiveHour;
          if (inspected.sevenDay) next.sevenDay = inspected.sevenDay;
          if (
            accountCreditsSnapshotSchema.safeParse(projectClaudePlanLimitToCredits(next)).success
          ) {
            this.#latestPlanLimit = next.fiveHour || next.sevenDay ? next : null;
            this.#accountCreditsSupported = true;
          }
        }
        for (const session of this.#sessions) {
          session.publishAccountCreditsSupport(this.#accountCreditsSupported);
          if (this.#latestPlanLimit && inspected) session.publishPlanLimit(this.#latestPlanLimit);
        }
      }
      return account ? [account] : [];
    } catch {
      return [];
    } finally {
      if (inspector) {
        await inspector.close().catch(() => undefined);
        this.#inspectors.delete(inspector);
      }
      if (!this.#closePromise) this.#creditsSeeded = true;
    }
  }

  async #inspectModels(cwd: string): Promise<HarnessInspection> {
    let inspector: ClaudeModelInspector | null = null;
    const startedAt = Date.now();
    let stage = "resolve-executable";
    try {
      if (this.#authController.needsRuntimeEnvironmentLoad()) {
        await this.#authController.ensureRuntimeEnvironmentLoaded();
        if (this.#closePromise) {
          return {
            status: "unavailable",
            error: invalidState("Claude Code Adapter is closing"),
          };
        }
      }
      this.#dependencies.inspectInstallation();
      stage = "startup";
      inspector = this.#dependencies.createInspector({ cwd });
      this.#inspectors.add(inspector);
      stage = "model-catalog";
      const snapshot = await inspector.inspect();
      const permissionModes = snapshot.canSelectPermissionMode
        ? claudePermissionModeCatalogForModels(
            snapshot.models,
            this.#dependencies.bypassPermissionsAvailable(),
          )
        : undefined;
      if (!snapshot.canSelectModel) {
        return {
          status: "unavailable",
          error: {
            code: "unavailable",
            message: "Claude Code did not expose a selectable Model catalog",
            retryable: false,
            stage,
            durationMs: Date.now() - startedAt,
            ...(inspector.stderrTail ? { stderrTail: inspector.stderrTail } : {}),
          },
        };
      }
      const { catalog } = normalizeClaudeModelCatalog(snapshot);
      return {
        status: "ready",
        catalog,
        ...(permissionModes ? { permissionModes } : {}),
        capabilities: {
          configuration: {
            selectModel: true,
            selectThinkingOption: true,
            selectPermissionMode: snapshot.canSelectPermissionMode,
            permissionModeScope: "live",
          },
          history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
          subagents: { observe: true, readTranscript: true },
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const normalized =
        message.startsWith("Claude Code Model") || message.startsWith("Claude SDK context Usage")
          ? ({
              code: "protocolError",
              message: "Claude Code returned an invalid Model catalog",
              retryable: false,
            } satisfies HarnessError)
          : startupFailure(error);
      return {
        status: normalized.code === "notInstalled" ? "notInstalled" : "error",
        error: {
          ...normalized,
          stage,
          durationMs: Date.now() - startedAt,
          ...(inspector?.stderrTail ? { stderrTail: inspector.stderrTail } : {}),
        },
      };
    } finally {
      if (inspector) {
        await inspector.close().catch(() => undefined);
        this.#inspectors.delete(inspector);
      }
    }
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closePromise) {
      return {
        ok: false,
        error: invalidState("Claude Code Adapter is closing"),
      };
    }
    if (input.cwd.length === 0) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Claude Code Adapter requires cwd",
          retryable: false,
        },
      };
    }
    if (
      input.kind === "rollbackLastTurn" &&
      [...this.#sessions].some((session) => session.blocksRollback(input.sourceRef.nativeSessionId))
    ) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Claude Code Session is busy during rollback",
          retryable: true,
        },
      };
    }
    let requestedThinkingOptionId = CLAUDE_DEFAULT_THINKING_OPTION_ID;
    if (
      (input.kind === "create" || input.kind === "rollbackLastTurn" || input.kind === "resume") &&
      input.thinkingOptionId
    ) {
      try {
        requestedThinkingOptionId = parseClaudeThinkingOptionId(input.thinkingOptionId);
      } catch {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Claude Code create Thinking option is invalid",
            retryable: false,
          },
        };
      }
    }
    if (
      (input.kind === "create" || input.kind === "rollbackLastTurn" || input.kind === "resume") &&
      input.model
    ) {
      try {
        claudeModelValue(input.model);
      } catch {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Claude Code create Model Ref is invalid",
            retryable: false,
          },
        };
      }
    }
    const usesUnattendedPermissionModeDefault =
      input.kind === "create" &&
      !input.permissionModeId &&
      input.executionPolicy === "unattended-full-access";
    let requestedPermissionModeId =
      input.kind === "create"
        ? (input.permissionModeId ??
          (usesUnattendedPermissionModeDefault
            ? encodeClaudePermissionModeId("bypassPermissions")
            : CLAUDE_DEFAULT_PERMISSION_MODE_ID))
        : input.kind === "rollbackLastTurn" || input.kind === "resume"
          ? (input.permissionModeId ?? CLAUDE_DEFAULT_PERMISSION_MODE_ID)
          : CLAUDE_DEFAULT_PERMISSION_MODE_ID;
    try {
      decodeClaudePermissionModeId(requestedPermissionModeId);
    } catch {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Claude Code create Permission Mode is invalid",
          retryable: false,
        },
      };
    }
    // Permission prerequisites and the native process must observe the same environment.
    if (this.#authController.needsRuntimeEnvironmentLoad()) {
      await this.#authController.ensureRuntimeEnvironmentLoaded();
      if (this.#closePromise) {
        return {
          ok: false,
          error: invalidState("Claude Code Adapter is closing"),
        };
      }
    }
    const effectiveBase = this.#effectiveEnvironment();
    const environment = input.environment
      ? { ...effectiveBase, ...input.environment }
      : this.#authController.hasRuntimeEnvironmentOverrides()
        ? effectiveBase
        : undefined;
    const bypassPermissionsAvailable = this.#dependencies.bypassPermissionsAvailable(environment);
    if (!bypassPermissionsAvailable && requestedPermissionModeId === "bypassPermissions") {
      // Claude Code exits at startup for this request. An explicit create fails visibly. The
      // unattended default falls back to auto mode and a restored mode to the native default, so
      // those Sessions still open.
      if (input.kind === "create" && !usesUnattendedPermissionModeDefault) {
        return {
          ok: false,
          error: {
            code: "unsupported",
            message: CLAUDE_BYPASS_PERMISSIONS_UNAVAILABLE_MESSAGE,
            retryable: false,
          },
        };
      }
      requestedPermissionModeId = usesUnattendedPermissionModeDefault
        ? encodeClaudePermissionModeId("auto")
        : CLAUDE_DEFAULT_PERMISSION_MODE_ID;
    }
    const cwd = path.resolve(input.cwd);
    if (input.kind === "rollbackLastTurn") {
      for (const source of this.#sessions) {
        const ready = await source.prepareRollback(input.sourceRef.nativeSessionId);
        if (!ready.ok) return ready;
      }
    }
    const nativeRef =
      input.kind === "resume" ? nativeSessionRefSchema.safeParse(input.nativeRef) : null;
    if (nativeRef && (!nativeRef.success || nativeRef.data.harnessId !== this.harnessId)) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Claude Code Adapter cannot resume another Harness's Native Session",
          retryable: false,
        },
      };
    }
    const forked =
      input.kind === "fork" || input.kind === "rollbackLastTurn"
        ? await forkClaudeSession({
            ...(input.kind === "fork"
              ? { kind: "fork" as const, checkpoint: input.checkpoint }
              : {
                  kind: "rollbackLastTurn" as const,
                  pendingSessions: this.#pendingSessions,
                  configuration: {
                    ...(input.model ? { effectiveModel: input.model } : {}),
                    effectiveThinkingOptionId: requestedThinkingOptionId,
                    effectivePermissionModeId: requestedPermissionModeId,
                  },
                }),
            cwd,
            dependencies: this.#dependencies,
            harnessId: this.harnessId,
            sourceRef: input.sourceRef,
          })
        : null;
    if (forked && !forked.ok) return forked;
    const durableRef = forked?.ok
      ? forked.value.nativeRef
      : nativeRef?.success
        ? nativeRef.data
        : undefined;
    let openMode: "create" | "resume" =
      (forked?.ok && forked.value.openMode === "create") || input.kind === "create"
        ? "create"
        : "resume";
    let requestedModel = input.kind !== "fork" ? input.model : undefined;
    if (durableRef && isPendingClaudeSession(durableRef)) {
      try {
        const pending = await this.#pendingSessions.read(durableRef, cwd);
        if (!pending.started) {
          const messages = await this.#dependencies.readSessionMessages({
            cwd,
            sessionId: durableRef.nativeSessionId,
          });
          if (
            (messages?.length ?? 0) > 0 ||
            (input.kind === "resume" && input.knownTurnRefs?.length)
          )
            throw new Error("Pending Session unexpectedly contains history");
          openMode = "create";
        }
        if (pending.configuration.effectiveModel)
          claudeModelValue(pending.configuration.effectiveModel);
        if (pending.configuration.effectiveThinkingOptionId)
          parseClaudeThinkingOptionId(pending.configuration.effectiveThinkingOptionId);
        if (pending.configuration.effectivePermissionModeId)
          decodeClaudePermissionModeId(pending.configuration.effectivePermissionModeId);
        requestedModel = pending.configuration.effectiveModel ?? requestedModel;
        requestedThinkingOptionId =
          pending.configuration.effectiveThinkingOptionId ?? requestedThinkingOptionId;
        requestedPermissionModeId =
          input.kind === "resume" && input.permissionModeId
            ? requestedPermissionModeId
            : (pending.configuration.effectivePermissionModeId ?? requestedPermissionModeId);
        if (!bypassPermissionsAvailable && requestedPermissionModeId === "bypassPermissions") {
          requestedPermissionModeId = CLAUDE_DEFAULT_PERMISSION_MODE_ID;
        }
      } catch {
        return {
          ok: false,
          error: {
            code: "sessionNotFound",
            message: "Claude Code pending Session cannot be recovered",
            retryable: false,
          },
        };
      }
    }
    const sessionId = forked?.ok
      ? forked.value.sessionId
      : nativeRef?.success
        ? nativeRef.data.nativeSessionId
        : this.#dependencies.randomUUID();
    const usageHistory = await this.#readUsageHistory(cwd, sessionId, openMode);
    const session: ClaudeHarnessSession = new ClaudeHarnessSession(
      cwd,
      this.#dependencies,
      this.#closeTimeoutMs,
      () => this.#sessions.delete(session),
      (planLimit) => this.#recordPlanLimit(session, planLimit),
      {
        ...(environment ? { environment } : {}),
        bypassPermissionsAvailable,
        openMode,
        pendingSessions: this.#pendingSessions,
        knownConfiguration:
          input.kind === "rollbackLastTurn" ||
          (input.kind === "resume" && Boolean(input.model || input.thinkingOptionId)) ||
          Boolean(durableRef && isPendingClaudeSession(durableRef)),
        ...(durableRef ? { nativeRef: durableRef } : {}),
        sessionId,
        usageHistory,
        accountCreditsSupported: this.#accountCreditsSupported,
        ...(requestedModel ? { requestedModel } : {}),
        requestedPermissionModeId,
        requestedThinkingOptionId,
        modelCatalog: () => {
          const inspection = this.#inspectionCache.get(cwd);
          return inspection?.status === "ready" ? inspection.catalog : undefined;
        },
        toolOutputLimit: this.#toolOutputLimit,
        cancelTimeoutMs: this.#cancelTimeoutMs,
        closeBudgetMs: this.#closeBudgetMs,
        continuationQuiescenceMs: this.#continuationQuiescenceMs,
      },
    );
    this.#sessions.add(session);
    return { ok: true, value: session };
  }

  /**
   * Every request already in the native transcript, for Host usage metering. A new Session has
   * none; an unreadable transcript is an incomplete history rather than an empty one.
   */
  async #readUsageHistory(
    cwd: string,
    sessionId: string,
    openMode: "create" | "resume",
  ): Promise<{
    requests: HostUsageRequest[];
    complete: boolean;
    lastResponseAtUnix?: number;
    promptCacheTtlSeconds?: ClaudePromptCacheTtlSeconds;
  }> {
    if (openMode === "create") return { requests: [], complete: true };
    try {
      const messages = await this.#dependencies.readSessionMessages({ cwd, sessionId });
      if (messages === null) return { requests: [], complete: false };
      const promptCache = claudePromptCacheFromMessages(messages);
      return {
        ...claudeUsageHistory(messages),
        ...(promptCache.lastResponseAtUnix !== undefined
          ? { lastResponseAtUnix: promptCache.lastResponseAtUnix }
          : {}),
        ...(promptCache.ttlSeconds !== undefined
          ? { promptCacheTtlSeconds: promptCache.ttlSeconds }
          : {}),
      };
    } catch {
      return { requests: [], complete: false };
    }
  }

  /** Account-level plan windows are shared, but only stable native pushes may update them. */
  #recordPlanLimit(
    origin: ClaudeHarnessSession,
    planLimit: ClaudePlanLimitEvent,
  ): { planLimit: ClaudePlanLimitEvent; replace: boolean } | null {
    const next: ClaudePlanLimitEvent = { ...(this.#latestPlanLimit ?? {}) };
    if (planLimit.fiveHour) next.fiveHour = planLimit.fiveHour;
    if (planLimit.sevenDay) next.sevenDay = planLimit.sevenDay;
    try {
      if (!accountCreditsSnapshotSchema.safeParse(projectClaudePlanLimitToCredits(next)).success)
        return null;
    } catch {
      // Optional quota observations must not fault the Session when native timestamps are invalid.
      return null;
    }
    const hadCustomProvider = this.#customProviderActive || this.#customProviderCredits !== null;
    this.#latestPlanLimit = next.fiveHour || next.sevenDay ? next : null;
    if (this.#latestPlanLimit) {
      this.#committedQuotaGeneration = ++this.#quotaGeneration;
      this.#customProviderActive = false;
      this.#customProviderIdentity = null;
      this.#customProviderCredits = null;
      this.#customProviderBalance = null;
      this.#customProviderTransientFailures = 0;
      this.#customProviderNextRefreshAt = Number.NEGATIVE_INFINITY;
      this.#creditsSeeded = true;
      this.#accountCreditsSupported = true;
      for (const session of this.#sessions) {
        if (hadCustomProvider && session !== origin) {
          session.replacePlanLimit(this.#latestPlanLimit);
          session.publishAccountCreditsSupport(true);
        } else {
          session.publishAccountCreditsSupport(true);
          if (session !== origin) session.publishPlanLimit(this.#latestPlanLimit);
        }
      }
    }
    return this.#latestPlanLimit
      ? { planLimit: this.#latestPlanLimit, replace: hadCustomProvider }
      : null;
  }

  credits(): AccountCreditsSnapshot | null {
    return this.#closePromise
      ? null
      : (projectClaudePlanLimitToCredits(this.#latestPlanLimit) ?? this.#customProviderCredits);
  }

  balance(): AccountBalanceSnapshot | null {
    return this.#closePromise || this.credits() !== null ? null : this.#customProviderBalance;
  }

  refreshCredits(): Promise<AccountCreditsSnapshot | null> {
    if (this.#closePromise) return Promise.resolve(null);
    if (this.#latestPlanLimit) return Promise.resolve(this.credits());
    if (this.#customProviderActive) {
      if (
        !this.#customProviderRefresh &&
        !this.#accountInspection &&
        Date.now() < this.#customProviderNextRefreshAt
      ) {
        return Promise.resolve(this.credits());
      }
      return this.#refreshCustomProvider().then(() => (this.#closePromise ? null : this.credits()));
    }
    if (this.#creditsSeeded) return Promise.resolve(this.credits());
    if (!this.#accountInspection && Date.now() < this.#customProviderNextRefreshAt) {
      return Promise.resolve(this.credits());
    }
    return this.inspectAccounts().then(() => (this.#closePromise ? null : this.credits()));
  }

  refreshBalance(): Promise<AccountBalanceSnapshot | null> {
    if (this.#closePromise || this.credits() !== null) return Promise.resolve(null);
    return this.refreshCredits().then(() => (this.#closePromise ? null : this.balance()));
  }

  close(): Promise<void> {
    if (!this.#closePromise) {
      this.#abortController.abort();
      this.#committedQuotaGeneration = ++this.#quotaGeneration;
      this.#creditsSeeded = false;
      this.#customProviderActive = false;
      this.#customProviderIdentity = null;
      this.#customProviderCredits = null;
      this.#customProviderBalance = null;
      this.#customProviderTransientFailures = 0;
      this.#customProviderNextRefreshAt = Number.NEGATIVE_INFINITY;
      this.#inspectionCache.clear();
      this.#closePromise = Promise.all([
        Promise.resolve(this.auth.dispose?.()).catch(() => undefined),
        this.#importScope.close(),
        ...[...this.#inspectors].map((inspector) => inspector.close()),
        ...[...this.#sessions].map((session) => session.close()),
        ...this.#inspectionTasks,
      ]).then(() => undefined);
    }
    return this.#closePromise;
  }
}
