import {
  catalogModelForRef,
  harnessModelRefSchema,
  harnessPermissionModeCatalogSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  type HarnessThinkingOptionId,
} from "@codexhost/shared-contracts";
import {
  normalizeLegacyBase64ModelRef,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessPermissionModeCatalog,
  type HarnessSessionCapabilities,
  type HarnessSessionState,
} from "@codexhost/harness-adapter";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import type { DevinSessionInfo } from "./transport.js";

export const DEVIN_CAPABILITIES: HarnessSessionCapabilities = {
  configuration: {
    selectModel: true,
    selectThinkingOption: false,
    selectPermissionMode: true,
    permissionModeScope: "live",
  },
  history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
};

export function devinCapabilities(info: DevinSessionInfo): HarnessSessionCapabilities {
  return {
    ...DEVIN_CAPABILITIES,
    history: {
      fork: info.nativeHistory === true,
      forkAcrossCwd: false,
      rollbackLastTurn: info.nativeHistory === true,
    },
    configuration: {
      ...DEVIN_CAPABILITIES.configuration,
      selectThinkingOption: devinThinking(info).options.length > 0,
    },
  };
}

/** Devin session/new and session/load return `modes`; bypass exposes every tool. */
export function devinModes(info: DevinSessionInfo): HarnessPermissionModeCatalog {
  const available = info.modes?.availableModes ?? [];
  const modes = available.map((mode) => ({
    id: harnessPermissionModeIdSchema.parse(mode.id),
    label: mode.name,
    ...(mode.description ? { description: mode.description } : {}),
    ...(mode.id === "bypass" ? { dangerous: true } : {}),
  }));
  const current = info.modes?.currentModeId;
  if (!modes.length || !current || !modes.some((mode) => mode.id === current))
    throw new Error("Devin returned no usable permission mode catalog");
  return harnessPermissionModeCatalogSchema.parse({ modes, defaultModeId: current });
}

export const devinModelRef = (nativeId: string) => harnessModelRefSchema.parse({ id: nativeId });

export function normalizeStoredDevinModelRef(
  ref: HarnessModelRef,
  catalog: HarnessModelCatalog,
): HarnessModelRef | undefined {
  return normalizeLegacyBase64ModelRef(ref, catalog, "devin.");
}

export function devinModels(info: DevinSessionInfo) {
  const option =
    info.configOptions?.find((option) => option.category === "model") ??
    info.configOptions?.find((option) => option.id === "model");
  if (!option || option.type !== "select") throw new Error("Devin returned no model configuration");
  const models = option.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options));
  if (!models.some(({ value }) => value === option.currentValue))
    throw new Error("Devin Model current value is absent from its native options");
  return { models, current: option.currentValue, configId: option.id };
}

const DEVIN_LEGACY_THINKING_PREFIX = "devin.";
const DEVIN_ESCAPED_THINKING_PREFIX = "devin.raw:";
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u;
const UTF8_STRICT_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function tryDevinThinkingOptionId(value: string): HarnessThinkingOptionId | undefined {
  if (!harnessThinkingOptionIdSchema.safeParse(value).success) return undefined;
  const candidate = value.startsWith(DEVIN_LEGACY_THINKING_PREFIX)
    ? `${DEVIN_ESCAPED_THINKING_PREFIX}${encodeURIComponent(value)}`
    : value;
  const parsed = harnessThinkingOptionIdSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

function decodeEscapedDevinThinkingValue(id: string): string | undefined {
  if (!id.startsWith(DEVIN_ESCAPED_THINKING_PREFIX)) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(id.slice(DEVIN_ESCAPED_THINKING_PREFIX.length));
  } catch {
    return undefined;
  }
  return tryDevinThinkingOptionId(decoded) === id ? decoded : undefined;
}

function decodeLegacyDevinThinkingValue(id: string): string | undefined {
  if (!id.startsWith(DEVIN_LEGACY_THINKING_PREFIX)) return undefined;
  const encoded = id.slice(DEVIN_LEGACY_THINKING_PREFIX.length);
  if (!encoded || !BASE64URL_PATTERN.test(encoded)) return undefined;
  const bytes = Buffer.from(encoded, "base64url");
  let decoded: string;
  try {
    decoded = UTF8_STRICT_DECODER.decode(bytes);
  } catch {
    return undefined;
  }
  return Buffer.from(decoded, "utf8").toString("base64url") === encoded ? decoded : undefined;
}

/**
 * Normal native ACP `thought_level` values are exposed verbatim. Values in the
 * reserved `devin.` namespace are escaped reversibly with `devin.raw:` so they
 * never collide with legacy `devin.<base64url>` IDs.
 */
export function devinThinkingOptionId(value: string): HarnessThinkingOptionId {
  const id = tryDevinThinkingOptionId(value);
  if (!id) throw new Error("Devin Thinking option value cannot be represented as a Thinking ID");
  return id;
}

export function decodeDevinThinkingValue(id: HarnessThinkingOptionId): string | undefined {
  if (id.startsWith(DEVIN_ESCAPED_THINKING_PREFIX)) {
    return decodeEscapedDevinThinkingValue(id);
  }
  if (id.startsWith(DEVIN_LEGACY_THINKING_PREFIX)) {
    const legacy = decodeLegacyDevinThinkingValue(id);
    return legacy !== undefined && tryDevinThinkingOptionId(legacy) ? legacy : undefined;
  }
  return tryDevinThinkingOptionId(id) === id ? id : undefined;
}

export function canonicalDevinThinkingOptionId(
  id: HarnessThinkingOptionId,
): HarnessThinkingOptionId | undefined {
  const nativeValue = decodeDevinThinkingValue(id);
  return nativeValue === undefined ? undefined : tryDevinThinkingOptionId(nativeValue);
}

export function normalizeStoredDevinThinkingOptionId(
  id: HarnessThinkingOptionId,
  catalog: HarnessModelCatalog,
  model?: HarnessModelRef,
): HarnessThinkingOptionId | undefined {
  const nativeValue = decodeLegacyDevinThinkingValue(id);
  if (nativeValue === undefined) return undefined;
  const canonical = tryDevinThinkingOptionId(nativeValue);
  if (!canonical) return undefined;
  if (model) {
    const entry = catalogModelForRef(catalog, model);
    if (!entry) return undefined;
    if (entry.supportedThinkingOptionIds) {
      return entry.supportedThinkingOptionIds.includes(canonical) ? canonical : undefined;
    }
    return catalog.thinkingOptionsScope === "activeModel"
      ? canonical
      : catalog.thinkingOptions.some((option) => option.id === canonical)
        ? canonical
        : undefined;
  }
  return catalog.thinkingOptionsScope === "activeModel"
    ? canonical
    : catalog.thinkingOptions.some((option) => option.id === canonical)
      ? canonical
      : undefined;
}

export function devinThinking(info: DevinSessionInfo) {
  // ACP ordering resolves ties. Names and IDs are not semantic categories.
  const selector = info.configOptions?.find(
    (option): option is Extract<SessionConfigOption, { type: "select" }> =>
      option.category === "thought_level" && option.type === "select",
  );
  const values =
    selector?.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options)) ?? [];
  const options = values.flatMap(({ value, name }) => {
    const id = tryDevinThinkingOptionId(value);
    return id ? [{ id, label: name }] : [];
  });
  if (values.length && !values.some(({ value }) => value === selector?.currentValue))
    throw new Error("Devin Thinking current value is absent from its native options");
  const current =
    options.length && selector ? tryDevinThinkingOptionId(selector.currentValue) : undefined;
  return {
    selector,
    values,
    options,
    ...(current ? { current } : {}),
  };
}

export function devinConfigurationState(info: DevinSessionInfo): HarnessSessionState {
  const current = devinModels(info).current;
  const thinking = devinThinking(info);
  const mode = info.configOptions?.find(
    (option) => option.category === "mode" || option.id === "mode",
  );
  return {
    ...(current ? { effectiveModel: devinModelRef(current) } : {}),
    ...(thinking.current ? { effectiveThinkingOptionId: thinking.current } : {}),
    availableThinkingOptions: thinking.options,
    effectivePermissionModeId:
      mode?.type === "select"
        ? harnessPermissionModeIdSchema.parse(mode.currentValue)
        : devinModes(info).defaultModeId,
  };
}

export function devinCatalog(info: DevinSessionInfo): HarnessModelCatalog {
  const native = devinModels(info);
  const thinking = devinThinking(info);
  const models = native.models.map((model) => ({
    ref: devinModelRef(model.value),
    label: model.name,
    // ACP describes the active Model's options, not all other Models' capabilities.
    ...(model.value === native.current
      ? { supportedThinkingOptionIds: thinking.options.map(({ id }) => id) }
      : {}),
  }));
  if (!models.length) throw new Error("Devin returned no model catalog");
  const current = native.current;
  return {
    models,
    defaultModel: devinModelRef(current),
    thinkingOptions: thinking.options,
    thinkingOptionsScope: "activeModel",
    ...(thinking.current ? { defaultThinkingOptionId: thinking.current } : {}),
  };
}

export function devinNativeModel(info: DevinSessionInfo, ref: string): string {
  if (!devinModels(info).models.some((model) => model.value === ref))
    throw new Error("Model is not in this Devin session's native catalog");
  return ref;
}
