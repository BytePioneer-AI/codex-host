/**
 * Projects `agy models` output into a Host Model Catalog.
 *
 * The Antigravity CLI bakes reasoning effort into the Model ID it lists
 * (`gemini-3.7-flash-high` for standard models, or `1-3/gemini-4-neon:high`
 * for remote/gateway catalogs), but it also accepts the base ID paired with a
 * separate `--effort` flag and rejects the two forms when they are combined:
 *
 *   --model gemini-3.1-pro                 -> requires --effort (available: low, high)
 *   --model gemini-3.1-pro --effort low    -> gemini-3.1-pro-low
 *   --model gemini-3.1-pro-low --effort high -> conflicts with --effort=high
 *   --model gpt-oss-120b --effort high     -> invalid, only medium exists
 *   --model claude-sonnet-4-6 --effort high -> invalid, no effort variants
 *
 * Efforts are therefore a real second axis, but a per-Model one: each base
 * Model allows its own subset, and some allow none. That is exactly what
 * `HarnessModel.supportedThinkingOptionIds` expresses, so the listed IDs are
 * grouped by base Model and the effort suffix becomes a Thinking option.
 */
import {
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  type HarnessModel,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessThinkingOption,
  type HarnessThinkingOptionId,
} from "@codexhost/shared-contracts";

import type { AntigravityAcpAvailableModel, AntigravityAcpConfigOption } from "./acp-types.js";

/** Effort suffixes the CLI uses, ordered from least to most reasoning. */
const EFFORT_LABELS = new Map<string, string>([
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "XHigh"],
]);

const EFFORT_SUFFIX_PATTERN = /^(?<base>.+)[:-](?<effort>low|medium|high|xhigh)$/u;

/** Trailing effort in the CLI's display label, e.g. `Gemini 3.1 Pro (Low)`. */
const EFFORT_LABEL_SUFFIX_PATTERN = /\s*\((?:low|medium|high|xhigh)\)$/iu;

function stripEffortLabel(label: string): string {
  const trimmed = label.trim();
  return trimmed.replace(EFFORT_LABEL_SUFFIX_PATTERN, "").trim() || trimmed;
}

interface ListedModel {
  readonly rawId: string;
  readonly rawLabel: string;
  readonly baseId: string;
  readonly baseLabel: string;
  readonly effort: string | null;
}

function listedModel(line: string): ListedModel | null {
  const separator = line.indexOf("\t");
  if (separator <= 0) return null;
  const id = line.slice(0, separator).trim();
  const label = line.slice(separator + 1).trim();
  if (!id || !label) return null;
  const match = EFFORT_SUFFIX_PATTERN.exec(id);
  if (!match?.groups) {
    return { rawId: id, rawLabel: label, baseId: id, baseLabel: label, effort: null };
  }
  return {
    rawId: id,
    rawLabel: label,
    baseId: match.groups.base as string,
    baseLabel: stripEffortLabel(label),
    effort: match.groups.effort as string,
  };
}

export function parseAntigravityModels(output: string): HarnessModelCatalog {
  const grouped = new Map<
    string,
    { label: string; efforts: HarnessThinkingOptionId[]; rows: ListedModel[] }
  >();
  for (const line of output.split(/\r?\n/u)) {
    const listed = listedModel(line.trim());
    if (!listed) continue;
    if (!harnessModelRefSchema.safeParse({ id: listed.baseId }).success) continue;
    const entry = grouped.get(listed.baseId) ?? {
      label: listed.baseLabel,
      efforts: [],
      rows: [],
    };
    entry.rows.push(listed);
    if (listed.effort) {
      const effortId = harnessThinkingOptionIdSchema.safeParse(listed.effort);
      if (effortId.success && !entry.efforts.includes(effortId.data)) {
        entry.efforts.push(effortId.data);
      }
    }
    grouped.set(listed.baseId, entry);
  }

  const models: HarnessModel[] = [];
  const thinkingOptions = new Map<HarnessThinkingOptionId, HarnessThinkingOption>();
  for (const [id, { label, efforts, rows }] of grouped) {
    // Single-variant models (such as `gpt-oss-120b-medium`) are exposed in ACP
    // under their unsplit ID with no `thought_level` selector.
    const soleRow = rows.length === 1 ? rows[0] : undefined;
    if (soleRow?.effort && harnessModelRefSchema.safeParse({ id: soleRow.rawId }).success) {
      models.push({
        ref: harnessModelRefSchema.parse({ id: soleRow.rawId }),
        label: soleRow.rawLabel,
        resolvedModelLabel: soleRow.rawLabel,
      });
      continue;
    }
    const ordered = [...EFFORT_LABELS.keys()].flatMap((effort) => {
      const match = efforts.find((candidate) => candidate === effort);
      return match ? [match] : [];
    });
    for (const effort of ordered) {
      thinkingOptions.set(effort, { id: effort, label: EFFORT_LABELS.get(effort) as string });
    }
    models.push({
      ref: harnessModelRefSchema.parse({ id }),
      label,
      resolvedModelLabel: label,
      ...(ordered.length > 0 ? { supportedThinkingOptionIds: ordered } : {}),
    });
  }
  if (models.length === 0) throw new Error("Antigravity CLI returned no usable Models");

  // The CLI's own default is the strongest effort of its default Model
  // (observed: `Gemini 3.7 Flash (High)`), so lead with the strongest listed.
  const options = [...EFFORT_LABELS.keys()].flatMap((effort) => {
    const option = thinkingOptions.get(effort as HarnessThinkingOptionId);
    return option ? [option] : [];
  });
  const defaultThinkingOptionId = options.at(-1)?.id;
  return harnessModelCatalogSchema.parse({
    models,
    defaultModel: models[0]?.ref,
    thinkingOptions: options,
    ...(defaultThinkingOptionId ? { defaultThinkingOptionId } : {}),
  });
}

/**
 * Builds the `--model` / `--effort` arguments for a launch.
 *
 * A Model Ref that still carries an effort suffix comes from a Thread stored
 * before efforts were split out; the CLI accepts it as long as `--effort` is
 * left off, so those Threads keep resuming unchanged.
 */
export function antigravityModelArguments(
  model: HarnessModelRef | undefined,
  thinkingOptionId: HarnessThinkingOptionId | undefined,
): string[] {
  if (!model) return [];
  const arguments_ = ["--model", model.id];
  if (thinkingOptionId && !EFFORT_SUFFIX_PATTERN.test(model.id)) {
    arguments_.push("--effort", thinkingOptionId);
  }
  return arguments_;
}

/** Thinking options the given Model actually accepts, or undefined when none. */
export function antigravityAvailableThinkingOptions(
  catalog: HarnessModelCatalog | undefined,
  model: HarnessModelRef | undefined,
): HarnessThinkingOption[] | undefined {
  if (!catalog || !model) return undefined;
  const supported = catalog.models.find(
    ({ ref }) => ref.id === model.id,
  )?.supportedThinkingOptionIds;
  if (!supported) return undefined;
  const options = supported.flatMap((id) => {
    const option = catalog.thinkingOptions.find((candidate) => candidate.id === id);
    return option ? [option] : [];
  });
  return options.length > 0 ? options : undefined;
}

export interface AntigravityAcpEffectiveModelState {
  effectiveModel?: HarnessModelRef;
  resolvedModelLabel?: string;
  effectiveThinkingOptionId?: HarnessThinkingOptionId;
  availableThinkingOptions?: HarnessThinkingOption[];
}

export function parseAntigravityAcpModelCatalog(
  availableModels: readonly AntigravityAcpAvailableModel[],
  configOptions: readonly AntigravityAcpConfigOption[] = [],
): HarnessModelCatalog {
  const modelOption = configOptions.find(({ id }) => id === "model");
  const thoughtOption = configOptions.find(({ id }) => id === "thought_level");
  const thinkingOptions = (thoughtOption?.options ?? []).map(({ value, name }) => ({
    id: harnessThinkingOptionIdSchema.parse(value),
    label: name,
  }));
  const listed =
    modelOption?.options.map(({ value, name }) => ({ modelId: value, name })) ?? availableModels;
  const first = listed[0];
  if (!first) throw new Error("Antigravity ACP returned no usable Models");
  const currentModelId = modelOption?.currentValue ?? first.modelId;
  return harnessModelCatalogSchema.parse({
    models: listed.map(({ modelId, name }) => ({
      ref: { id: modelId },
      label: name,
      resolvedModelLabel: name,
      ...(modelId === currentModelId && thinkingOptions.length > 0
        ? { supportedThinkingOptionIds: thinkingOptions.map(({ id }) => id) }
        : {}),
    })),
    defaultModel: { id: currentModelId },
    thinkingOptions,
    ...(thoughtOption && thinkingOptions.some(({ id }) => id === thoughtOption.currentValue)
      ? { defaultThinkingOptionId: thoughtOption.currentValue }
      : {}),
  });
}

export function readAcpEffectiveModelState(
  configOptions: readonly AntigravityAcpConfigOption[] | undefined,
  catalog?: HarnessModelCatalog,
): AntigravityAcpEffectiveModelState {
  const model = configOptions?.find(({ id }) => id === "model");
  const thought = configOptions?.find(({ id }) => id === "thought_level");
  const effectiveModel = model
    ? harnessModelRefSchema.parse({ id: model.currentValue })
    : undefined;
  const resolvedModelLabel =
    model?.options.find(({ value }) => value === model.currentValue)?.name ??
    catalog?.models.find(({ ref }) => ref.id === effectiveModel?.id)?.resolvedModelLabel;
  const availableThinkingOptions = thought
    ? thought.options.map(({ value, name }) => ({
        id: harnessThinkingOptionIdSchema.parse(value),
        label: name,
      }))
    : configOptions !== undefined
      ? []
      : antigravityAvailableThinkingOptions(catalog, effectiveModel);
  const effectiveThinkingOptionId =
    thought && availableThinkingOptions?.some(({ id }) => id === thought.currentValue)
      ? harnessThinkingOptionIdSchema.parse(thought.currentValue)
      : undefined;
  return {
    ...(effectiveModel ? { effectiveModel } : {}),
    ...(resolvedModelLabel ? { resolvedModelLabel } : {}),
    ...(effectiveThinkingOptionId ? { effectiveThinkingOptionId } : {}),
    ...(availableThinkingOptions ? { availableThinkingOptions } : {}),
  };
}

function safeSplitAntigravityModelAndEffort(rawModelId: string):
  | {
      modelRef: HarnessModelRef;
      effort?: HarnessThinkingOptionId;
    }
  | undefined {
  const trimmed = rawModelId.trim();
  const parsed = harnessModelRefSchema.safeParse({ id: trimmed });
  if (!parsed.success) return undefined;
  const match = EFFORT_SUFFIX_PATTERN.exec(trimmed);
  if (match?.groups?.base && match.groups.effort) {
    const baseRef = harnessModelRefSchema.safeParse({ id: match.groups.base });
    const effortId = harnessThinkingOptionIdSchema.safeParse(match.groups.effort);
    if (baseRef.success && effortId.success) {
      return { modelRef: baseRef.data, effort: effortId.data };
    }
  }
  return { modelRef: parsed.data };
}

export function splitAntigravityModelAndEffort(rawModelId: string): {
  modelRef: HarnessModelRef;
  effort?: HarnessThinkingOptionId;
} {
  const parsed = safeSplitAntigravityModelAndEffort(rawModelId);
  if (parsed) return parsed;
  return { modelRef: harnessModelRefSchema.parse({ id: rawModelId.trim() }) };
}

export interface AntigravityAcpModelResolution {
  readonly targetValue: string;
  readonly impliedThinking?: HarnessThinkingOptionId;
  readonly bakedInThinking: boolean;
}

function collectCatalogBaseIds(
  availableModels: readonly AntigravityAcpAvailableModel[],
): ReadonlySet<string> {
  const baseIds = new Set<string>();
  for (const entry of availableModels) {
    const split = safeSplitAntigravityModelAndEffort(entry.modelId);
    if (split?.effort) {
      baseIds.add(split.modelRef.id);
    }
  }
  return baseIds;
}

function catalogEntryBaseId(
  entry: AntigravityAcpAvailableModel,
  baseIdsWithVariants: ReadonlySet<string>,
): string | undefined {
  const trimmedId = entry.modelId.trim();
  if (baseIdsWithVariants.has(trimmedId)) {
    return trimmedId;
  }
  return safeSplitAntigravityModelAndEffort(entry.modelId)?.modelRef.id;
}

function catalogEntryEffortForBase(
  entry: AntigravityAcpAvailableModel,
  baseId: string,
): HarnessThinkingOptionId | undefined {
  if (entry.modelId.trim() === baseId) return undefined;
  const entrySplit = safeSplitAntigravityModelAndEffort(entry.modelId);
  return entrySplit?.effort && entrySplit.modelRef.id === baseId ? entrySplit.effort : undefined;
}

function collectGroupEfforts(
  entries: readonly AntigravityAcpAvailableModel[],
  baseId: string,
): ReadonlySet<HarnessThinkingOptionId> {
  const efforts = new Set<HarnessThinkingOptionId>();
  for (const entry of entries) {
    const effort = catalogEntryEffortForBase(entry, baseId);
    if (effort) {
      efforts.add(effort);
    }
  }
  return efforts;
}

function hasCatalogDisplayNameConflict(
  availableModels: readonly AntigravityAcpAvailableModel[],
  baseIdsWithVariants: ReadonlySet<string>,
  displayName: string,
  expectedBaseId: string,
  mode: "exact" | "base",
): boolean {
  const target = displayName.trim();
  if (!target) return false;
  const targetBaseName = stripEffortLabel(target);
  const matchingBaseIds = new Set<string>();
  const matchingExactModelIds = new Set<string>();
  for (const entry of availableModels) {
    const entryBaseId = catalogEntryBaseId(entry, baseIdsWithVariants);
    if (!entryBaseId) continue;
    const entryName = entry.name.trim();
    const entryBaseName = stripEffortLabel(entryName);
    if (mode === "base") {
      if (entryBaseName === target) {
        matchingBaseIds.add(entryBaseId);
      }
    } else if (entryName === target) {
      matchingBaseIds.add(entryBaseId);
      matchingExactModelIds.add(entry.modelId);
    } else if (entryBaseName === target) {
      // When matching an un-suffixed display name (e.g. `Foo`), a different route's effort
      // variant (`Foo (High)`) sharing the same base display name makes the mapping ambiguous.
      matchingBaseIds.add(entryBaseId);
    }
  }
  if (matchingBaseIds.size > 1) return true;
  if (matchingBaseIds.size === 1 && !matchingBaseIds.has(expectedBaseId)) return true;
  if (mode === "exact" && targetBaseName !== target && matchingExactModelIds.size > 1) {
    return true;
  }
  return false;
}

function matchModelChoiceByName(
  options: readonly AntigravityAcpConfigOption["options"][number][],
  availableModels: readonly AntigravityAcpAvailableModel[],
  baseIdsWithVariants: ReadonlySet<string>,
  name: string,
  expectedBaseId: string,
  mode: "exact" | "base",
): { matched?: AntigravityAcpConfigOption["options"][number]; ambiguous: boolean } {
  const target = name.trim();
  if (!target) return { ambiguous: false };
  if (
    hasCatalogDisplayNameConflict(
      availableModels,
      baseIdsWithVariants,
      target,
      expectedBaseId,
      mode,
    )
  ) {
    return { ambiguous: true };
  }
  const matches = options.filter((choice) => choice.name.trim() === target);
  if (matches.length === 1 && matches[0]) return { matched: matches[0], ambiguous: false };
  return { ambiguous: matches.length > 1 };
}

function findBakedInVariants(
  options: readonly AntigravityAcpConfigOption["options"][number][],
  baseId: string,
): readonly AntigravityAcpConfigOption["options"][number][] {
  return options.filter((choice) => {
    const separator = choice.value[baseId.length];
    return (
      choice.value.startsWith(baseId) &&
      (separator === "-" || separator === ":") &&
      /^(?:low|medium|high|xhigh)$/u.test(choice.value.slice(baseId.length + 1))
    );
  });
}

function findBakedInOption(
  options: readonly AntigravityAcpConfigOption["options"][number][],
  baseId: string,
  effort: HarnessThinkingOptionId,
): AntigravityAcpConfigOption["options"][number] | undefined {
  return options.find(
    (choice) => choice.value === `${baseId}-${effort}` || choice.value === `${baseId}:${effort}`,
  );
}

interface AcpSelectionContext {
  readonly options: readonly AntigravityAcpConfigOption["options"][number][];
  readonly availableModels: readonly AntigravityAcpAvailableModel[];
  readonly baseIdsWithVariants: ReadonlySet<string>;
  readonly requestedModelId: string;
  readonly requestedThinking: HarnessThinkingOptionId | undefined;
  readonly split: {
    modelRef: HarnessModelRef;
    effort?: HarnessThinkingOptionId;
  };
  readonly isRequestedBaseModel: boolean;
  readonly hasExplicitEffortConflict: boolean;
  readonly requestedGroupEntries: readonly AntigravityAcpAvailableModel[];
  readonly splitGroupEntries: readonly AntigravityAcpAvailableModel[];
  readonly splitOfferedEfforts: ReadonlySet<HarnessThinkingOptionId>;
}

function resolveExactOptionSelection(
  context: AcpSelectionContext,
): AntigravityAcpModelResolution | undefined {
  const {
    options,
    requestedModelId,
    requestedThinking,
    split,
    hasExplicitEffortConflict,
    splitGroupEntries,
  } = context;
  const exactOption = options.find((choice) => choice.value === requestedModelId);
  if (!exactOption) return undefined;
  if (!hasExplicitEffortConflict || !requestedThinking) {
    return { targetValue: exactOption.value, bakedInThinking: false };
  }
  const siblingBaked = findBakedInOption(options, split.modelRef.id, requestedThinking);
  if (siblingBaked) {
    return { targetValue: siblingBaked.value, bakedInThinking: true };
  }
  const requestedTrimmed = requestedModelId.trim();
  const hasSiblingCatalogEntry = splitGroupEntries.some(
    (entry) => entry.modelId.trim() !== requestedTrimmed,
  );
  const isBakedInExactOption =
    requestedModelId.includes(":") ||
    options.some((choice) => choice.value === split.modelRef.id) ||
    findBakedInVariants(options, split.modelRef.id).length > 1 ||
    hasSiblingCatalogEntry;
  if (!isBakedInExactOption) {
    return { targetValue: exactOption.value, bakedInThinking: false };
  }
  return undefined;
}

function resolveExplicitEffortOverride(context: AcpSelectionContext): {
  handled: boolean;
  resolution?: AntigravityAcpModelResolution;
} {
  const {
    options,
    availableModels,
    baseIdsWithVariants,
    requestedThinking,
    split,
    hasExplicitEffortConflict,
    splitGroupEntries,
  } = context;
  if (!hasExplicitEffortConflict || !requestedThinking) {
    return { handled: false };
  }
  const bakedOverride = findBakedInOption(options, split.modelRef.id, requestedThinking);
  if (bakedOverride) {
    return {
      handled: true,
      resolution: { targetValue: bakedOverride.value, bakedInThinking: true },
    };
  }
  if (splitGroupEntries.length === 0) {
    return { handled: false };
  }
  const matchingEntries = splitGroupEntries.filter(
    (entry) => catalogEntryEffortForBase(entry, split.modelRef.id) === requestedThinking,
  );
  if (matchingEntries.length !== 1 || !matchingEntries[0]) {
    return { handled: true };
  }
  const targetRawName = matchingEntries[0].name.trim();
  const targetExactMatch = matchModelChoiceByName(
    options,
    availableModels,
    baseIdsWithVariants,
    targetRawName,
    split.modelRef.id,
    "exact",
  );
  if (targetExactMatch.matched) {
    const bakedIn =
      stripEffortLabel(targetRawName) !== targetRawName ||
      Boolean(safeSplitAntigravityModelAndEffort(targetExactMatch.matched.value)?.effort);
    return {
      handled: true,
      resolution: {
        targetValue: targetExactMatch.matched.value,
        bakedInThinking: bakedIn,
      },
    };
  }
  if (!targetExactMatch.ambiguous) {
    const targetBaseName = stripEffortLabel(targetRawName);
    if (targetBaseName !== targetRawName) {
      const targetBaseMatch = matchModelChoiceByName(
        options,
        availableModels,
        baseIdsWithVariants,
        targetBaseName,
        split.modelRef.id,
        "base",
      );
      if (targetBaseMatch.matched) {
        return {
          handled: true,
          resolution: {
            targetValue: targetBaseMatch.matched.value,
            bakedInThinking: false,
          },
        };
      }
    }
  }
  return { handled: true };
}

function resolveExactAvailableSelection(context: AcpSelectionContext): {
  resolution?: AntigravityAcpModelResolution;
  ambiguous: boolean;
} {
  const {
    options,
    availableModels,
    baseIdsWithVariants,
    requestedModelId,
    split,
    isRequestedBaseModel,
  } = context;
  const exactAvailable = availableModels.find((entry) => entry.modelId === requestedModelId);
  if (!exactAvailable) return { ambiguous: false };
  const expectedBaseId = catalogEntryBaseId(exactAvailable, baseIdsWithVariants);
  if (!expectedBaseId) return { ambiguous: false };

  const rawName = exactAvailable.name.trim();
  const exactNameMatch = matchModelChoiceByName(
    options,
    availableModels,
    baseIdsWithVariants,
    rawName,
    expectedBaseId,
    "exact",
  );
  if (exactNameMatch.matched) {
    const bakedIn =
      !isRequestedBaseModel &&
      Boolean(split.effort) &&
      (stripEffortLabel(rawName) !== rawName ||
        Boolean(safeSplitAntigravityModelAndEffort(exactNameMatch.matched.value)?.effort));
    return {
      ambiguous: false,
      resolution: {
        targetValue: exactNameMatch.matched.value,
        ...(!bakedIn && !isRequestedBaseModel && split.effort
          ? { impliedThinking: split.effort }
          : {}),
        bakedInThinking: bakedIn,
      },
    };
  }
  if (exactNameMatch.ambiguous) {
    return { ambiguous: true };
  }
  const baseName = stripEffortLabel(rawName);
  if (baseName !== rawName) {
    const baseNameMatch = matchModelChoiceByName(
      options,
      availableModels,
      baseIdsWithVariants,
      baseName,
      expectedBaseId,
      "base",
    );
    if (baseNameMatch.matched) {
      return {
        ambiguous: false,
        resolution: {
          targetValue: baseNameMatch.matched.value,
          ...(!isRequestedBaseModel && split.effort ? { impliedThinking: split.effort } : {}),
          bakedInThinking: false,
        },
      };
    }
    if (baseNameMatch.ambiguous) {
      return { ambiguous: true };
    }
  }
  return { ambiguous: false };
}

function resolveGroupedCatalogSelection(
  context: AcpSelectionContext,
): AntigravityAcpModelResolution | undefined {
  const {
    options,
    availableModels,
    baseIdsWithVariants,
    requestedModelId,
    requestedThinking,
    split,
    requestedGroupEntries,
    splitGroupEntries,
  } = context;
  const matchedRequestedGroup = requestedGroupEntries.length > 0;
  const groupEntries = matchedRequestedGroup ? requestedGroupEntries : splitGroupEntries;
  const expectedBaseId = matchedRequestedGroup ? requestedModelId : split.modelRef.id;
  if (groupEntries.length === 0) return undefined;

  const impliedThinking = !matchedRequestedGroup ? split.effort : undefined;
  const targetEffort = requestedThinking ?? impliedThinking;
  const offeredEfforts = collectGroupEfforts(groupEntries, expectedBaseId);

  // Reject retired effort suffixes on the requested ID itself (e.g. `1-3/foo:high` when only
  // `low` and `medium` remain). Base-ID requests targeting a non-baked grouped option stay
  // eligible so session open can degrade stale `requestedThinking` via `#resolveThinkingChoice`.
  if (
    !matchedRequestedGroup &&
    targetEffort &&
    offeredEfforts.size > 0 &&
    !offeredEfforts.has(targetEffort)
  ) {
    return undefined;
  }

  const baseNames = new Set(groupEntries.map((entry) => stripEffortLabel(entry.name)));
  if (baseNames.size === 1) {
    const [baseName] = baseNames;
    const baseNameMatch = baseName
      ? matchModelChoiceByName(
          options,
          availableModels,
          baseIdsWithVariants,
          baseName,
          expectedBaseId,
          "base",
        )
      : undefined;
    if (baseNameMatch?.matched) {
      return {
        targetValue: baseNameMatch.matched.value,
        ...(impliedThinking && !requestedThinking ? { impliedThinking } : {}),
        bakedInThinking: false,
      };
    }
  }

  if (targetEffort && offeredEfforts.size > 0 && !offeredEfforts.has(targetEffort)) {
    return undefined;
  }
  const targetEntry = targetEffort
    ? (() => {
        const matching = groupEntries.filter(
          (entry) => catalogEntryEffortForBase(entry, expectedBaseId) === targetEffort,
        );
        return matching.length === 1 ? matching[0] : undefined;
      })()
    : groupEntries.length === 1
      ? groupEntries[0]
      : undefined;
  if (!targetEntry) return undefined;

  const targetEntryEffort = catalogEntryEffortForBase(targetEntry, expectedBaseId);
  const targetNameMatch = matchModelChoiceByName(
    options,
    availableModels,
    baseIdsWithVariants,
    targetEntry.name,
    expectedBaseId,
    "exact",
  );
  if (!targetNameMatch.matched) return undefined;
  return {
    targetValue: targetNameMatch.matched.value,
    bakedInThinking: Boolean(targetEntryEffort),
  };
}

/**
 * Resolves a Host Model ID (base, effort-suffixed with `-` or `:`, or ACP-grouped)
 * against the session's ACP `configOptions[id="model"].options`.
 */
export function resolveAntigravityAcpModelSelection(
  options: readonly AntigravityAcpConfigOption["options"][number][],
  availableModels: readonly AntigravityAcpAvailableModel[],
  requestedModelId: string,
  requestedThinking?: HarnessThinkingOptionId,
): AntigravityAcpModelResolution | undefined {
  const split = splitAntigravityModelAndEffort(requestedModelId);
  const requestedVariants = findBakedInVariants(options, requestedModelId);
  const baseIdsWithVariants = collectCatalogBaseIds(availableModels);
  const requestedHasVariantEntries = availableModels.some((entry) =>
    Boolean(catalogEntryEffortForBase(entry, requestedModelId)),
  );
  const isRequestedBaseModel = requestedVariants.length > 0 || requestedHasVariantEntries;
  const requestedGroupEntries = availableModels.filter(
    (entry) => catalogEntryBaseId(entry, baseIdsWithVariants) === requestedModelId,
  );
  const splitGroupEntries =
    !isRequestedBaseModel && split.effort
      ? availableModels.filter(
          (entry) => catalogEntryBaseId(entry, baseIdsWithVariants) === split.modelRef.id,
        )
      : [];
  const splitOfferedEfforts = collectGroupEfforts(splitGroupEntries, split.modelRef.id);
  const hasExplicitEffortConflict =
    !isRequestedBaseModel &&
    Boolean(split.effort) &&
    Boolean(requestedThinking) &&
    requestedThinking !== split.effort;

  const context: AcpSelectionContext = {
    options,
    availableModels,
    baseIdsWithVariants,
    requestedModelId,
    requestedThinking,
    split,
    isRequestedBaseModel,
    hasExplicitEffortConflict,
    requestedGroupEntries,
    splitGroupEntries,
    splitOfferedEfforts,
  };

  const exactOptionResolution = resolveExactOptionSelection(context);
  if (exactOptionResolution) return exactOptionResolution;

  if (
    split.effort &&
    !isRequestedBaseModel &&
    options.some((choice) => choice.value === split.modelRef.id)
  ) {
    const targetEffort = requestedThinking ?? split.effort;
    if (splitOfferedEfforts.size > 0 && !splitOfferedEfforts.has(targetEffort)) {
      return undefined;
    }
    return {
      targetValue: split.modelRef.id,
      ...(requestedThinking ? {} : { impliedThinking: split.effort }),
      bakedInThinking: false,
    };
  }

  // When resuming an effort-suffixed historical ID (e.g. `foo-high`) with an explicit override
  // `requestedThinking` (`low`), resolve against the requested effort first so name matching on
  // the historical `foo-high` entry does not shadow `foo:low` or the grouped option.
  const overrideResult = resolveExplicitEffortOverride(context);
  if (overrideResult.handled) return overrideResult.resolution;

  // Remote/gateway catalogs expose colon-delimited IDs in `agy models` and ACP
  // `models.availableModels` (e.g. `1-3/gemini-4-neon:high`), while ACP `configOptions`
  // groups multi-effort models under slugified display-name values (`gemini-4-neon-·-150agy`).
  const exactAvailableResult = resolveExactAvailableSelection(context);
  if (exactAvailableResult.resolution) return exactAvailableResult.resolution;
  if (!exactAvailableResult.ambiguous) {
    const groupedResolution = resolveGroupedCatalogSelection(context);
    if (groupedResolution) return groupedResolution;
  }

  if (requestedVariants.length > 0) {
    if (requestedThinking) {
      const baked = findBakedInOption(requestedVariants, requestedModelId, requestedThinking);
      if (baked) {
        return { targetValue: baked.value, bakedInThinking: true };
      }
    } else if (requestedVariants.length === 1 && requestedVariants[0]) {
      return { targetValue: requestedVariants[0].value, bakedInThinking: true };
    }
    return undefined;
  }

  if (split.effort && !isRequestedBaseModel) {
    const bakedEffort = requestedThinking ?? split.effort;
    const baked = findBakedInOption(options, split.modelRef.id, bakedEffort);
    if (baked) {
      return { targetValue: baked.value, bakedInThinking: true };
    }
  }

  return undefined;
}
