/** Default-model resolution, thinking-effort scoping, and localized labels for Role UIs. */
import type { ModelCatalog, ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { roleModelDisplayLabel } from "./role-model-speed.ts";

type CatalogModel = ModelProviderGroup["models"][number];
type ModelWithOptionalDefault = CatalogModel & { readonly isDefault?: boolean };

const STANDARD_EFFORT_KEYS = {
  none: "effort.none",
  off: "effort.off",
  auto: "effort.auto",
  minimal: "effort.minimal",
  low: "effort.low",
  medium: "effort.medium",
  high: "effort.high",
  xhigh: "effort.xhigh",
  max: "effort.max",
  ultra: "effort.ultra",
} as const;

type StandardEffortId = keyof typeof STANDARD_EFFORT_KEYS;

function isStandardEffortId(value: string): value is StandardEffortId {
  return Object.hasOwn(STANDARD_EFFORT_KEYS, value);
}

/** Resolve the effective default Model for a Harness: `defaultModelId` -> `isDefault` -> first model. */
export function resolveDefaultRoleModel(
  availableModels: readonly CatalogModel[],
  defaultModelId?: string,
): CatalogModel | undefined {
  if (defaultModelId !== undefined && defaultModelId.length > 0) {
    const matched =
      availableModels.find((candidate) => candidate.id === defaultModelId) ??
      availableModels.find((candidate) => candidate.fastModel === defaultModelId);
    if (matched !== undefined) return matched;
  }
  const markedDefault = availableModels.find(
    (candidate) => (candidate as ModelWithOptionalDefault).isDefault === true,
  );
  return markedDefault ?? availableModels[0];
}

/** Resolve thinking efforts for a Role's selected model (or the Harness default when `model` is empty). */
export function resolveRoleThinkingEfforts(
  availableModels: readonly CatalogModel[],
  model: string,
  defaultModelId?: string,
) {
  const target =
    model.length > 0
      ? (availableModels.find((candidate) => candidate.id === model) ??
        availableModels.find((candidate) => candidate.fastModel === model))
      : resolveDefaultRoleModel(availableModels, defaultModelId);
  return target?.reasoning?.efforts ?? [];
}

/**
 * Decide the next `thinkingOptionId` after the user changes the Model dropdown.
 * Switching back to Default (`""`) preserves the selected effort unless the resolved
 * default model explicitly declares `reasoning.efforts` that exclude it.
 */
export function nextThinkingOptionIdForModelChange(
  availableModels: readonly CatalogModel[],
  nextModelId: string,
  currentThinkingOptionId: string,
  defaultModelId?: string,
): string {
  if (currentThinkingOptionId.length === 0) return "";
  if (nextModelId.length === 0) {
    const defaultEfforts = resolveDefaultRoleModel(availableModels, defaultModelId)?.reasoning
      ?.efforts;
    if (
      defaultEfforts !== undefined &&
      defaultEfforts.length > 0 &&
      !defaultEfforts.some((effort) => effort.id === currentThinkingOptionId)
    ) {
      return "";
    }
    return currentThinkingOptionId;
  }
  const nextModel =
    availableModels.find((candidate) => candidate.id === nextModelId) ??
    availableModels.find((candidate) => candidate.fastModel === nextModelId);
  if (
    nextModel !== undefined &&
    !(nextModel.reasoning?.efforts.some((effort) => effort.id === currentThinkingOptionId) ?? false)
  ) {
    return "";
  }
  return currentThinkingOptionId;
}

/** Resolve the display label for a Harness's default model. */
export function resolveDefaultRoleModelLabel(
  group: ModelProviderGroup | undefined,
  catalog?: ModelCatalog | null,
): string | undefined {
  if (group === undefined) return undefined;
  const explicitLabel = group.defaultModelLabel?.trim();
  if (explicitLabel) return explicitLabel;
  if (group.defaultModelId !== undefined && group.defaultModelId.length > 0) {
    return (
      roleModelDisplayLabel(group.models, group.defaultModelId) ??
      group.models.find((item) => item.id === group.defaultModelId)?.name ??
      group.defaultModelId
    );
  }
  if (group.models.length === 0) return undefined;
  const rememberedId = catalog?.rememberedSelections?.[group.id]?.model;
  if (rememberedId !== undefined) {
    const remembered = roleModelDisplayLabel(group.models, rememberedId);
    if (remembered !== undefined) return remembered;
  }
  if (catalog?.default?.provider === group.id) {
    const catalogDefault = roleModelDisplayLabel(group.models, catalog.default.model);
    if (catalogDefault !== undefined) return catalogDefault;
  }
  return resolveDefaultRoleModel(group.models, group.defaultModelId)?.name;
}

/** Format a thinking effort ID into a localized Role UI label, falling back to catalog name or raw ID. */
export function formatRoleThinkingEffortLabel(
  effortId: string,
  fallbackName: string | undefined,
  t: TranslateNS<"codexhostRoles">,
): string {
  const normalized = effortId.trim().toLowerCase();
  if (isStandardEffortId(normalized)) {
    return t(STANDARD_EFFORT_KEYS[normalized]);
  }
  const trimmedFallback = fallbackName?.trim();
  return trimmedFallback && trimmedFallback.length > 0 ? trimmedFallback : effortId;
}
