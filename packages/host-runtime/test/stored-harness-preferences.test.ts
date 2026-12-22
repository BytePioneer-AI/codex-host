import { expect, it } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import {
  harnessIdSchema,
  harnessModelCatalogSchema,
  harnessPreferenceValuesSchema,
  harnessThinkingOptionIdSchema,
} from "@codexhost/shared-contracts";
import { storedPreferenceModelMigration } from "../src/stored-harness-preferences.js";

it("retries each selection category independently across legacy markers, outages and unobserved Models", async () => {
  const id = "cursor-cli";
  let ready = false;
  let available = false;
  let active = false;
  let recognized = false;
  const adapter = new FakeHarnessAdapter(harnessIdSchema.parse(id));
  Object.assign(adapter, {
    normalizeStoredModelRef: (ref: { id: string }) =>
      ref.id === "old" ? adapter.catalog.models[1]?.ref : undefined,
    normalizeStoredThinkingOptionId: async (
      value: string,
      _catalog: unknown,
      model?: { id: string },
    ) =>
      value === "old-high"
        ? harnessThinkingOptionIdSchema.parse("high")
        : recognized && model?.id === "second" && value === "old-low"
          ? harnessThinkingOptionIdSchema.parse("low")
          : undefined,
  });
  const input = {
    catalogs: new WeakMap(),
    adapters: new Map([[id, adapter]]),
    loadAdapters: async () => {
      if (!ready) throw new Error("offline");
    },
    inspectCodex: async () => undefined,
  };
  const values = harnessPreferenceValuesSchema.parse({
    favorites: { [id]: ["old", "second"] },
    newThread: { byHarness: { [id]: { model: { id: "old" }, thinkingOptionId: "old-low" } } },
    delegation: { byHarness: { [id]: { thinkingOptionId: "old-high" } } },
  });
  const migrated = new Set([id]);
  const original = structuredClone(values);
  const migrate = storedPreferenceModelMigration({
    ...input,
    migrationVersions: { model: { [id]: 2 }, thinking: { [id]: 1 } },
  });
  const retry = async () => {
    Object.assign(adapter, {
      catalog: harnessModelCatalogSchema.parse({
        defaultModel: { id: "first" },
        thinkingOptionsScope: "activeModel",
        models: [
          { ref: { id: "first" }, label: "First", supportedThinkingOptionIds: ["high"] },
          ...(available
            ? [
                {
                  ref: { id: "second" },
                  label: "Second",
                  ...(active ? { supportedThinkingOptionIds: ["low"] } : {}),
                },
              ]
            : []),
        ],
        thinkingOptions: [
          { id: "high", label: "High" },
          { id: "low", label: "Low" },
        ],
      }),
    });
    await migrate(values, migrated);
  };
  await retry();
  expect(values).toEqual(original);
  expect([...migrated]).toEqual([id]);
  ready = true;
  await storedPreferenceModelMigration(input)(values, migrated);
  expect(values).toEqual(original);
  expect([...migrated]).toEqual([id]);
  await retry();
  expect(values.favorites).toEqual(original.favorites);
  expect(values.delegation?.byHarness[id]).toEqual({ thinkingOptionId: "high" });
  expect([...migrated]).toEqual([id]);
  available = true;
  await retry();
  expect(values.favorites[id]).toEqual(["second"]);
  expect(values.newThread?.byHarness[id]).toEqual({
    model: { id: "second" },
    thinkingOptionId: "old-low",
  });
  expect([...migrated]).toEqual([id, id + ":model:2"]);
  active = true;
  await retry();
  expect(values.newThread?.byHarness[id]?.thinkingOptionId).toBe("old-low");
  expect([...migrated]).toEqual([id, id + ":model:2"]);
  recognized = true;
  await retry();
  expect(values.newThread?.byHarness[id]).toEqual({
    model: { id: "second" },
    thinkingOptionId: "low",
  });
  expect([...migrated]).toEqual([id, id + ":model:2", id + ":thinking:1"]);
});

it.each(["activeModel", "import"])(
  "refreshes Model migration on consecutive reads (%s)",
  async (scenario) => {
    const id = "pi";
    const adapter = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse(id)), {
      normalizeStoredModelRef: () => undefined,
    });
    if (scenario === "activeModel") {
      Object.assign(adapter, {
        catalog: { ...adapter.catalog, thinkingOptionsScope: "activeModel" },
      });
    }
    const migrate = storedPreferenceModelMigration({
      adapters: new Map([[id, adapter]]),
      catalogs: new WeakMap(),
      loadAdapters: async () => undefined,
      inspectCodex: async () => undefined,
    });
    const values = harnessPreferenceValuesSchema.parse({ favorites: { pi: ["retired"] } });
    const migrated = new Set<string>();
    await migrate(values, migrated);
    expect(migrated.size).toBe(0);
    Object.assign(adapter, {
      catalog: harnessModelCatalogSchema.parse({
        models: [
          { ref: { id: "retired" }, label: "Restored" },
          { ref: { id: "added" }, label: "Added" },
        ],
        thinkingOptions: [],
      }),
    });
    if (scenario === "import") values.favorites.pi!.push("added");
    await migrate(values, migrated);
    expect(migrated.has("pi:model:1")).toBe(true);
  },
);
