import type {
  HarnessError,
  HarnessErrorCode,
  HarnessModel,
  HarnessModelCatalog,
  HarnessModelRef,
  HarnessPermissionModeCatalog,
  HarnessSessionCapabilities,
  HarnessThinkingOption,
  HostApprovalAction,
  HostUsage,
} from "@codexhost/harness-adapter";
import {
  harnessIdSchema,
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  type HarnessId,
  type JsonValue,
} from "@codexhost/shared-contracts";

import { MspRpcError } from "./msp-client.js";

export const MUSE_HARNESS_ID: HarnessId = harnessIdSchema.parse("muse");
export const MUSE_PROVIDER_ENV = "CODEXHOST_MUSE_PROVIDER";
export const MUSE_CLIENT_INFO = {
  name: "codexhost",
  title: "CodexHost",
  version: "0.53.0",
} as const;

export const MUSE_REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;

export const MUSE_THINKING_OPTIONS: HarnessThinkingOption[] = MUSE_REASONING_EFFORTS.map(
  (effort) => ({
    id: harnessThinkingOptionIdSchema.parse(effort),
    label: effort.charAt(0).toUpperCase() + effort.slice(1),
  }),
);

export const MUSE_PERMISSION_MODES: HarnessPermissionModeCatalog = {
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

export const MUSE_SESSION_CAPABILITIES: HarnessSessionCapabilities = {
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

export interface MspModelCatalogEntry {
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

export interface MspModelListResult {
  models?: MspModelCatalogEntry[];
}

export interface MspSessionPayload {
  sessionId: string;
  providerId: string | null;
  modelId: string | null;
  approvalMode?: { mode?: string } | null;
  title?: string;
  name?: string;
}

export interface MspItemPayload {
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

export interface MspTokenUsagePayload {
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

export interface MspApprovalRequestPayload {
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

export interface MspUserInputRequestPayload {
  userInputId: string;
  questions: Array<{
    id: string;
    header?: string;
    question: string;
    selection?: { kind?: string } | string;
    options?: Array<{ label: string; description?: string }>;
  }>;
}

export function mapMspErrorToCode(error: unknown): { code: HarnessErrorCode; retryable: boolean } {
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

export function toHarnessError(error: unknown, stderrTail?: string, stage?: string): HarnessError {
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

export function buildModelCatalog(result: MspModelListResult | undefined): HarnessModelCatalog {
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

export function toHostApprovalEffect(
  decision: string,
  scope?: string,
): HostApprovalAction["effect"] {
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

export function toHostUsage(payload: MspTokenUsagePayload | undefined): HostUsage | null {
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

export function safeJsonValue(value: unknown): JsonValue {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return String(value);
  }
}
