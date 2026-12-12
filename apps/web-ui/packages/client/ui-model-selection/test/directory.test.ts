import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type {
  ModelCatalog,
  ModelSelectionProjection,
} from "@deepseek-ai/dsh-api-session-controller/types";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { describe, expect, it } from "vitest";
import type { ModelCatalogDirectory } from "../src/client/catalog.ts";
import { ModelDirectory } from "../src/client/directory.ts";
import { roleModelSelection } from "../src/client/roles.ts";

const catalogValue: ModelCatalog = {
  default: { provider: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium" },
  groups: [
    {
      id: "codex",
      name: "Codex",
      models: [
        {
          id: "gpt-6.2-sol",
          name: "GPT-6.2-Sol",
          reasoning: {
            efforts: [{ id: "medium", name: "Medium" }],
            defaultEffort: "medium",
          },
        },
      ],
    },
    {
      id: "antigravity-cli",
      name: "Antigravity CLI",
      models: [
        {
          id: "gemini-4-neon",
          name: "Gemini 4 Neon",
          reasoning: {
            efforts: [{ id: "xhigh", name: "XHigh" }],
            defaultEffort: "xhigh",
          },
        },
      ],
    },
  ],
  routableProviders: ["codex", "antigravity-cli"],
  failures: [],
  notInstalled: [],
};

function makeCatalog(): ModelCatalogDirectory {
  const store = createSnapshotStore({
    value: catalogValue,
    status: "ready" as const,
    error: null,
  });
  return {
    store,
    load: async () => catalogValue,
    reasoningFor: (selection) =>
      catalogValue.groups
        .find((g) => g.id === selection.provider)
        ?.models.find((m) => m.id === selection.model)?.reasoning,
  } as unknown as ModelCatalogDirectory;
}

describe("ModelDirectory non-blank projection handling", () => {
  it("never falls back to the blank-draft Codex default while a non-blank thread's modelSelection is unset", () => {
    const projected = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: null,
      next: null,
    });
    const directory = new ModelDirectory(
      { selectModel: async () => ({ ok: true, value: { selected: catalogValue.default! } }) },
      SessionId("thread-role-1"),
      () => true,
      makeCatalog(),
      projected,
      () => false,
    );

    expect(directory.store.getSnapshot()).toMatchObject({
      isBlank: false,
      status: "loading",
      current: null,
      boundHarnessId: null,
    });

    const roleSelection = {
      provider: "antigravity-cli",
      model: "gemini-4-neon",
      reasoningEffort: "xhigh",
    };
    projected.set({ lastUsed: roleSelection, next: roleSelection });

    expect(directory.store.getSnapshot()).toMatchObject({
      isBlank: false,
      status: "ready",
      current: roleSelection,
      boundHarnessId: "antigravity-cli",
      routable: true,
    });

    directory.dispose();
  });

  it("still uses the catalog default for a blank draft with empty modelSelection", () => {
    const projected = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: null,
      next: null,
    });
    const directory = new ModelDirectory(
      { selectModel: async () => ({ ok: true, value: { selected: catalogValue.default! } }) },
      SessionId("draft-1"),
      () => true,
      makeCatalog(),
      projected,
      () => true,
    );

    expect(directory.store.getSnapshot()).toMatchObject({
      isBlank: true,
      status: "ready",
      current: catalogValue.default,
      boundHarnessId: null,
    });

    directory.dispose();
  });

  it("drops stale role thinkingOptionId when the target model in the catalog has no reasoning efforts", () => {
    const group = {
      id: "antigravity",
      name: "Antigravity",
      models: [
        { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
        {
          id: "gemini-3.1-pro",
          name: "Gemini 3.1 Pro",
          reasoning: { efforts: [{ id: "high", name: "High" }], defaultEffort: "high" },
        },
      ],
    };
    expect(
      roleModelSelection(
        { harnessId: "antigravity", model: "orchestrator-neon", thinkingOptionId: "high" },
        group,
      ),
    ).toEqual({
      provider: "antigravity",
      model: "orchestrator-neon",
    });
    expect(
      roleModelSelection({ harnessId: "antigravity", thinkingOptionId: "high" }, group),
    ).toEqual({
      provider: "antigravity",
      model: "orchestrator-neon",
    });
  });

  it("drops retainedEffort when the selected model is routable without reasoning metadata, and keeps it only when unroutable", () => {
    const withUnreasoned: ModelCatalog = {
      ...catalogValue,
      groups: [
        ...catalogValue.groups,
        {
          id: "hermes",
          name: "Hermes",
          models: [{ id: "google-ai-ultra:gemini-4-neon", name: "Gemini 4 Neon" }],
        },
      ],
      routableProviders: [...catalogValue.routableProviders, "hermes"],
    };
    const catalogStore = createSnapshotStore({
      value: withUnreasoned,
      status: "ready" as const,
      error: null,
    });
    const catalog = {
      store: catalogStore,
      load: async () => withUnreasoned,
      reasoningFor: (selection: { provider: string; model: string }) =>
        withUnreasoned.groups
          .find((g) => g.id === selection.provider)
          ?.models.find((m) => m.id === selection.model)?.reasoning,
    } as unknown as ModelCatalogDirectory;

    const routableSelection = {
      provider: "hermes",
      model: "google-ai-ultra:gemini-4-neon",
      reasoningEffort: "high",
    };
    const projected = createSnapshotStore<ModelSelectionProjection | undefined>({
      lastUsed: routableSelection,
      next: routableSelection,
    });
    const directory = new ModelDirectory(
      { selectModel: async () => ({ ok: true, value: { selected: routableSelection } }) },
      SessionId("thread-hermes-1"),
      () => true,
      catalog,
      projected,
      () => false,
    );

    expect(directory.store.getSnapshot()).toMatchObject({
      current: routableSelection,
      routable: true,
    });
    expect(directory.store.getSnapshot().retainedEffort).toBeUndefined();

    const unroutableSelection = {
      provider: "hermes",
      model: "google-ai-ultra:retired-model",
      reasoningEffort: "high",
    };
    projected.set({ lastUsed: unroutableSelection, next: unroutableSelection });

    expect(directory.store.getSnapshot()).toMatchObject({
      current: unroutableSelection,
      routable: false,
      retainedEffort: "high",
    });

    directory.dispose();
  });
});
