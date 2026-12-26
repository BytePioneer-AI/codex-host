import {
  catalogModelForRef,
  harnessModelRefSchema,
  harnessPermissionModeCatalogSchema,
  type HarnessModel,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessThinkingOptionId,
} from "@codexhost/shared-contracts";
import type { HarnessSessionCapabilities } from "@codexhost/harness-adapter";
import type { CursorSessionInfo, CursorNativeModel } from "./transport.js";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { cursorThinking, cursorThinkingState } from "./thinking.js";
import {
  decodePercentUtf8,
  decodeStrictBase64UrlUtf8,
  encodeCursorThinkingOptionId,
  encodePercentUtf8,
  isEscapedModelUnreservedByte,
} from "./thinking-codec.js";
import { cursorForkAvailable } from "./fork-support.js";

const LEGACY_CURSOR_MODEL_PREFIX = "cursor.";
const ESCAPED_CURSOR_MODEL_PREFIX = "cursor-native:";
const RESERVED_TIER_SUFFIX = /~(fast|ultrafast)$/u;

export const CURSOR_CAPABILITIES: HarnessSessionCapabilities = {
  configuration: {
    selectModel: true,
    selectThinkingOption: false,
    selectPermissionMode: true,
    permissionModeScope: "live",
  },
  history: {
    fork: cursorForkAvailable(),
    forkAcrossCwd: false,
    rollbackLastTurn: cursorForkAvailable(),
  },
  subagents: { observe: true, readTranscript: false },
};
export const CURSOR_MODES = harnessPermissionModeCatalogSchema.parse({
  defaultModeId: "agent",
  modes: [
    {
      id: "agent",
      label: "Agent",
      description: "Native agent mode with Cursor tool approvals",
      localizations: {
        es: {
          description:
            "Ejecuta tareas y puede modificar archivos y ejecutar comandos; las acciones que requieren aprobación seguirán pidiendo confirmación.",
        },
        "zh-CN": { description: "执行任务，可修改文件和运行命令；需要审批的操作仍会请求确认。" },
      },
    },
    {
      id: "plan",
      label: "Plan",
      description: "Native read-only planning mode",
      localizations: {
        es: {
          label: "Modo de planificación",
          description:
            "Analiza el código en modo de solo lectura y elabora un plan de implementación sin modificar archivos del proyecto.",
        },
        "zh-CN": { label: "规划模式", description: "只读分析代码并制定实施计划，不修改项目文件。" },
      },
    },
    {
      id: "ask",
      label: "Ask",
      description: "Native read-only question mode",
      localizations: {
        es: {
          label: "Preguntar",
          description:
            "Consulta el código en modo de solo lectura y responde preguntas sin modificar archivos del proyecto.",
        },
        "zh-CN": { label: "询问", description: "只读查看代码并回答问题，不修改项目文件。" },
      },
    },
  ],
});

function needsEscapedCursorModelId(nativeId: string): boolean {
  return (
    nativeId.length === 0 ||
    nativeId.startsWith(LEGACY_CURSOR_MODEL_PREFIX) ||
    nativeId.startsWith(ESCAPED_CURSOR_MODEL_PREFIX) ||
    RESERVED_TIER_SUFFIX.test(nativeId) ||
    /\p{Cc}/u.test(nativeId)
  );
}

function encodeCursorModelId(nativeId: string): string {
  if (!needsEscapedCursorModelId(nativeId)) return nativeId;
  const encoded = encodePercentUtf8(nativeId, isEscapedModelUnreservedByte);
  if (encoded === undefined) throw new Error("Cursor model identifier is not valid UTF-8");
  return `${ESCAPED_CURSOR_MODEL_PREFIX}${encoded}`;
}

function decodeEscapedCursorModelId(id: string): string | undefined {
  if (!id.startsWith(ESCAPED_CURSOR_MODEL_PREFIX)) return undefined;
  const decoded = decodePercentUtf8(
    id.slice(ESCAPED_CURSOR_MODEL_PREFIX.length),
    isEscapedModelUnreservedByte,
  );
  if (decoded === undefined || !needsEscapedCursorModelId(decoded)) return undefined;
  return encodeCursorModelId(decoded) === id ? decoded : undefined;
}

function decodeCursorModelIdToNative(id: string): string | undefined {
  if (id.startsWith(ESCAPED_CURSOR_MODEL_PREFIX)) return decodeEscapedCursorModelId(id);
  if (
    id.length === 0 ||
    id.startsWith(LEGACY_CURSOR_MODEL_PREFIX) ||
    RESERVED_TIER_SUFFIX.test(id) ||
    /\p{Cc}/u.test(id)
  )
    return undefined;
  return id;
}

/**
 * Construct a Cursor Host Model Ref from an opaque native `model.value`.
 * Ordinary native values are exposed verbatim; values colliding with reserved
 * tier suffixes (`~fast`, `~ultrafast`), the legacy `cursor.` namespace, the
 * escape prefix itself, or control characters use a reversible `cursor-native:` escape.
 */
export function cursorModelRef(nativeId: string, serviceTier?: "priority"): HarnessModelRef {
  return harnessModelRefSchema.parse({
    id: encodeCursorModelId(nativeId),
    ...(serviceTier ? { serviceTier } : {}),
  });
}

export function cursorModels(info: CursorSessionInfo) {
  const option = info.configOptions?.find((option) => option.id === "model");
  if (!option || option.type !== "select")
    throw new Error("Cursor returned no model configuration");
  const models = option.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options));
  return { models, current: option.currentValue };
}

export function isCursorFastOption(option: SessionConfigOption): boolean {
  if (option.id !== "fast" || option.category !== "model_config" || option.type !== "select")
    return false;
  const values = option.options.flatMap((entry) =>
    "value" in entry ? [entry.value] : entry.options.map(({ value }) => value),
  );
  return values.includes("true") && values.includes("false");
}

function modelConfigOptions(
  info: CursorSessionInfo,
  nativeModel: string,
  currentModel: string,
): SessionConfigOption[] | undefined {
  return nativeModel === currentModel
    ? (info.configOptions ?? undefined)
    : info.nativeModels?.find((entry) => entry.value === nativeModel)?.configOptions;
}

export function cursorCatalog(info: CursorSessionInfo): HarnessModelCatalog {
  const native = cursorModels(info);
  const thinking = new Map<
    string,
    { id: ReturnType<typeof cursorThinking>[number]["id"]; label: string }
  >();
  const models = native.models.map((model) => {
    const config = modelConfigOptions(info, model.value, native.current);
    const options = cursorThinking(config);
    for (const { id, label } of options) thinking.set(id, { id, label });
    const fast = config?.find(isCursorFastOption);
    return {
      ref: cursorModelRef(model.value),
      ...(fast ? { fastModel: cursorModelRef(model.value, "priority") } : {}),
      label: model.name,
      supportedThinkingOptionIds: options.map(({ id }) => id),
    };
  });
  if (!models.length) throw new Error("Cursor returned no model catalog");
  const current = cursorThinkingState(info).effectiveThinkingOptionId;
  return {
    models,
    defaultModel: cursorConfiguredModelRef(native.current, info.configOptions),
    thinkingOptions: [...thinking.values()],
    ...(current ? { defaultThinkingOptionId: current } : {}),
  };
}

export function cursorNativeModel(info: CursorSessionInfo, ref: string): string {
  const native = cursorModels(info).models.find((model) => cursorModelRef(model.value).id === ref);
  if (!native) throw new Error("Model is not in this Cursor session's native catalog");
  return native.value;
}

/** Validate the private extension at its boundary; retain only select configuration. */
export function parseCursorNativeModels(input: Record<string, unknown>): CursorNativeModel[] {
  if (!Array.isArray(input.models))
    throw new Error("Cursor returned no parameterized model catalog");
  return input.models.map((model: unknown) => {
    if (
      typeof model !== "object" ||
      model === null ||
      !("value" in model) ||
      !("name" in model) ||
      !("configOptions" in model) ||
      typeof model.value !== "string" ||
      typeof model.name !== "string" ||
      !Array.isArray(model.configOptions)
    )
      throw new Error("Invalid Cursor model metadata");
    return {
      value: model.value,
      name: model.name,
      configOptions: model.configOptions.map((option: unknown) => {
        if (
          typeof option !== "object" ||
          option === null ||
          !("id" in option) ||
          !("name" in option) ||
          !("type" in option) ||
          !("currentValue" in option) ||
          !("options" in option) ||
          typeof option.id !== "string" ||
          typeof option.name !== "string" ||
          option.type !== "select" ||
          typeof option.currentValue !== "string" ||
          !Array.isArray(option.options)
        )
          throw new Error("Invalid Cursor parameter metadata");
        const entries = option.options.map((entry: unknown) => {
          if (
            typeof entry !== "object" ||
            entry === null ||
            !("value" in entry) ||
            !("name" in entry) ||
            typeof entry.value !== "string" ||
            typeof entry.name !== "string"
          )
            throw new Error("Invalid Cursor parameter choice");
          return { value: entry.value, name: entry.name };
        });
        return {
          id: option.id,
          name: option.name,
          type: "select" as const,
          currentValue: option.currentValue,
          options: entries,
          ...("category" in option && typeof option.category === "string"
            ? { category: option.category }
            : {}),
        };
      }),
    };
  });
}

function decodeLegacyCursorModelRefId(id: string): string | undefined {
  if (!id.startsWith(LEGACY_CURSOR_MODEL_PREFIX)) return undefined;
  return decodeStrictBase64UrlUtf8(id.slice(LEGACY_CURSOR_MODEL_PREFIX.length));
}

function parseCursorParameters(raw: string): Array<[string, string]> | undefined {
  const parameters: Array<[string, string]> = [];
  for (const parameter of raw ? raw.split(",") : []) {
    const pair = parameter.split("=");
    const [id, value] = pair;
    if (pair.length !== 2 || !id || value === undefined || parameters.some(([key]) => key === id))
      return undefined;
    parameters.push([id, value]);
  }
  return parameters;
}

function parseLegacyBracketedModel(
  decoded: string,
): { baseModel: string; parameters: Array<[string, string]> } | undefined {
  if (!decoded.includes("[") && !decoded.includes("]")) return undefined;
  const match = /^([^\[\]]+)\[([^\[\]]*)\]$/u.exec(decoded);
  if (!match?.[1]) return undefined;
  const parameters = parseCursorParameters(match[2] ?? "");
  if (!parameters) return undefined;
  return { baseModel: match[1], parameters };
}

function findUniqueCatalogEntryByNativeId(
  catalog: HarnessModelCatalog,
  nativeId: string,
): HarnessModel | undefined {
  const matches = catalog.models.filter(
    (entry) => decodeCursorModelIdToNative(entry.ref.id) === nativeId,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/** Map a stored Cursor Model Ref (including legacy Base64URL and parameterized forms) to the matching catalog entry. */
export function normalizeStoredCursorModelRef(
  ref: HarnessModelRef,
  catalog: HarnessModelCatalog,
): HarnessModelRef | undefined {
  if (catalogModelForRef(catalog, ref)) return ref;
  if (ref.serviceTier) return undefined;
  const decoded = decodeLegacyCursorModelRefId(ref.id);
  if (decoded === undefined) return undefined;
  const exact = findUniqueCatalogEntryByNativeId(catalog, decoded);
  if (exact) return exact.ref;
  const bracketed = parseLegacyBracketedModel(decoded);
  if (!bracketed) return undefined;
  const fastValue = bracketed.parameters.find(([id]) => id === "fast")?.[1];
  if (fastValue !== undefined && fastValue !== "true" && fastValue !== "false") return undefined;
  const entry = findUniqueCatalogEntryByNativeId(catalog, bracketed.baseModel);
  if (!entry) return undefined;
  const targetRef = fastValue === "true" ? entry.fastModel : entry.ref;
  if (!targetRef) return undefined;
  const thinkingEntries = bracketed.parameters.filter(([id]) => id !== "fast" && id !== "context");
  if (thinkingEntries.length && !recoverStoredCursorThinkingOption(ref, entry)) {
    return undefined;
  }
  return targetRef;
}

/**
 * Recover a canonical Thinking option ID from a legacy parameterized Cursor Model Ref
 * (such as `alpha[thinking=true,context=1m,effort=low]` or `auto-smart[optimize_for=cost]`).
 */
export function recoverStoredCursorThinkingOption(
  stored: HarnessModelRef,
  model: HarnessModel,
): HarnessThinkingOptionId | undefined {
  if (stored.serviceTier) return undefined;
  const supported = model.supportedThinkingOptionIds;
  if (!supported?.length) return undefined;
  const decoded = decodeLegacyCursorModelRefId(stored.id);
  if (decoded === undefined) return undefined;
  const targetNative = decodeCursorModelIdToNative(model.ref.id);
  if (targetNative === undefined || decoded === targetNative) return undefined;
  const bracketed = parseLegacyBracketedModel(decoded);
  if (!bracketed || bracketed.baseModel !== targetNative) return undefined;
  const fastValue = bracketed.parameters.find(([id]) => id === "fast")?.[1];
  if (fastValue !== undefined && fastValue !== "true" && fastValue !== "false") return undefined;
  const thinkingEntries = bracketed.parameters.filter(([id]) => id !== "fast" && id !== "context");
  if (!thinkingEntries.length) return undefined;
  const canonical = encodeCursorThinkingOptionId(thinkingEntries);
  if (!canonical) return undefined;
  return supported.includes(canonical) ? canonical : undefined;
}

export interface CursorModelSelectionPlan {
  nativeModel: string;
  /** Set for standard and unparameterized legacy refs; undefined for explicit legacy bracketed selections. */
  expectedServiceTier?: "normal" | "priority";
  selections: Array<[string, string]>;
}

function buildStandardSelectionPlan(
  info: CursorSessionInfo,
  nativeModel: string,
  currentModel: string,
  serviceTier: "priority" | undefined,
): CursorModelSelectionPlan {
  const config = modelConfigOptions(info, nativeModel, currentModel);
  const fast = config?.find(isCursorFastOption);
  if (serviceTier === "priority") {
    if (!fast) throw new Error("Cursor model does not support Fast mode");
    return {
      nativeModel,
      expectedServiceTier: "priority",
      selections: [
        ["model", nativeModel],
        ["fast", "true"],
      ],
    };
  }
  return {
    nativeModel,
    expectedServiceTier: "normal",
    selections: fast
      ? [
          ["model", nativeModel],
          ["fast", "false"],
        ]
      : [["model", nativeModel]],
  };
}

export function resolveCursorModelSelection(
  info: CursorSessionInfo,
  ref: HarnessModelRef,
): CursorModelSelectionPlan {
  if (ref.serviceTier !== undefined && ref.serviceTier !== "priority") {
    throw new Error("Unsupported Cursor model service tier");
  }
  const native = cursorModels(info);
  const exact = native.models.find((model) => cursorModelRef(model.value).id === ref.id);
  if (exact) {
    return buildStandardSelectionPlan(info, exact.value, native.current, ref.serviceTier);
  }
  if (!ref.id.startsWith(LEGACY_CURSOR_MODEL_PREFIX)) {
    throw new Error("Model is not in this Cursor session's native catalog");
  }
  if (ref.serviceTier !== undefined) {
    throw new Error("Legacy Cursor model reference cannot specify serviceTier");
  }
  const decoded = decodeLegacyCursorModelRefId(ref.id);
  if (decoded === undefined) throw new Error("Invalid Cursor model reference");
  const exactLegacy = native.models.find((model) => model.value === decoded);
  if (exactLegacy) {
    return buildStandardSelectionPlan(info, exactLegacy.value, native.current, undefined);
  }
  // Revalidate explicit legacy bracketed refs against native parameter metadata before changing anything.
  const bracketed = parseLegacyBracketedModel(decoded);
  if (!bracketed) throw new Error("Invalid Cursor model parameters");
  const nativeModelEntry = native.models.find((entry) => entry.value === bracketed.baseModel);
  const configOptions = nativeModelEntry
    ? modelConfigOptions(info, nativeModelEntry.value, native.current)
    : undefined;
  if (!nativeModelEntry || !configOptions)
    throw new Error("Model is not in this Cursor session's native catalog");
  for (const [id, value] of bracketed.parameters) {
    if (id === "model" || id === "mode")
      throw new Error("Legacy Cursor model parameter is not selectable in the native catalog");
    const option = configOptions.find((option) => option.id === id);
    if (
      !option ||
      option.type !== "select" ||
      (option.category !== "model_config" && option.category !== "thought_level") ||
      (id === "fast" && !isCursorFastOption(option)) ||
      !option.options
        .flatMap((entry) => ("value" in entry ? [entry] : entry.options))
        .some((entry) => entry.value === value)
    )
      throw new Error("Legacy Cursor model parameter is not selectable in the native catalog");
  }
  return {
    nativeModel: nativeModelEntry.value,
    selections: [["model", nativeModelEntry.value], ...bracketed.parameters],
  };
}

export function cursorModelSelection(
  info: CursorSessionInfo,
  ref: HarnessModelRef,
): Array<[string, string]> {
  return resolveCursorModelSelection(info, ref).selections;
}

export function cursorCapabilities(info: CursorSessionInfo): HarnessSessionCapabilities {
  return {
    ...CURSOR_CAPABILITIES,
    configuration: {
      ...CURSOR_CAPABILITIES.configuration,
      selectThinkingOption: cursorCatalog(info).thinkingOptions.length > 0,
    },
  };
}

/** Build the effective Model Ref for a native model and its live configuration options. */
export function cursorConfiguredModelRef(
  model: string,
  options?: SessionConfigOption[] | null,
): HarnessModelRef {
  const fast = options?.find(isCursorFastOption);
  return cursorModelRef(model, fast?.currentValue === "true" ? "priority" : undefined);
}
