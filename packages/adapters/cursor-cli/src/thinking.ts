import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import {
  catalogModelForRef,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessThinkingOption,
  type HarnessThinkingOptionId,
} from "@codexhost/shared-contracts";
import type { CursorSessionInfo } from "./transport.js";
import {
  decodeLegacyCursorThinkingOptionId,
  encodeCursorThinkingOptionId,
} from "./thinking-codec.js";

const CURSOR_THINKING_MAX_COMBINATIONS = 64;

const choices = (option: SessionConfigOption) =>
  option.type === "select"
    ? option.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options))
    : [];

/**
 * Native parameters Host offers as Thinking although Cursor files them under `model_config`.
 * Cursor's Auto (`auto-smart`) has no thought level; its router preference
 * (`optimize_for`: Intelligence / Balance / Cost) is its only reasoning trade-off.
 */
const CURSOR_THINKING_MODEL_CONFIG_IDS = new Set(["optimize_for"]);

/** Whether a native parameter is presented as Thinking rather than kept in the Model Ref. */
export function isCursorThinkingOption(option: SessionConfigOption): boolean {
  return (
    option.type === "select" &&
    (option.category === "thought_level" ||
      (option.category === "model_config" && CURSOR_THINKING_MODEL_CONFIG_IDS.has(option.id)))
  );
}

export interface CursorThinkingCombination {
  /** Canonical sorted ID for Host contracts and persistence. */
  id: HarnessThinkingOptionId;
  label: string;
  /** Native `[configId, value]` pairs preserved in Cursor's original `configOptions` order. */
  values: Array<[string, string]>;
}

export interface CursorThinkingCatalogResult {
  options: CursorThinkingCombination[];
  combinationLimitExceeded: boolean;
  unrepresentableCount: number;
}

/**
 * Build selectable Cursor Thinking combinations along with overflow diagnostics.
 * Combinations exceeding the 64-option cap or 128-code-unit ID cap are skipped without
 * truncation or hashing, and native `configOptions` execution order stays untouched in `values`.
 */
export function cursorThinkingCatalog(
  options: SessionConfigOption[] | null | undefined,
): CursorThinkingCatalogResult {
  const native = (options ?? []).filter(isCursorThinkingOption);
  if (!native.length) {
    return { options: [], combinationLimitExceeded: false, unrepresentableCount: 0 };
  }
  let combinations: Array<{ values: Array<[string, string]>; labels: string[] }> = [
    { values: [], labels: [] },
  ];
  for (const option of native) {
    const entries = choices(option);
    if (!entries.length) {
      return { options: [], combinationLimitExceeded: false, unrepresentableCount: 0 };
    }
    if (combinations.length * entries.length > CURSOR_THINKING_MAX_COMBINATIONS) {
      return { options: [], combinationLimitExceeded: true, unrepresentableCount: 0 };
    }
    combinations = combinations.flatMap((combination) =>
      entries.map((entry) => ({
        values: [...combination.values, [option.id, entry.value] as [string, string]],
        labels: [
          ...combination.labels,
          native.length > 1 ? `${option.name}: ${entry.name}` : entry.name,
        ],
      })),
    );
  }
  const representable: CursorThinkingCombination[] = [];
  let unrepresentableCount = 0;
  for (const { values, labels } of combinations) {
    const id = encodeCursorThinkingOptionId(values);
    if (id) representable.push({ id, label: labels.join(" / "), values });
    else unrepresentableCount += 1;
  }
  return {
    options: representable,
    combinationLimitExceeded: false,
    unrepresentableCount,
  };
}

/** A Host Thinking choice preserves every native thought-level parameter (e.g. thinking + effort). */
export function cursorThinking(
  options: SessionConfigOption[] | null | undefined,
): CursorThinkingCombination[] {
  return cursorThinkingCatalog(options).options;
}

export function cursorThinkingState(info: CursorSessionInfo) {
  const options = cursorThinking(info.configOptions);
  const current = options.find((entry) =>
    entry.values.every(([id, value]) =>
      info.configOptions?.some((option) => option.id === id && option.currentValue === value),
    ),
  );
  return {
    availableThinkingOptions: options.map(({ id, label }): HarnessThinkingOption => ({
      id,
      label,
    })),
    ...(current ? { effectiveThinkingOptionId: current.id } : {}),
  };
}

/**
 * Map a legacy `cursor.<base64url>` Thinking ID to the target model's canonical Thinking ID.
 * Requires a complete match across all Thinking dimensions; partial combinations are rejected.
 */
export function normalizeStoredCursorThinkingOptionId(
  id: HarnessThinkingOptionId,
  catalog: HarnessModelCatalog,
  model?: HarnessModelRef,
): HarnessThinkingOptionId | undefined {
  let allowedIds: readonly HarnessThinkingOptionId[];
  if (model) {
    const entry = catalogModelForRef(catalog, model);
    if (!entry) return undefined;
    allowedIds = entry.supportedThinkingOptionIds ?? [];
  } else {
    allowedIds = catalog.thinkingOptions.map((option) => option.id);
  }
  if (allowedIds.includes(id)) return id;
  const legacyEntries = decodeLegacyCursorThinkingOptionId(id);
  if (!legacyEntries) return undefined;
  const canonical = encodeCursorThinkingOptionId(legacyEntries);
  if (!canonical) return undefined;
  return allowedIds.includes(canonical) ? canonical : undefined;
}
