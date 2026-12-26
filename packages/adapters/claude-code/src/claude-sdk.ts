import type * as ClaudeAgentSdk from "@anthropic-ai/claude-agent-sdk";
import type { HostUsageRequest, OpenSessionInput } from "@codexhost/harness-adapter";
import type {
  HarnessModelCatalog,
  HarnessModelRef,
  HarnessPermissionModeId,
  HarnessThinkingOptionId,
  NativeSessionRef,
} from "@codexhost/shared-contracts";
import type { ClaudePromptCacheTtlSeconds } from "./claude-prompt-cache.js";
import type { ClaudePendingSessions } from "./pending-session.js";
import type { ClaudeAdapterDependencies } from "./transport.js";

/** Session constructor configuration shared by `ClaudeCodeAdapter` and `ClaudeHarnessSession`. */
export interface ClaudeHarnessSessionOptions {
  environment?: NodeJS.ProcessEnv | undefined;
  additionalDirectories?: readonly string[] | undefined;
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
}

let sdk: Promise<typeof ClaudeAgentSdk> | undefined;

export function loadClaudeSdk() {
  return (sdk ??= import("@anthropic-ai/claude-agent-sdk"));
}

/** Extract non-empty `additionalDirectories` from create/resume session inputs. */
export function extractAdditionalDirectories(input: OpenSessionInput): string[] | undefined {
  return (input.kind === "create" || input.kind === "resume") && input.additionalDirectories?.length
    ? [...input.additionalDirectories]
    : undefined;
}

/** Bind session-scoped `environment` and `additionalDirectories` onto the transport factory. */
export function bindSessionTransport(
  createTransport: ClaudeAdapterDependencies["createTransport"],
  environment: NodeJS.ProcessEnv | undefined,
  additionalDirectories: readonly string[] | undefined,
): ClaudeAdapterDependencies["createTransport"] {
  if (!environment && !additionalDirectories?.length) return createTransport;
  const extras = additionalDirectories?.length ? [...additionalDirectories] : undefined;
  return (input) =>
    createTransport({
      ...input,
      ...(environment ? { environment } : {}),
      ...(extras ? { additionalDirectories: extras } : {}),
    });
}

/** Core Claude Agent SDK query options shared across create/resume session openings. */
export function buildClaudeQueryCoreOptions(input: {
  cwd: string;
  additionalDirectories?: readonly string[] | undefined;
  openMode: "create" | "resume";
  sessionId: string;
  model?: string | undefined;
  thinkingEnabled: boolean;
}) {
  return {
    cwd: input.cwd,
    ...(input.additionalDirectories?.length
      ? { additionalDirectories: [...input.additionalDirectories] }
      : {}),
    ...(input.openMode === "resume" ? { resume: input.sessionId } : { sessionId: input.sessionId }),
    ...(input.model ? { model: input.model } : {}),
    thinking: input.thinkingEnabled
      ? ({ type: "adaptive", display: "summarized" } as const)
      : ({ type: "disabled" } as const),
  };
}
