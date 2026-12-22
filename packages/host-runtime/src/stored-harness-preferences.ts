import type { HarnessAdapter } from "@codexhost/harness-adapter";
import {
  harnessModelRefFromKey,
  harnessModelRefKey,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessPreferenceValues,
} from "@codexhost/shared-contracts";
import {
  normalizeStoredModelRef,
  normalizeStoredSelection,
  storedModelCatalog,
} from "./stored-model-ref.js";

type Versions = Readonly<Record<string, number>>;
const MODEL_MIGRATION_VERSIONS: Versions = {};
const THINKING_MIGRATION_VERSIONS: Versions = {};

export function storedPreferenceModelMigration(input: {
  catalogs?: WeakMap<HarnessAdapter, { catalog: HarnessModelCatalog; until: number }>;
  migrationVersions?: { model?: Versions; thinking?: Versions };
  adapters: ReadonlyMap<string, HarnessAdapter>;
  loadAdapters: () => Promise<void>;
  inspectCodex: () => Promise<HarnessModelCatalog | undefined>;
}) {
  return async (values: HarnessPreferenceValues, migrated: Set<string>) => {
    const defaults = values.newThread?.byHarness ?? {};
    const delegation = values.delegation?.byHarness ?? {};
    const harnesses = new Set([
      ...Object.keys(values.favorites),
      ...Object.keys(defaults),
      ...Object.keys(delegation),
    ]);
    await Promise.all(
      [...harnesses].map(async (id) => {
        const modelVersion =
          input.migrationVersions?.model?.[id] ?? MODEL_MIGRATION_VERSIONS[id] ?? 1;
        const thinkingVersion =
          input.migrationVersions?.thinking?.[id] ?? THINKING_MIGRATION_VERSIONS[id] ?? 0;
        const modelKey = id + ":model:" + modelVersion;
        const thinkingKey = id + ":thinking:" + thinkingVersion;
        const favorites = values.favorites[id];
        const selections = [defaults[id], delegation[id]];
        const migrateModels =
          modelVersion > 0 &&
          !migrated.has(modelKey) &&
          !(modelVersion === 1 && migrated.has(id)) &&
          (favorites?.length || selections.some((value) => value?.model));
        const migrateThinking =
          thinkingVersion > 0 &&
          !migrated.has(thinkingKey) &&
          selections.some((value) => value?.thinkingOptionId);
        if (!migrateModels && !migrateThinking) return;
        const catalog = await (async () => {
          if (id === "codex") return input.inspectCodex();
          await input.loadAdapters();
          const adapter = input.adapters.get(id);
          if (!adapter || !(adapter.normalizeStoredModelRef || migrateThinking || modelVersion > 1))
            return undefined;
          // Reuse a ready catalog across adjacent preference reads without marking misses complete.
          const cached = input.catalogs?.get(adapter);
          if (cached && cached.until > Date.now()) return cached.catalog;
          const catalog = await storedModelCatalog(adapter);
          if (catalog) input.catalogs?.set(adapter, { catalog, until: Date.now() + 1000 });
          return catalog;
        })().catch(() => undefined);
        if (!catalog) return;

        const adapter = input.adapters.get(id);
        let modelsVerified = true;
        let thinkingVerified = true;
        if (migrateModels && favorites?.length) {
          const keys = new Set<string>();
          for (const key of favorites) {
            let ref: HarnessModelRef;
            try {
              ref = harnessModelRefFromKey(key);
            } catch {
              modelsVerified = false;
              keys.add(key);
              continue;
            }
            const model = await normalizeStoredModelRef(ref, catalog, id, adapter);
            if (!model) modelsVerified = false;
            keys.add(model ? harnessModelRefKey(model) : key);
          }
          values.favorites[id] = [...keys];
        }
        for (const saved of selections) {
          if (
            !saved ||
            !((migrateModels && saved.model) || (migrateThinking && saved.thinkingOptionId))
          )
            continue;
          const normalized = await normalizeStoredSelection(
            {
              model: saved.model,
              thinkingOptionId: migrateThinking ? saved.thinkingOptionId : undefined,
            },
            catalog,
            id,
            adapter,
            false,
          );
          if (normalized.unmatchedStoredModel) modelsVerified = false;
          if (migrateModels && normalized.model) saved.model = normalized.model;
          if (migrateThinking && saved.thinkingOptionId) {
            if (normalized.thinkingVerified && normalized.thinkingOptionId)
              saved.thinkingOptionId = normalized.thinkingOptionId;
            else thinkingVerified = false;
          }
        }
        if (migrateModels && modelsVerified) migrated.add(modelKey);
        if (migrateThinking && thinkingVerified) migrated.add(thinkingKey);
      }),
    );
  };
}
