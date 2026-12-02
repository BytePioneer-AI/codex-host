import { afterEach, expect, it } from "vitest";
import { modelRef, type CodeBuddyClientFactory } from "@codexhost/adapter-codebuddy";
import { harnessThinkingOptionIdSchema } from "@codexhost/shared-contracts";
import { WorkBuddyAdapter } from "../src/workbuddy-adapter.js";

const adapters: WorkBuddyAdapter[] = [];
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close()));
});

it("loads only the selected model context and preserves rates and efforts through ACP replies", async () => {
  const selections: Array<{ id: string; value: string }> = [];
  const models = [
    { modelId: "hy4flash", name: "Hy4 flash", description: "x0.03", efforts: ["high"] },
    { modelId: "hy4flash-free", name: "Hy4 flash", description: "x0.00", efforts: ["high"] },
    {
      modelId: "deepseek-v4.1-flash-sg",
      name: "Deepseek-V4.1-Flash",
      description: "x0.11",
      efforts: ["low", "high", "max"],
    },
    {
      modelId: "deepseek-v4.1-flash",
      name: "Deepseek-V4.1-Flash",
      description: "x0.00",
      efforts: ["low", "high", "max"],
    },
  ];
  const clientFactory: CodeBuddyClientFactory = ({ handlers }) => {
    let model = "hy4flash-free";
    let thought = "enabled";
    let context: string | undefined;
    const configOptions = () => [
      ...(context
        ? [
            {
              id: "context_window",
              type: "select",
              currentValue: context,
              options: (model.endsWith("-sg") ? [300000, 1000000] : [300000, 600000, 1000000]).map(
                (value) => ({
                  value: String(value),
                  name: value === 1000000 ? "1M" : `${value / 1000}K`,
                }),
              ),
            },
          ]
        : []),
      {
        id: "model",
        currentValue: model,
        options: models.map((m) => ({
          value: m.modelId,
          name: m.name,
          description: m.modelId.endsWith("-sg") ? undefined : m.description,
        })),
      },
      { id: "mode", currentValue: "default", options: [{ value: "default", name: "Default" }] },
      {
        id: "thought_level",
        currentValue: thought,
        options: ["low", "medium", "high", "max", "enabled"].map((value) => ({
          value,
          name: value,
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
            ...m,
            _meta: {
              credits: m.description,
              supportsReasoning: true,
              effortOptions: m.efforts.map((value) => ({ value, name: value })),
            },
          })),
        },
      }),
      configure: async (_sessionId, id, value) => {
        selections.push({ id, value });
        if (id === "model") {
          model = value;
          context = "300000";
        } else if (id === "thought_level") {
          thought = value;
        } else if (id === "context_window") {
          context = value;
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
  const inspected = await adapter.inspect({ cwd: process.cwd() });
  expect(inspected).toMatchObject({
    status: "ready",
    catalog: {
      thinkingOptionsScope: "catalog",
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
          ref: { id: "deepseek-v4.1-flash-sg" },
          label: "Deepseek-V4.1-Flash · 0.11x",
          supportedThinkingOptionIds: ["low", "high", "max", "enabled"],
        },
        {
          ref: { id: "deepseek-v4.1-flash" },
          label: "Deepseek-V4.1-Flash · Free",
          supportedThinkingOptionIds: ["low", "high", "max", "enabled"],
        },
      ],
    },
  });
  const opened = await adapter.open({ kind: "create", cwd: process.cwd() });
  expect(selections).toEqual([]);
  expect(opened.ok).toBe(true);
  if (!opened.ok) {
    throw new Error(opened.error.message);
  }
  expect(opened.value.initialState.contextWindow).toBeUndefined();
  expect(
    await adapter.inspect({ cwd: process.cwd(), model: modelRef("deepseek-v4.1-flash") }),
  ).toMatchObject({
    status: "ready",
    configuration: {
      contextWindow: {
        currentValue: 300000,
        options: [
          { value: 300000, label: "300K" },
          { value: 600000, label: "600K" },
          { value: 1000000, label: "1M" },
        ],
      },
    },
  });
  expect(selections).toEqual([{ id: "model", value: "deepseek-v4.1-flash" }]);
  expect(opened.value.initialState.availableThinkingOptions?.map((o) => o.id)).toEqual([
    "high",
    "enabled",
  ]);
  expect(
    await opened.value.execute({
      type: "thinking.select",
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("medium"),
    }),
  ).toMatchObject({ ok: false });
  expect(
    await opened.value.execute({ type: "model.select", model: modelRef("deepseek-v4.1-flash") }),
  ).toMatchObject({ ok: true });
  expect(await opened.value.readSnapshot()).toMatchObject({
    ok: true,
    value: {
      state: {
        resolvedModelLabel: "Deepseek-V4.1-Flash · Free",
        contextWindow: { currentValue: 300000 },
        availableThinkingOptions: [{ id: "low" }, { id: "high" }, { id: "max" }, { id: "enabled" }],
      },
    },
  });
  expect(
    await opened.value.execute({
      type: "thinking.select",
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("max"),
    }),
  ).toMatchObject({ ok: true });
  expect(await opened.value.readSnapshot()).toMatchObject({
    ok: true,
    value: { state: { effectiveThinkingOptionId: "max" } },
  });
  expect(
    await opened.value.execute({
      type: "model.select",
      model: modelRef("deepseek-v4.1-flash"),
      contextWindowTokens: 600000,
    }),
  ).toMatchObject({ ok: true });
  expect(selections.at(-1)).toEqual({ id: "context_window", value: "600000" });
  expect(await opened.value.readSnapshot()).toMatchObject({
    ok: true,
    value: { state: { contextWindow: { currentValue: 600000 } } },
  });
  expect(
    await opened.value.execute({
      type: "model.select",
      model: modelRef("deepseek-v4.1-flash-sg"),
      contextWindowTokens: 1000000,
    }),
  ).toMatchObject({ ok: true });
  expect(selections.at(-1)).toEqual({ id: "context_window", value: "1000000" });
  expect(
    await opened.value.execute({ type: "model.select", model: modelRef("deepseek-v4.1-flash-sg") }),
  ).toMatchObject({ ok: true });
  expect(await opened.value.readSnapshot()).toMatchObject({
    ok: true,
    value: {
      state: {
        contextWindow: { currentValue: 300000, options: [{ value: 300000 }, { value: 1000000 }] },
      },
    },
  });
  expect(
    await opened.value.execute({
      type: "model.select",
      model: modelRef("deepseek-v4.1-flash-sg"),
      contextWindowTokens: 600000,
    }),
  ).toMatchObject({ ok: false });
  expect(selections.at(-1)).toEqual({ id: "model", value: "deepseek-v4.1-flash-sg" });
});
