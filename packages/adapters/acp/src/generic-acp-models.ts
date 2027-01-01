import type { SessionConfigOption, SessionConfigSelectOption } from "@agentclientprotocol/sdk";
import type {
  HarnessModelCatalog,
  HarnessModelRef,
  HarnessPermissionModeCatalog,
  HarnessSessionCapabilities,
  HarnessSessionState,
  HarnessThinkingOption,
} from "@codexhost/harness-adapter";
import {
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  harnessPermissionModeCatalogSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
} from "@codexhost/shared-contracts";
import type { GenericAcpSessionInfo } from "./generic-acp-connection.js";
import type { AcpExtensionNegotiation } from "./generic-acp-extensions.js";

export interface GenericAcpChoiceValue {
  readonly value: string;
  readonly name: string;
  readonly description?: string;
}

export interface GenericAcpChoice {
  readonly configId: string;
  readonly current?: string;
  readonly values: readonly GenericAcpChoiceValue[];
}

export interface GenericAcpCapabilitiesOptions {
  /** Whether session history lives only in the active process with no cross-restart persistence. */
  readonly liveOnly?: boolean;
  /** Negotiated versioned `_meta` extensions for this connection. */
  readonly negotiatedExtensions?: AcpExtensionNegotiation;
}

function nonBlankText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function flattenSelectOptions(option: SessionConfigOption): SessionConfigSelectOption[] {
  if (option.type !== "select" || !Array.isArray(option.options)) return [];
  const entries: SessionConfigSelectOption[] = [];
  for (const item of option.options) {
    if (item && typeof item === "object" && "group" in item) {
      if (Array.isArray(item.options)) entries.push(...item.options);
    } else if (item && typeof item === "object") {
      entries.push(item as SessionConfigSelectOption);
    }
  }
  return entries;
}

function selectChoice(
  info: GenericAcpSessionInfo,
  match: (option: SessionConfigOption) => boolean,
): GenericAcpChoice | undefined {
  if (!Array.isArray(info.configOptions)) return undefined;
  const option = info.configOptions.find(match);
  if (!option || option.type !== "select") return undefined;
  const seen = new Set<string>();
  const values: GenericAcpChoiceValue[] = [];
  for (const choice of flattenSelectOptions(option)) {
    const value = choice.value;
    if (
      typeof value !== "string" ||
      value.trim() === "" ||
      value.length > 512 ||
      /[\u0000-\u001f\u007f]/u.test(value) ||
      seen.has(value)
    ) {
      continue;
    }
    seen.add(value);
    const name = nonBlankText(choice.name)?.slice(0, 256) ?? value.slice(0, 256);
    const description = nonBlankText(choice.description)?.slice(0, 1024);
    values.push({
      value,
      name,
      ...(description ? { description } : {}),
    });
  }
  const current = nonBlankText(option.currentValue);
  return {
    configId: option.id,
    values,
    ...(current !== undefined ? { current } : {}),
  };
}

export function genericAcpModelChoice(info: GenericAcpSessionInfo): GenericAcpChoice | undefined {
  return selectChoice(info, (option) => option.category === "model" || option.id === "model");
}

export function genericAcpThinkingChoice(
  info: GenericAcpSessionInfo,
): GenericAcpChoice | undefined {
  return selectChoice(
    info,
    (option) => option.category === "thought_level" || option.id === "effort",
  );
}

function extractThinkingOptions(info: GenericAcpSessionInfo): HarnessThinkingOption[] {
  const choice = genericAcpThinkingChoice(info);
  return (choice?.values ?? []).flatMap(({ value, name }) => {
    const parsed = harnessThinkingOptionIdSchema.safeParse(value);
    return parsed.success ? [{ id: parsed.data, label: name || value }] : [];
  });
}

/**
 * Builds a valid `HarnessModelCatalog` from ACP `configOptions`.
 * Minimal ACP agents that do not advertise `configOptions` produce an empty catalog without failing.
 */
export function genericAcpCatalog(info: GenericAcpSessionInfo): HarnessModelCatalog {
  const modelChoice = genericAcpModelChoice(info);
  const models = (modelChoice?.values ?? []).flatMap(({ value, name }) => {
    const ref = harnessModelRefSchema.safeParse({ id: value });
    return ref.success ? [{ ref: ref.data, label: name }] : [];
  });
  const thinking = extractThinkingOptions(info);
  const thinkingChoice = genericAcpThinkingChoice(info);
  const defaultModel = models.find(({ ref }) => ref.id === modelChoice?.current)?.ref;
  const defaultThinking = thinking.find(({ id }) => id === thinkingChoice?.current)?.id;
  return harnessModelCatalogSchema.parse({
    models: models.map((model) =>
      defaultModel && model.ref.id === defaultModel.id && thinking.length > 0
        ? { ...model, supportedThinkingOptionIds: thinking.map(({ id }) => id) }
        : model,
    ),
    ...(defaultModel ? { defaultModel } : {}),
    thinkingOptions: thinking,
    ...(defaultThinking ? { defaultThinkingOptionId: defaultThinking } : {}),
    ...(models.length > 0 && thinking.length > 0 ? { thinkingOptionsScope: "activeModel" } : {}),
  });
}

export function genericAcpPermissionModes(
  info: GenericAcpSessionInfo,
): HarnessPermissionModeCatalog | undefined {
  const modes = info.modes;
  if (!modes || !Array.isArray(modes.availableModes) || modes.availableModes.length === 0) {
    return undefined;
  }
  const seen = new Set<string>();
  const parsed = [];
  for (const mode of modes.availableModes) {
    const id = harnessPermissionModeIdSchema.safeParse(mode.id);
    if (!id.success || seen.has(id.data)) continue;
    seen.add(id.data);
    const label = nonBlankText(mode.name)?.slice(0, 256) ?? id.data;
    const description = nonBlankText(mode.description)?.slice(0, 1024);
    parsed.push({
      id: id.data,
      label,
      ...(description ? { description } : {}),
    });
  }
  if (!parsed.length) return undefined;
  const current = harnessPermissionModeIdSchema.safeParse(modes.currentModeId);
  const defaultModeId =
    current.success && parsed.some(({ id }) => id === current.data) ? current.data : parsed[0]!.id;
  return harnessPermissionModeCatalogSchema.parse({
    defaultModeId,
    modes: parsed,
  });
}

export function genericAcpState(
  info: GenericAcpSessionInfo,
): Omit<HarnessSessionState, "nativeRef"> {
  const modelChoice = genericAcpModelChoice(info);
  const currentModel = modelChoice?.current;
  const resolvedModelLabel = modelChoice?.values.find(({ value }) => value === currentModel)?.name;
  const modelRef: HarnessModelRef | undefined =
    currentModel && harnessModelRefSchema.safeParse({ id: currentModel }).success
      ? harnessModelRefSchema.parse({ id: currentModel })
      : undefined;
  const thinking = extractThinkingOptions(info);
  const thinkingChoice = genericAcpThinkingChoice(info);
  const effectiveThinking = thinking.find(({ id }) => id === thinkingChoice?.current);
  const mode = harnessPermissionModeIdSchema.safeParse(info.modes?.currentModeId);
  return {
    ...(modelRef ? { effectiveModel: modelRef } : {}),
    ...(resolvedModelLabel ? { resolvedModelLabel } : {}),
    availableThinkingOptions: thinking,
    ...(effectiveThinking ? { effectiveThinkingOptionId: effectiveThinking.id } : {}),
    ...(mode.success ? { effectivePermissionModeId: mode.data } : {}),
  };
}

export function resolveGenericAcpLiveOnly(
  liveOnlyOption: boolean | undefined,
  negotiatedExtensions?: AcpExtensionNegotiation,
): boolean {
  if (liveOnlyOption === false && negotiatedExtensions?.stableTurnId.enabled === true) {
    return false;
  }
  return true;
}

export function genericAcpHistoryCapabilities(
  options?: GenericAcpCapabilitiesOptions,
): HarnessSessionCapabilities["history"] {
  return {
    fork: false,
    forkAcrossCwd: false,
    rollbackLastTurn: false,
    ...(options?.liveOnly ? { liveOnly: true } : {}),
  };
}

export function genericAcpCapabilities(
  info: GenericAcpSessionInfo,
  options?: GenericAcpCapabilitiesOptions,
): HarnessSessionCapabilities {
  const catalog = genericAcpCatalog(info);
  const steerEnabled = options?.negotiatedExtensions?.steer.enabled === true;
  return {
    configuration: {
      selectModel: catalog.models.length > 0,
      selectThinkingOption: catalog.thinkingOptions.length > 0,
      selectPermissionMode: Boolean(genericAcpPermissionModes(info)),
      permissionModeScope: "live",
    },
    history: genericAcpHistoryCapabilities(options),
    ...(steerEnabled ? { steer: true } : {}),
  };
}
