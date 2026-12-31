import fs from "node:fs";
import path from "node:path";
import type { ModelInfo, PermissionRuleset, SessionInfo } from "@opencode/client";
import {
  parseHostUsage,
  type HarnessError,
  type HarnessExecutionPolicy,
  type HarnessSessionState,
} from "@codexhost/harness-adapter";
import {
  catalogModelForRef,
  harnessPermissionModeIdSchema,
  harnessIdSchema,
  nativeSessionRefSchema,
  harnessModelCatalogSchema,
  type HarnessModelCatalog,
  type HarnessThinkingOptionId,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";
import { decodeOpenCodePermissionModeId } from "../permission-modes.js";
import {
  type OpenCodeModelCatalogSnapshot,
  encodeOpenCodeModelRef,
  encodeOpenCodeVariant,
  openCodeModelIndex,
  tryEncodeOpenCodeVariant,
} from "../model-catalog.js";

export const harnessId = harnessIdSchema.parse("opencode");

export class V2RequestError extends Error {
  constructor(
    message: string,
    readonly code: HarnessError["code"] = "invalidRequest",
  ) {
    super(message);
    this.name = "V2RequestError";
  }
}

export function failure(
  message: string,
  code: HarnessError["code"] = "nativeFailure",
): HarnessError {
  return {
    code,
    message,
    retryable: ["nativeFailure", "unavailable", "sessionBusy"].includes(code),
  };
}
export function errorResult(error: unknown) {
  return {
    ok: false as const,
    error: failure(
      error instanceof Error ? error.message : String(error),
      error instanceof V2RequestError ? error.code : "nativeFailure",
    ),
  };
}
export function sameDirectory(left: string, right: string) {
  const canonical = (value: string) => {
    try {
      return fs.realpathSync(value);
    } catch {
      return path.resolve(value);
    }
  };
  return canonical(left) === canonical(right);
}
export function v2Ref(
  session: SessionInfo,
  executionPolicy: HarnessExecutionPolicy,
): NativeSessionRef {
  return nativeSessionRefSchema.parse({
    harnessId,
    nativeSessionId: session.id,
    formatVersion: 1,
    locator: { protocol: 2, directory: session.location.directory, executionPolicy },
  });
}
export function v2Locator(ref: NativeSessionRef): {
  directory: string;
  executionPolicy: HarnessExecutionPolicy;
} {
  nativeSessionRefSchema.parse(ref);
  const locator = ref.locator;
  if (
    ref.harnessId !== harnessId ||
    !locator ||
    typeof locator !== "object" ||
    Array.isArray(locator) ||
    locator.protocol !== 2 ||
    typeof locator.directory !== "string" ||
    !locator.directory ||
    (locator.executionPolicy !== "default" && locator.executionPolicy !== "unattended-full-access")
  ) {
    throw new Error(
      "This Session requires an OpenCode v2 Native Ref; v1 histories are not migrated by codexhost",
    );
  }
  return { directory: locator.directory, executionPolicy: locator.executionPolicy };
}
export interface V2ModelCatalog extends OpenCodeModelCatalogSnapshot {
  contextWindow(providerID: string, modelID: string): number | undefined;
}

export function v2Catalog(models: ModelInfo[], defaultModel: ModelInfo | null): V2ModelCatalog {
  // Historical requests can use a model that is no longer selectable.
  const key = (providerID: string, id: string) => JSON.stringify([providerID, id]);
  const windows = new Map<string, number>();
  for (const { providerID, id, limit } of models) {
    if (Number.isSafeInteger(limit?.context) && limit.context > 0)
      windows.set(key(providerID, id), limit.context);
  }
  const enabled = models.filter((model) => model.enabled);
  const variants = [...new Set(enabled.flatMap((model) => model.variants.map((v) => v.id)))].sort();
  const identity = (model: ModelInfo) => ({ providerID: model.providerID, modelID: model.id });
  const index = openCodeModelIndex(enabled.map(identity));
  const ref = (model: ModelInfo) => index.encode(identity(model));
  const defaultVariantId = encodeOpenCodeVariant(undefined);
  return {
    contextWindow: (providerID, id) => windows.get(key(providerID, id)),
    catalog: harnessModelCatalogSchema.parse({
      models: enabled.map((model) => ({
        ref: ref(model),
        label: `${model.providerID} / ${model.name}`,
        resolvedModelLabel: `${model.providerID}/${model.id}`,
        supportedThinkingOptionIds: [
          defaultVariantId,
          ...[...new Set(model.variants.map((v) => v.id))].flatMap((v) => {
            const id = tryEncodeOpenCodeVariant(v);
            return id ? [id] : [];
          }),
        ],
      })),
      ...(defaultModel && enabled.some((m) => ref(m).id === ref(defaultModel).id)
        ? { defaultModel: ref(defaultModel) }
        : {}),
      thinkingOptions: [
        { id: defaultVariantId, label: "Default" },
        ...variants.flatMap((v) => {
          const id = tryEncodeOpenCodeVariant(v);
          return id ? [{ id, label: v }] : [];
        }),
      ],
      defaultThinkingOptionId: defaultVariantId,
    }),
    index,
  };
}
export function v2Permissions(
  current: PermissionRuleset = [],
  mode: Parameters<typeof decodeOpenCodePermissionModeId>[0],
): PermissionRuleset {
  const selected = decodeOpenCodePermissionModeId(mode);
  const rules = current.filter(
    (rule) =>
      !(rule.action === "*" && rule.resource === "*" && ["allow", "ask"].includes(rule.effect)),
  );
  return selected === "default"
    ? rules
    : [...rules, { action: "*", resource: "*", effect: selected }];
}
export function v2State(
  session: SessionInfo,
  { catalog, index }: OpenCodeModelCatalogSnapshot,
  policy: HarnessExecutionPolicy,
): HarnessSessionState {
  const model = session.model
    ? encodeOpenCodeModelRef(
        { providerID: session.model.providerID, modelID: session.model.id },
        index,
      )
    : undefined;
  const entry = catalogModelForRef(catalog, model);
  const mode = session.permissions?.findLast(
    (rule) => rule.action === "*" && rule.resource === "*",
  );
  const effectiveThinkingOptionId = entry
    ? effectiveV2Variant(session.model?.variant, entry)
    : undefined;
  return {
    nativeRef: v2Ref(session, policy),
    ...(model ? { effectiveModel: model } : {}),
    ...(entry
      ? {
          resolvedModelLabel: entry.resolvedModelLabel ?? entry.label,
          availableThinkingOptions: catalog.thinkingOptions.filter((v) =>
            entry.supportedThinkingOptionIds?.includes(v.id),
          ),
          ...(effectiveThinkingOptionId ? { effectiveThinkingOptionId } : {}),
        }
      : {}),
    effectivePermissionModeId: decodeMode(mode?.effect),
  };
}
/**
 * OpenCode v2 reads its default variant back as the string "default"; it is
 * the catalog's Default option unless the model names a variant "default".
 */
export function effectiveV2Variant(
  variant: string | undefined,
  entry: HarnessModelCatalog["models"][number],
): HarnessThinkingOptionId | undefined {
  let id: HarnessThinkingOptionId;
  try {
    id = encodeOpenCodeVariant(variant);
  } catch {
    return undefined;
  }
  if (entry.supportedThinkingOptionIds?.includes(id)) return id;
  if (variant === "default") {
    const fallback = encodeOpenCodeVariant(undefined);
    return entry.supportedThinkingOptionIds?.includes(fallback) ? fallback : undefined;
  }
  return undefined;
}
function decodeMode(effect?: string) {
  return effect === "allow" || effect === "ask"
    ? harnessPermissionModeIdSchema.parse(effect)
    : harnessPermissionModeIdSchema.parse("default");
}

export function v2Usage(session: SessionInfo) {
  const tokens = session.tokens;
  // Validate the native counters before adding them. Like v2UsageRequest, publish input
  // including cache and output including reasoning, so the generic meter can split them.
  const native = parseHostUsage({
    inputTokens: tokens.input,
    outputTokens: tokens.output,
    reasoningOutputTokens: tokens.reasoning,
    cachedInputTokens: tokens.cache.read,
    cacheWriteInputTokens: tokens.cache.write,
    totalCostUsd: session.cost,
  });
  const inputTokens = tokens.input + tokens.cache.read + tokens.cache.write;
  const outputTokens = tokens.output + tokens.reasoning;
  const totalTokens = inputTokens + outputTokens;
  return parseHostUsage({
    ...native,
    // An unrepresentable derived count must not invalidate otherwise reliable usage.
    inputTokens: Number.isSafeInteger(inputTokens) ? inputTokens : undefined,
    outputTokens: Number.isSafeInteger(outputTokens) ? outputTokens : undefined,
    totalTokens: Number.isSafeInteger(totalTokens) ? totalTokens : undefined,
  });
}
