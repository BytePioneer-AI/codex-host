/** Cold-boot localStorage snapshot for the local Host model catalog (display/capability metadata only). */

import type {
  ModelCatalog,
  ModelCatalogModel,
  ModelCatalogNotInstalled,
  ModelProviderGroup,
  ModelReasoning,
  ModelReasoningEffort,
  ModelSelection,
} from "@deepseek-ai/dsh-api-session-controller/types";

const SNAPSHOT_KEY_PREFIX = "codexhost:model-catalog:v1";
const SNAPSHOT_VERSION = 1;

export interface PersistedCatalogSnapshot {
  readonly hostHome: string | null;
  readonly catalog: ModelCatalog;
}

interface StoredCatalogEnvelope {
  readonly version: typeof SNAPSHOT_VERSION;
  readonly hostHome: string | null;
  readonly savedAt: number;
  readonly catalog: ModelCatalog;
}

function storageOrigin(): string {
  try {
    if (typeof location !== "undefined" && typeof location.origin === "string" && location.origin) {
      return location.origin;
    }
  } catch {
    /* Non-browser or restricted environment. */
  }
  return "default";
}

function snapshotKey(): string {
  return `${SNAPSHOT_KEY_PREFIX}:${storageOrigin()}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function sanitizeSelection(value: unknown): ModelSelection | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.provider !== "string" || typeof value.model !== "string") return undefined;
  if (value.reasoningEffort !== undefined && typeof value.reasoningEffort !== "string") {
    return undefined;
  }
  return {
    provider: value.provider,
    model: value.model,
    ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }),
  };
}

function sanitizeReasoning(value: unknown): ModelReasoning | undefined {
  if (!isRecord(value) || !Array.isArray(value.efforts)) return undefined;
  const efforts: ModelReasoningEffort[] = [];
  for (const raw of value.efforts) {
    if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.name !== "string") {
      return undefined;
    }
    efforts.push({
      id: raw.id,
      name: raw.name,
      ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    });
  }
  return {
    efforts,
    ...(typeof value.defaultEffort === "string" ? { defaultEffort: value.defaultEffort } : {}),
  };
}

function sanitizeModel(value: unknown): ModelCatalogModel | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string") {
    return undefined;
  }
  const reasoning = value.reasoning === undefined ? undefined : sanitizeReasoning(value.reasoning);
  if (value.reasoning !== undefined && reasoning === undefined) return undefined;
  return {
    id: value.id,
    name: value.name,
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    ...(typeof value.fastModel === "string" ? { fastModel: value.fastModel } : {}),
    ...(typeof value.ultrafastModel === "string" ? { ultrafastModel: value.ultrafastModel } : {}),
    ...(reasoning === undefined ? {} : { reasoning }),
  };
}

function sanitizeGroup(value: unknown): ModelProviderGroup | undefined {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    !Array.isArray(value.models)
  ) {
    return undefined;
  }
  const models: ModelCatalogModel[] = [];
  for (const rawModel of value.models) {
    const model = sanitizeModel(rawModel);
    if (model === undefined) return undefined;
    models.push(model);
  }
  return {
    id: value.id,
    name: value.name,
    ...(typeof value.defaultModelId === "string" ? { defaultModelId: value.defaultModelId } : {}),
    ...(typeof value.defaultModelLabel === "string"
      ? { defaultModelLabel: value.defaultModelLabel }
      : {}),
    models,
  };
}

function sanitizeNotInstalled(value: unknown): readonly ModelCatalogNotInstalled[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: ModelCatalogNotInstalled[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.name !== "string") {
      return undefined;
    }
    items.push({
      id: raw.id,
      name: raw.name,
      ...(typeof raw.installUrl === "string" ? { installUrl: raw.installUrl } : {}),
    });
  }
  return items;
}

function sanitizeCatalog(value: unknown): ModelCatalog | undefined {
  if (!isRecord(value) || !Array.isArray(value.groups) || !isStringArray(value.routableProviders)) {
    return undefined;
  }
  const groups: ModelProviderGroup[] = [];
  for (const rawGroup of value.groups) {
    const group = sanitizeGroup(rawGroup);
    if (group === undefined) return undefined;
    groups.push(group);
  }
  if (groups.length === 0) return undefined;

  const defaultSelection =
    value.default === undefined ? undefined : sanitizeSelection(value.default);
  if (value.default !== undefined && defaultSelection === undefined) return undefined;

  let rememberedSelections: Record<string, ModelSelection> | undefined;
  if (isRecord(value.rememberedSelections)) {
    rememberedSelections = {};
    for (const [key, rawSelection] of Object.entries(value.rememberedSelections)) {
      const selection = sanitizeSelection(rawSelection);
      if (selection !== undefined) rememberedSelections[key] = selection;
    }
  }

  let modelFavorites: Record<string, readonly string[]> | undefined;
  if (isRecord(value.modelFavorites)) {
    modelFavorites = {};
    for (const [key, ids] of Object.entries(value.modelFavorites)) {
      if (isStringArray(ids)) modelFavorites[key] = [...ids];
    }
  }

  const notInstalled =
    value.notInstalled === undefined ? undefined : sanitizeNotInstalled(value.notInstalled);

  return {
    ...(defaultSelection === undefined ? {} : { default: defaultSelection }),
    routableProviders: [...value.routableProviders],
    groups,
    // Transient provider failures are never persisted across page reloads.
    failures: [],
    ...(notInstalled === undefined ? {} : { notInstalled }),
    ...(isStringArray(value.harnessOrder) ? { harnessOrder: [...value.harnessOrder] } : {}),
    ...(isStringArray(value.moreHarnesses) ? { moreHarnesses: [...value.moreHarnesses] } : {}),
    ...(rememberedSelections === undefined ? {} : { rememberedSelections }),
    ...(modelFavorites === undefined ? {} : { modelFavorites }),
    ...(typeof value.preferencesAvailable === "boolean"
      ? { preferencesAvailable: value.preferencesAvailable }
      : {}),
  };
}

/**
 * Read the persisted local catalog snapshot for the current origin.
 * When `expectedHostHome` is already known, mismatched Host snapshots are rejected.
 */
export function readCatalogSnapshot(
  expectedHostHome?: string,
): PersistedCatalogSnapshot | undefined {
  try {
    if (typeof localStorage === "undefined") return undefined;
    const raw = localStorage.getItem(snapshotKey());
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== SNAPSHOT_VERSION) return undefined;
    const hostHome =
      parsed.hostHome === null
        ? null
        : typeof parsed.hostHome === "string" && parsed.hostHome.length > 0
          ? parsed.hostHome
          : undefined;
    if (hostHome === undefined) return undefined;
    if (expectedHostHome !== undefined && hostHome !== expectedHostHome) return undefined;
    const catalog = sanitizeCatalog(parsed.catalog);
    if (catalog === undefined) return undefined;
    return { hostHome, catalog };
  } catch {
    return undefined;
  }
}

/** Persist a sanitized local Host catalog snapshot for fast cold-boot hydration. */
export function writeCatalogSnapshot(catalog: ModelCatalog, hostHome: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    const sanitized = sanitizeCatalog(catalog);
    if (sanitized === undefined) return;
    const normalizedHostHome = hostHome !== null && hostHome.length > 0 ? hostHome : null;
    let catalogToPersist = sanitized;
    if (catalog.failures.length > 0) {
      const existing = readCatalogSnapshot();
      if (existing !== undefined && existing.hostHome === normalizedHostHome) {
        const failedIds = new Set(catalog.failures.map((failure) => failure.id));
        const presentGroupIds = new Set(sanitized.groups.map((group) => group.id));
        const notInstalledIds = new Set((sanitized.notInstalled ?? []).map((item) => item.id));
        const preservedGroups = existing.catalog.groups.filter(
          (group) =>
            failedIds.has(group.id) &&
            !presentGroupIds.has(group.id) &&
            !notInstalledIds.has(group.id),
        );
        if (preservedGroups.length > 0) {
          const existingRoutable = new Set(existing.catalog.routableProviders);
          const nextRoutable = new Set(sanitized.routableProviders);
          for (const group of preservedGroups) {
            if (existingRoutable.has(group.id)) nextRoutable.add(group.id);
          }
          catalogToPersist = {
            ...sanitized,
            groups: [...sanitized.groups, ...preservedGroups],
            routableProviders: [...nextRoutable],
          };
        }
      }
    }
    const envelope: StoredCatalogEnvelope = {
      version: SNAPSHOT_VERSION,
      hostHome: normalizedHostHome,
      savedAt: Date.now(),
      catalog: catalogToPersist,
    };
    localStorage.setItem(snapshotKey(), JSON.stringify(envelope));
  } catch {
    /* Private browsing, storage quota, or non-browser environments simply skip persistence. */
  }
}

/** Remove the persisted snapshot for the current origin (e.g. after a confirmed Host switch). */
export function clearCatalogSnapshot(): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(snapshotKey());
  } catch {
    /* Ignore storage errors. */
  }
}
