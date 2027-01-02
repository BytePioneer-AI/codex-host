import fs from "node:fs";
import path from "node:path";

import type { Session } from "@opencode-ai/sdk/v2";
import type {
  HarnessError,
  HarnessSessionState,
  HostItemOutcome,
  HostToolOutput,
  TurnOutcome,
} from "@codexhost/harness-adapter";
import {
  catalogModelForRef,
  type HarnessPermissionModeId,
  type HarnessThinkingOptionId,
} from "@codexhost/shared-contracts";

import { openCodeNativeSessionRef, type OpenCodeExecutionPolicy } from "./history.js";
import {
  encodeOpenCodeModelRef,
  encodeOpenCodeVariant,
  type OpenCodeModelCatalogSnapshot,
  type OpenCodeNativeModelRef,
} from "./model-catalog.js";
import { OPENCODE_DEFAULT_PERMISSION_MODE_ID } from "./permission-modes.js";
import { OpenCodeTransportError } from "./protocol.js";

export function invalidState(message: string): HarnessError {
  return { code: "invalidState", message, retryable: false };
}

export function unsupported(message: string): HarnessError {
  return { code: "unsupported", message, retryable: false };
}

export function normalizeError(error: unknown, fallback: HarnessError["code"]): HarnessError {
  if (error instanceof OpenCodeTransportError) {
    return {
      code: error.code,
      message: error.message,
      retryable:
        error.code === "unavailable" ||
        error.code === "processExited" ||
        error.code === "authenticationRequired",
    };
  }
  const text = error instanceof Error ? error.message : String(error);
  const lower = text.toLowerCase();
  if (lower.includes("sessionbusy") || lower.includes("session busy")) {
    return { code: "sessionBusy", message: text, retryable: true };
  }
  if (lower.includes("not found")) {
    return { code: "sessionNotFound", message: text, retryable: false };
  }
  return {
    code: fallback,
    message: text,
    retryable: fallback === "unavailable" || fallback === "nativeFailure",
  };
}

export function sameCwd(left: string, right: string): boolean {
  const canonical = (value: string): string => {
    try {
      return fs.realpathSync.native(value);
    } catch {
      return path.resolve(value);
    }
  };
  return canonical(left) === canonical(right);
}

export function sessionState(
  session: Session,
  { catalog: modelCatalog, index }: OpenCodeModelCatalogSnapshot,
  model?: OpenCodeNativeModelRef,
  variant?: string,
  executionPolicy: OpenCodeExecutionPolicy = "default",
  permissionModeId: HarnessPermissionModeId = OPENCODE_DEFAULT_PERMISSION_MODE_ID,
): HarnessSessionState {
  const effectiveModel = model ? encodeOpenCodeModelRef(model, index) : undefined;
  const modelEntry = catalogModelForRef(modelCatalog, effectiveModel);
  const availableThinkingOptions = modelEntry?.supportedThinkingOptionIds
    ?.map((id) => modelCatalog.thinkingOptions.find((option) => option.id === id))
    .filter((option): option is (typeof modelCatalog.thinkingOptions)[number] => Boolean(option));
  let effectiveThinkingOptionId: HarnessThinkingOptionId | undefined;
  if (availableThinkingOptions?.length) {
    try {
      const candidate = encodeOpenCodeVariant(variant);
      if (availableThinkingOptions.some((option) => option.id === candidate)) {
        effectiveThinkingOptionId = candidate;
      }
    } catch {
      effectiveThinkingOptionId = undefined;
    }
  }
  return {
    nativeRef: openCodeNativeSessionRef(session, executionPolicy),
    ...(effectiveModel ? { effectiveModel } : {}),
    ...(modelEntry?.resolvedModelLabel
      ? { resolvedModelLabel: modelEntry.resolvedModelLabel }
      : {}),
    ...(availableThinkingOptions?.length
      ? {
          availableThinkingOptions,
          ...(effectiveThinkingOptionId ? { effectiveThinkingOptionId } : {}),
        }
      : {}),
    effectivePermissionModeId: permissionModeId,
  };
}

export function boundedOutput(text: string, limit: number): HostToolOutput | undefined {
  if (!text) return undefined;
  const truncated = text.length > limit;
  return {
    content: [{ type: "text", text: truncated ? text.slice(0, limit) : text }],
    ...(truncated ? { truncated: true } : {}),
  };
}

export function itemOutcomeForTurn(outcome: TurnOutcome): HostItemOutcome {
  if (outcome.status === "failed") return { status: "failed", error: outcome.error };
  if (outcome.status === "cancelled") {
    return { status: "cancelled", ...(outcome.reason ? { reason: outcome.reason } : {}) };
  }
  return { status: "succeeded" };
}
