import {
  normalizeLegacyBase64ModelRef,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessSessionCapabilities,
  type HarnessSessionState,
} from "@codexhost/harness-adapter";
import {
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  harnessPermissionModeCatalogSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionSchema,
  HARNESS_MODEL_LABEL_MAX_LENGTH,
  type HarnessModel,
} from "@codexhost/shared-contracts";
import {
  CODEBUDDY_RUNTIME_PROFILE,
  CodeBuddyError,
  record,
  rows,
  text,
  type CodeBuddyRuntimeProfile,
} from "./common.js";
import { permissionLocalizations } from "./permission-presentation.js";

const CUSTOM_LOCAL_MODEL_PREFIX = "custom-local:";

export const CODEBUDDY_CAPABILITIES: HarnessSessionCapabilities = {
  configuration: {
    selectModel: true,
    selectThinkingOption: true,
    selectPermissionMode: true,
    permissionModeScope: "live",
  },
  history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
  subagents: { observe: true, readTranscript: true },
  autonomousTurns: { observe: true },
};

export function capabilitiesForProfile(
  profile: CodeBuddyRuntimeProfile = CODEBUDDY_RUNTIME_PROFILE,
): HarnessSessionCapabilities {
  return {
    ...CODEBUDDY_CAPABILITIES,
    history: profile.historyCapabilities ?? CODEBUDDY_CAPABILITIES.history,
  };
}

export function modelRef(modelId: string): HarnessModelRef {
  return harnessModelRefSchema.parse({ id: modelId });
}

export function normalizeStoredCodeBuddyModelRef(
  ref: HarnessModelRef,
  catalog: HarnessModelCatalog,
): HarnessModelRef | undefined {
  return normalizeLegacyBase64ModelRef(ref, catalog, "cb.");
}

function stripContextWindowSuffix(
  id: string | undefined,
  variant: CodeBuddyRuntimeProfile["contextWindowVariant"],
): string | undefined {
  if (!id || !variant || !id.endsWith(variant.suffix)) return id;
  return id.slice(0, id.length - variant.suffix.length);
}

export function configuration(
  value: unknown,
  profile: CodeBuddyRuntimeProfile = CODEBUDDY_RUNTIME_PROFILE,
  nativeModels: unknown = [],
  preferredModel?: string,
  pendingModel?: string,
) {
  const options = rows(value);
  const get = (id: string) => options.find((option) => option.id === id) ?? {};
  const model = get("model"),
    mode = get("mode"),
    thought = get("thought_level");
  const nativeThinkingOptions = rows(thought.options).map((option) =>
    harnessThinkingOptionSchema.parse({ id: option.value, label: option.name }),
  );
  const metadata = new Map(rows(nativeModels).map((row) => [row.modelId, record(row._meta)]));
  const thinkingById = new Map(nativeThinkingOptions.map((option) => [option.id, option]));
  const models: HarnessModel[] = rows(model.options).map((option) => {
    const details = metadata.get(option.value);
    const label = text(option.name);
    const rate = profile.modelRates
      ? /^x(\d+(?:\.\d+)?)(?:\s+credits)?$/iu.exec(
          (text(details?.credits) || text(option.description)).trim(),
        )
      : null;
    const annotatedLabel = rate
      ? `${label} · ${Number(rate[1]) === 0 ? "Free" : `${rate[1]}x`}`
      : label;
    let supportedThinkingOptionIds;
    if (details && (Array.isArray(details.effortOptions) || details.supportsReasoning === false)) {
      const efforts = details.supportsReasoning === false ? [] : rows(details.effortOptions);
      const supported = efforts.map((effort) =>
        harnessThinkingOptionSchema.parse({ id: effort.value, label: effort.name }),
      );
      const defaultOption = nativeThinkingOptions.find(
        (entry) => entry.id === profile.defaultThinkingOptionId,
      );
      if (defaultOption && details.supportsReasoning !== false) {
        supported.push(defaultOption);
      }
      for (const entry of supported) {
        thinkingById.set(entry.id, entry);
      }
      supportedThinkingOptionIds = [...new Set(supported.map((entry) => entry.id))];
    }
    return {
      ref: modelRef(text(option.value)),
      label: annotatedLabel.length <= HARNESS_MODEL_LABEL_MAX_LENGTH ? annotatedLabel : label,
      ...(supportedThinkingOptionIds ? { supportedThinkingOptionIds } : {}),
    };
  });
  const currentModelRef = modelRef(text(model.currentValue));
  const listedIds = models.map((item) => item.ref.id);
  const contextWindow = profile.contextWindowVariant;
  const preferredBaseModel = stripContextWindowSuffix(preferredModel, contextWindow);
  const pendingBaseModel = stripContextWindowSuffix(pendingModel, contextWindow);
  // A reply can replace the option list while still confirming the validated
  // selection. Keep its exact echo as state, never as a new selectable option.
  const matchesKnownModel =
    preferredModel === currentModelRef.id ||
    preferredBaseModel === currentModelRef.id ||
    pendingModel === currentModelRef.id ||
    pendingBaseModel === currentModelRef.id;
  const supplemental = profile.supplementalModels?.acceptsUnlistedCurrent(
    listedIds,
    matchesKnownModel,
  );
  let currentModel = models.find((item) => item.ref.id === currentModelRef.id);
  if (
    !currentModel &&
    (!supplemental || !matchesKnownModel) &&
    !currentModelRef.id.startsWith(CUSTOM_LOCAL_MODEL_PREFIX)
  ) {
    currentModel = models.find(
      (item) => item.ref.id === `${CUSTOM_LOCAL_MODEL_PREFIX}${currentModelRef.id}`,
    );
  }
  if (!currentModel && supplemental) {
    currentModel = { ref: currentModelRef, label: text(model.currentValue) };
    models.push(currentModel);
  }
  if (!currentModel) {
    throw new CodeBuddyError("protocolError", "ACP did not report a valid current Model");
  }
  const availableThinkingOptions = currentModel.supportedThinkingOptionIds
    ? currentModel.supportedThinkingOptionIds.map((id) => thinkingById.get(id)!)
    : nativeThinkingOptions;
  const currentThinking = availableThinkingOptions.find(
    (option) => option.id === thought.currentValue,
  );
  const defaultThinking = profile.defaultThinkingOptionId
    ? [...thinkingById.values()].find((option) => option.id === profile.defaultThinkingOptionId)
    : currentThinking;
  const thinkingOptions = [...thinkingById.values()];
  const completeModelThinking = models.every(
    (item) => item.supportedThinkingOptionIds !== undefined,
  );
  let catalog = harnessModelCatalogSchema.parse({
    models: models.map((item) => ({
      ...item,
      ...(item === currentModel && item.supportedThinkingOptionIds === undefined
        ? { supportedThinkingOptionIds: availableThinkingOptions.map((option) => option.id) }
        : {}),
    })),
    defaultModel: currentModel.ref,
    thinkingOptions,
    thinkingOptionsScope: completeModelThinking ? "catalog" : "activeModel",
    ...(defaultThinking ? { defaultThinkingOptionId: defaultThinking.id } : {}),
  });
  // Lightweight extended-context variant: when the native config exposes the 1M
  // window option, expose a `[1M]` variant of every selectable Model. The variant
  // ref is an adapter-side marker; selecting it switches the base Model and sets
  // the native context-window option (see selectConfiguration).
  if (contextWindow) {
    catalog = withContextWindowVariants(catalog, contextWindow, options);
  }
  const activeContextWindow = contextWindow
    ? options.find((option) => option.id === contextWindow.optionId)?.currentValue
    : undefined;
  const variantModel =
    contextWindow &&
    activeContextWindow === contextWindow.value &&
    !currentModel.ref.id.endsWith(contextWindow.suffix)
      ? catalog.models.find(
          (item) => item.ref.id === `${currentModel.ref.id}${contextWindow.suffix}`,
        )
      : undefined;
  const effectiveModel = variantModel ?? currentModel;
  const permissionModes = harnessPermissionModeCatalogSchema.parse({
    modes: rows(mode.options).map((option) => ({
      id: option.value,
      label: option.name,
      localizations: permissionLocalizations(text(option.name), text(option.description)),
      ...(option.description ? { description: option.description } : {}),
      ...(["bypassPermissions", "fullAccess"].includes(text(option.value))
        ? { dangerous: true }
        : {}),
    })),
    defaultModeId: mode.currentValue,
  });
  const state: HarnessSessionState = {
    effectiveModel: effectiveModel.ref,
    resolvedModelLabel: effectiveModel.label,
    effectivePermissionModeId: harnessPermissionModeIdSchema.parse(mode.currentValue),
    availableThinkingOptions,
    ...(currentThinking ? { effectiveThinkingOptionId: currentThinking.id } : {}),
  };
  return { catalog, permissionModes, state, options, nativeModels, listedIds };
}

type Configuration = ReturnType<typeof configuration>;

// ACP can omit the custom-local prefix. At open, only a known product ID
// can take precedence over that alias. Later replies use the selection itself.
export async function openedConfiguration(
  value: unknown,
  profile: CodeBuddyRuntimeProfile,
  environment: NodeJS.ProcessEnv,
  nativeModels: unknown = [],
): Promise<Configuration> {
  const config = configuration(value, profile, nativeModels);
  const raw = text(config.options.find((item) => item.id === "model")?.currentValue);
  if (
    raw !== config.state.effectiveModel?.id &&
    (await profile.supplementalModels?.includes(raw, config.listedIds, environment))
  ) {
    return configuration(value, profile, nativeModels, raw);
  }
  return config;
}

function effectiveOptionValue(config: Configuration, id: string): unknown {
  if (id === "model") return config.state.effectiveModel?.id;
  return config.options.find((option) => option.id === id)?.currentValue;
}

export async function selectConfiguration(
  config: Configuration | undefined,
  id: string,
  value: string,
  profile: CodeBuddyRuntimeProfile,
  request: (id: string, value: string) => Promise<unknown>,
  environment: NodeJS.ProcessEnv,
  onIntermediate?: (config: Configuration) => void,
): Promise<Configuration> {
  const option = config?.options.find((option) => option.id === id);
  const listed =
    id === "thought_level"
      ? config?.state.availableThinkingOptions?.some((option) => option.id === value)
      : rows(option?.options).some((option) => option.value === value);
  const supplemental =
    !listed &&
    id === "model" &&
    config &&
    (await profile.supplementalModels?.includes(value, config.listedIds, environment));
  if (!listed && !supplemental) {
    const variant = profile.contextWindowVariant;
    if (id === "model" && variant && value.endsWith(variant.suffix)) {
      return selectContextWindowVariant(
        config,
        value,
        variant,
        profile,
        request,
        environment,
        onIntermediate,
      );
    }
    throw new CodeBuddyError(
      "invalidRequest",
      `Unavailable ${profile.displayName} ${id} selection`,
    );
  }
  return confirmedConfiguration(
    await request(id, value),
    id,
    value,
    profile,
    config?.nativeModels,
    config?.state.effectiveModel?.id,
  );
}

export async function restoreConfiguration(
  config: Configuration,
  saved: HarnessSessionState,
  profile: CodeBuddyRuntimeProfile,
  request: (id: string, value: string) => Promise<unknown>,
  environment: NodeJS.ProcessEnv,
): Promise<Configuration> {
  const selections = [
    ["model", saved.effectiveModel?.id],
    ["thought_level", saved.effectiveThinkingOptionId],
    ["mode", saved.effectivePermissionModeId],
  ] as const;
  const matches = (id: string, value: string) => effectiveOptionValue(config, id) === value;
  for (const [id, value] of selections) {
    if (value && !matches(id, value))
      config = await selectConfiguration(config, id, value, profile, request, environment);
  }
  // A later selection may reset another option. Only publish a fully restored state.
  for (const [id, value] of selections) {
    if (value && !matches(id, value))
      throw new CodeBuddyError("protocolError", `ACP did not restore ${id}`);
  }
  return config;
}

export function confirmedConfiguration(
  response: unknown,
  id: string,
  value: string,
  profile: CodeBuddyRuntimeProfile = CODEBUDDY_RUNTIME_PROFILE,
  nativeModels: unknown = [],
  previousModel?: string,
) {
  const reply = record(response);
  const result = configuration(
    reply.configOptions,
    profile,
    record(reply.models).availableModels ?? nativeModels,
    id === "model" ? value : previousModel,
  );
  const actual = effectiveOptionValue(result, id);
  const variant = profile.contextWindowVariant;
  const matched =
    actual === value ||
    (id === "model" &&
      variant !== undefined &&
      !value.endsWith(variant.suffix) &&
      actual === `${value}${variant.suffix}`);
  if (!matched) {
    throw new CodeBuddyError("protocolError", `ACP did not confirm ${id}`);
  }
  return result;
}

/** Append a lightweight extended-context variant ref for every Model in the catalog. */
export function withContextWindowVariants(
  catalog: HarnessModelCatalog,
  variant: NonNullable<CodeBuddyRuntimeProfile["contextWindowVariant"]>,
  options: readonly Record<string, unknown>[],
  supports?: (modelId: string) => boolean | undefined,
): HarnessModelCatalog {
  const windowOptions = rows(options.find((option) => option.id === variant.optionId)?.options);
  const optionAvailable = windowOptions.some((option) => option.value === variant.value);
  const suffix = variant.suffix;
  const baseIdOf = (id: string) =>
    id.endsWith(suffix) ? id.slice(0, id.length - suffix.length) : undefined;
  // Snapshot-derived capability can retire a variant the live option row cannot vouch for.
  const models = catalog.models.filter((item) => {
    const baseId = baseIdOf(item.ref.id);
    return baseId === undefined || supports?.(baseId) !== false;
  });
  const existingIds = new Set<string>(models.map((item) => item.ref.id));
  const maxLabel = HARNESS_MODEL_LABEL_MAX_LENGTH - suffix.length;
  const expanded: HarnessModel[] = [...models];
  for (const item of [...models]) {
    if (item.ref.id.endsWith(suffix)) continue;
    const modelSupports = supports?.(item.ref.id);
    if (modelSupports === false || (modelSupports === undefined && !optionAvailable)) continue;
    const variantId = `${item.ref.id}${suffix}`;
    if (existingIds.has(variantId)) continue;
    existingIds.add(variantId);
    const combined = `${item.label}${suffix}`;
    expanded.push({
      ...item,
      ref: modelRef(variantId),
      label:
        combined.length <= HARNESS_MODEL_LABEL_MAX_LENGTH
          ? combined
          : `${item.label.slice(0, maxLabel)}${suffix}`,
    });
  }
  if (expanded.length === catalog.models.length && models.length === catalog.models.length) {
    return catalog;
  }
  return harnessModelCatalogSchema.parse({ ...catalog, models: expanded });
}

/**
 * Select an extended-context Model variant: switch the base Model, then set the
 * native context-window option. The confirmed state keeps the variant ref so an
 * idle-release reconnect re-applies the window option.
 */
async function selectContextWindowVariant(
  config: Configuration | undefined,
  value: string,
  variant: NonNullable<CodeBuddyRuntimeProfile["contextWindowVariant"]>,
  profile: CodeBuddyRuntimeProfile,
  request: (id: string, value: string) => Promise<unknown>,
  environment: NodeJS.ProcessEnv,
  onIntermediate?: (config: Configuration) => void,
): Promise<Configuration> {
  if (!config) {
    throw new CodeBuddyError(
      "invalidRequest",
      `Unavailable ${profile.displayName} model selection`,
    );
  }
  const baseId = value.slice(0, value.length - variant.suffix.length);
  const modelOption = config.options.find((option) => option.id === "model");
  const baseListed = rows(modelOption?.options).some((option) => option.value === baseId);
  const baseSupplemental =
    !baseListed &&
    (await profile.supplementalModels?.includes(baseId, config.listedIds, environment));
  if (!baseListed && !baseSupplemental) {
    throw new CodeBuddyError(
      "invalidRequest",
      `Unavailable ${profile.displayName} model selection`,
    );
  }
  let baseConfig = config;
  // An idle-release reconnect may already run the base Model; only switch when it differs.
  if (stripContextWindowSuffix(config.state.effectiveModel?.id, variant) !== baseId) {
    baseConfig = confirmedConfiguration(
      await request("model", baseId),
      "model",
      baseId,
      profile,
      config.nativeModels,
      config.state.effectiveModel?.id,
    );
    // Publish the confirmed base Model immediately so a failed window request cannot leave stale state.
    onIntermediate?.(baseConfig);
  }
  // Set the extended context window; confirmedConfiguration verifies the native echo.
  const windowConfirmed = confirmedConfiguration(
    await request(variant.optionId, variant.value),
    variant.optionId,
    variant.value,
    profile,
    baseConfig.nativeModels,
    baseId,
  );
  // Persist the variant ref as the effective Model so resume re-applies the window option.
  return windowConfirmed.state.effectiveModel?.id === value
    ? windowConfirmed
    : {
        ...windowConfirmed,
        state: {
          ...windowConfirmed.state,
          effectiveModel: modelRef(value),
        },
      };
}
