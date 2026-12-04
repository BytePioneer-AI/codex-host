import { afterEach, expect, it } from "vitest";
import { modelRef, type CodeBuddyClientFactory } from "@codexhost/adapter-codebuddy";
import { harnessThinkingOptionIdSchema } from "@codexhost/shared-contracts";
import { WorkBuddyAdapter } from "../src/workbuddy-adapter.js";

const adapters: WorkBuddyAdapter[] = [];
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close()));
});

it("preserves rates and per-model Thinking metadata through ACP configuration replies", async () => {
  const models = [
    { modelId: "hy4flash", name: "Hy4 flash", credits: "x0.03", efforts: ["high"] },
    { modelId: "hy4flash-free", name: "Hy4 flash", credits: "x0.00", efforts: ["high"] },
    { modelId: "deepseek", name: "DeepSeek", credits: "x0.00", efforts: ["low", "max"] },
    { modelId: "no-thinking", name: "No Thinking", credits: "x1.0", efforts: [] },
  ];
  const selections: Array<{ id: string; value: string }> = [];
  const clientFactory: CodeBuddyClientFactory = ({ handlers }) => {
    let model = "hy4flash-free";
    let thought = "enabled";
    const configOptions = () => [
      {
        id: "model",
        currentValue: model,
        options: models.map((m) => ({ value: m.modelId, name: m.name })),
      },
      { id: "mode", currentValue: "default", options: [{ value: "default", name: "Default" }] },
      {
        id: "thought_level",
        currentValue: thought,
        options: ["low", "medium", "high", "max", "enabled"].map((value) => ({
          value,
          name: value === "enabled" ? "On (default)" : value,
        })),
      },
    ];
    return {
      initialize: async () => ({}),
      open: async () => ({
        sessionId: "catalog-session",
        configOptions: configOptions(),
        models: {
          availableModels: models.map((m) => ({
            modelId: m.modelId,
            name: m.name,
            _meta: {
              credits: m.credits,
              supportsReasoning: m.modelId !== "no-thinking",
              effortOptions: m.efforts.map((value) => ({ value, name: value })),
            },
          })),
        },
      }),
      configure: async (_sessionId, id, value) => {
        selections.push({ id, value });
        if (id === "model") {
          model = value;
          thought = "enabled";
        } else if (id === "thought_level") {
          thought = value;
        }
        handlers.update({
          sessionId: "catalog-session",
          update: { sessionUpdate: "config_option_update", configOptions: configOptions() },
        });
        return { configOptions: configOptions() };
      },
      prompt: async () => ({}),
      cancel: async () => {},
      answer: async () => {},
      close: async () => {},
    };
  };
  const adapter = new WorkBuddyAdapter({
    clientFactory,
    environment: {},
    readHistory: async () => "",
  });
  adapters.push(adapter);
  expect(await adapter.inspect({ cwd: process.cwd() })).toMatchObject({
    status: "ready",
    catalog: {
      thinkingOptionsScope: "catalog",
      defaultThinkingOptionId: "enabled",
      models: [
        {
          ref: { id: "hy4flash" },
          label: "Hy4 flash · 0.03x",
          supportedThinkingOptionIds: ["high", "enabled"],
        },
        {
          ref: { id: "hy4flash-free" },
          label: "Hy4 flash · Free",
          supportedThinkingOptionIds: ["high", "enabled"],
        },
        {
          ref: { id: "deepseek" },
          label: "DeepSeek · Free",
          supportedThinkingOptionIds: ["low", "max", "enabled"],
        },
        { ref: { id: "no-thinking" }, label: "No Thinking · 1.0x", supportedThinkingOptionIds: [] },
      ],
    },
  });
  const opened = await adapter.open({ kind: "create", cwd: process.cwd() });
  if (!opened.ok) {
    throw new Error(opened.error.message);
  }
  expect(selections).toEqual([]);
  expect(opened.value.initialState.availableThinkingOptions?.map((option) => option.id)).toEqual([
    "high",
    "enabled",
  ]);
  const selectThinking = (id: string) =>
    opened.value.execute({
      type: "thinking.select",
      thinkingOptionId: harnessThinkingOptionIdSchema.parse(id),
    });
  expect(await selectThinking("medium")).toMatchObject({ ok: false });
  expect(
    await opened.value.execute({ type: "model.select", model: modelRef("deepseek") }),
  ).toMatchObject({ ok: true });
  expect(await selectThinking("max")).toMatchObject({ ok: true });
  expect(await opened.value.readSnapshot()).toMatchObject({
    ok: true,
    value: {
      state: {
        resolvedModelLabel: "DeepSeek · Free",
        effectiveThinkingOptionId: "max",
        availableThinkingOptions: [{ id: "low" }, { id: "max" }, { id: "enabled" }],
      },
    },
  });
  expect(
    await opened.value.execute({ type: "model.select", model: modelRef("no-thinking") }),
  ).toMatchObject({ ok: true });
  expect(await selectThinking("enabled")).toMatchObject({ ok: false });
  expect(await opened.value.readSnapshot()).toMatchObject({
    ok: true,
    value: { state: { availableThinkingOptions: [] } },
  });
});
