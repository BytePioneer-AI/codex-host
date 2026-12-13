/** Split a Role's model selection into a base Model row and a speed, and compose it back. */
import { harnessModelRefFromKey, harnessModelRefKey } from "@codexhost/shared-contracts";
import type { ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";

type CatalogModel = ModelProviderGroup["models"][number];

export type RoleModelSpeed = "standard" | "fast" | "ultrafast";

export interface RoleModelSelectionParts {
  /** Selection key of the base Model row; empty for the Harness default. */
  readonly baseKey: string;
  readonly speed: RoleModelSpeed;
}

/** Fallback for keys outside the catalog: only tiered Refs carry a readable speed. */
function splitTieredKey(key: string): RoleModelSelectionParts {
  try {
    const ref = harnessModelRefFromKey(key);
    if (ref.serviceTier === undefined) return { baseKey: key, speed: "standard" };
    return {
      baseKey: harnessModelRefKey({ id: ref.id }),
      speed: ref.serviceTier === "priority" ? "fast" : "ultrafast",
    };
  } catch {
    return { baseKey: key, speed: "standard" };
  }
}

/**
 * Resolve a selection key against the Harness catalog. Fast and Ultrafast
 * variants map back to the base Model that advertises them.
 */
export function splitRoleModelKey(
  models: readonly CatalogModel[],
  key: string,
): RoleModelSelectionParts {
  if (key.length === 0) return { baseKey: "", speed: "standard" };
  const ultrafastOwner = models.find((model) => model.ultrafastModel === key);
  if (ultrafastOwner !== undefined) return { baseKey: ultrafastOwner.id, speed: "ultrafast" };
  if (models.some((model) => model.id === key)) return { baseKey: key, speed: "standard" };
  const fastOwner = models.find((model) => model.fastModel === key);
  if (fastOwner !== undefined) return { baseKey: fastOwner.id, speed: "fast" };
  return splitTieredKey(key);
}

/** Speeds the base Model supports besides standard, in display order. */
export function roleModelSpeedOptions(model: CatalogModel | undefined): RoleModelSpeed[] {
  if (model === undefined) return [];
  return [
    ...(model.fastModel !== undefined ? (["fast"] as const) : []),
    ...(model.ultrafastModel !== undefined ? (["ultrafast"] as const) : []),
  ];
}

/** Selection key for the base Model at the requested speed. */
export function composeRoleModelKey(
  models: readonly CatalogModel[],
  { baseKey, speed }: RoleModelSelectionParts,
): string {
  if (baseKey.length === 0 || speed === "standard") return baseKey;
  const model = models.find((candidate) => candidate.id === baseKey);
  const variant = speed === "fast" ? model?.fastModel : model?.ultrafastModel;
  if (variant !== undefined) return variant;
  // Outside the catalog only tiered Refs can express a speed.
  try {
    return harnessModelRefKey({
      ...harnessModelRefFromKey(baseKey),
      serviceTier: speed === "fast" ? "priority" : "ultrafast",
    });
  } catch {
    return baseKey;
  }
}

/** Base Model rows for a Role; Ultrafast variants are chosen through the speed control. */
export function roleBaseModels(models: readonly CatalogModel[]): CatalogModel[] {
  const variants = new Set(models.flatMap((model) => model.ultrafastModel ?? []));
  return models.filter((model) => !variants.has(model.id));
}

const SPEED_LABELS: Record<Exclude<RoleModelSpeed, "standard">, string> = {
  fast: "Fast",
  ultrafast: "Ultrafast",
};

/** Display name such as `GPT-5.4 · Fast`; undefined when the key is unknown to the catalog. */
export function roleModelDisplayLabel(
  models: readonly CatalogModel[],
  key: string,
): string | undefined {
  const { baseKey, speed } = splitRoleModelKey(models, key);
  const name = models.find((model) => model.id === baseKey)?.name;
  if (name === undefined) return undefined;
  return speed === "standard" ? name : `${name} · ${SPEED_LABELS[speed]}`;
}

export function roleModelSpeedLabel(speed: Exclude<RoleModelSpeed, "standard">): string {
  return SPEED_LABELS[speed];
}
