import { afterEach, describe, expect, it } from "vitest";
import { modelRef, type CodeBuddyClientFactory } from "@codexhost/adapter-codebuddy";
import { harnessModelCatalogSchema, hostTurnIdSchema } from "@codexhost/shared-contracts";
import { mergeWorkBuddyProductModels } from "../src/product-models.js";
import { WorkBuddyAdapter } from "../src/workbuddy-adapter.js";

const VARIANT_SUFFIX = " [1M]";
const VARIANT = { optionId: "context_window", value: "1000000", suffix: VARIANT_SUFFIX } as const;

const NATIVE_MODELS = [
  { modelId: "hy4flash", name: "Hy4 flash", credits: "x0.03", efforts: ["high"] },
  { modelId: "hy4flash-free", name: "Hy4 flash", credits: "x0.00", efforts: ["high"] },
];

interface ModelSpec {
  modelId: string;
  name: string;
  credits?: string;
  efforts?: string[];
}

function configOptions(
  state: { model: string; thought: string; window: string },
  modelOptions: Array<{ value: string; name: string }>,
  withWindow = true,
) {
  const options = [
    { id: "model", currentValue: state.model, options: modelOptions },
    { id: "mode", currentValue: "default", options: [{ value: "default", name: "Default" }] },
    {
      id: "thought_level",
      currentValue: state.thought,
      options: ["low", "high", "enabled"].map((value) => ({ value, name: value })),
    },
  ];
  if (withWindow) {
    options.push({
      id: "context_window",
      currentValue: state.window,
      options: [
        { value: "300000", name: "300K" },
        { value: "1000000", name: "1M" },
      ],
    });
  }
  return options;
}

interface Fixture {
  adapter: WorkBuddyAdapter;
  clientFactory: CodeBuddyClientFactory;
  selections: Array<{ id: string; value: string }>;
  state: { model: string; thought: string; window: string };
}

function fixture(
  options: {
    resetWindowOnReopen?: boolean;
    withWindow?: boolean;
    rejectWindow?: boolean;
    modelOptions?: Array<{ value: string; name: string }>;
    nativeModels?: ModelSpec[];
  } = {},
): Fixture {
  const selections: Array<{ id: string; value: string }> = [];
  const state = { model: "hy4flash-free", thought: "enabled", window: "300000" };
  const modelOptions =
    options.modelOptions ??
    NATIVE_MODELS.map((model) => ({ value: model.modelId, name: model.name }));
  const nativeModels = options.nativeModels ?? NATIVE_MODELS;
  let pending: { resolve(value: Record<string, unknown>): void } | undefined;
  let clientCount = 0;
  const clientFactory: CodeBuddyClientFactory = ({ handlers }) => {
    const count = ++clientCount;
    return {
      initialize: async () => ({}),
      open: async () => {
        // Simulate the native resetting the window option after an idle-release reconnect.
        if (options.resetWindowOnReopen && count > 1) state.window = "300000";
        return {
          sessionId: "wb-session",
          configOptions: configOptions(state, modelOptions, options.withWindow ?? true),
          models: {
            availableModels: nativeModels.map((model) => ({
              modelId: model.modelId,
              name: model.name,
              _meta: {
                ...(model.credits ? { credits: model.credits } : {}),
                supportsReasoning: true,
                effortOptions: (model.efforts ?? []).map((value) => ({ value, name: value })),
              },
            })),
          },
        };
      },
      configure: async (_sessionId, id, value) => {
        selections.push({ id, value });
        if (id === "context_window" && options.rejectWindow) {
          throw new Error("1M window unavailable");
        }
        if (id === "model") {
          state.model = value;
          state.thought = "enabled";
        } else if (id === "thought_level") {
          state.thought = value;
        } else if (id === "context_window") {
          state.window = value;
        }
        handlers.update({
          sessionId: "wb-session",
          update: {
            sessionUpdate: "config_option_update",
            configOptions: configOptions(state, modelOptions, options.withWindow ?? true),
          },
        });
        return { configOptions: configOptions(state, modelOptions, options.withWindow ?? true) };
      },
      prompt: async (_sessionId, input) => {
        if (input === "hold")
          return new Promise<Record<string, unknown>>((resolve) => {
            pending = { resolve };
          });
        return { stopReason: "end_turn", userMessageId: input };
      },
      cancel: async () => {
        pending?.resolve({ stopReason: "cancelled", userMessageId: "user-hold" });
        pending = undefined;
      },
      answer: async () => {},
      close: async () => {},
    };
  };
  const adapter = new WorkBuddyAdapter({
    clientFactory,
    environment: {},
    readHistory: async () => "",
  });
  return { adapter, clientFactory, selections, state };
}

const adapters: WorkBuddyAdapter[] = [];
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close()));
});

describe("WorkBuddy [1M] context window variant", () => {
  it("expands [1M] variants when the native context_window option exposes the 1M value", async () => {
    const { adapter } = fixture();
    adapters.push(adapter);
    const inspection = await adapter.inspect({ cwd: process.cwd() });
    expect(inspection.status).toBe("ready");
    const ids = inspection.catalog.models.map((model) => model.ref.id);
    expect(ids).toEqual([
      "hy4flash",
      "hy4flash-free",
      `hy4flash${VARIANT_SUFFIX}`,
      `hy4flash-free${VARIANT_SUFFIX}`,
    ]);
    const variant = inspection.catalog.models.find(
      (model) => model.ref.id === `hy4flash${VARIANT_SUFFIX}`,
    );
    expect(variant?.label).toBe("Hy4 flash · 0.03x [1M]");
    expect(variant?.supportedThinkingOptionIds).toEqual(["high", "enabled"]);
  });

  it("does not expand variants when the native omits the context_window option", async () => {
    const { adapter } = fixture({ withWindow: false });
    adapters.push(adapter);
    const inspection = await adapter.inspect({ cwd: process.cwd() });
    expect(inspection.status).toBe("ready");
    expect(inspection.catalog.models.map((model) => model.ref.id)).toEqual([
      "hy4flash",
      "hy4flash-free",
    ]);
  });

  it("selecting a [1M] variant switches the base Model and sets the context window", async () => {
    const { adapter, selections, state } = fixture();
    adapters.push(adapter);
    const opened = await adapter.open({ kind: "create", cwd: process.cwd() });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    expect(
      await session.execute({ type: "model.select", model: modelRef(`hy4flash${VARIANT_SUFFIX}`) }),
    ).toMatchObject({ ok: true });
    expect(selections).toEqual([
      { id: "model", value: "hy4flash" },
      { id: "context_window", value: "1000000" },
    ]);
    expect(state).toMatchObject({ model: "hy4flash", window: "1000000" });
    expect(await session.readSnapshot()).toMatchObject({
      ok: true,
      value: { state: { effectiveModel: { id: `hy4flash${VARIANT_SUFFIX}` } } },
    });
    await session.close();
  });

  it("restores the context window when an idle-release reconnect reopens the Session", async () => {
    const { adapter, selections, state } = fixture({ resetWindowOnReopen: true });
    adapters.push(adapter);
    const opened = await adapter.open({ kind: "create", cwd: process.cwd() });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    expect(
      await session.execute({ type: "model.select", model: modelRef(`hy4flash${VARIANT_SUFFIX}`) }),
    ).toMatchObject({ ok: true });
    // Cancel the held Turn so the native process retires and the next command resumes.
    const turnId = hostTurnIdSchema.parse("hold");
    expect(
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "hold" }],
      }),
    ).toMatchObject({ ok: true });
    expect(await session.execute({ type: "turn.cancel", turnId })).toMatchObject({ ok: true });
    let completed = false;
    for await (const output of session.outputs) {
      if (output.kind === "event" && output.event.type === "turn.completed") {
        completed = true;
        break;
      }
    }
    expect(completed).toBe(true);
    // The reconnect reopens with the native default window; restore re-applies 1M,
    // then the plain Model selection proceeds normally.
    expect(
      await session.execute({ type: "model.select", model: modelRef("hy4flash-free") }),
    ).toMatchObject({ ok: true });
    expect(selections.slice(2)).toEqual([
      { id: "context_window", value: "1000000" },
      { id: "model", value: "hy4flash-free" },
    ]);
    expect(state.window).toBe("1000000");
    await session.close();
  });

  it("keeps the default window path unchanged when selecting a plain Model", async () => {
    const { adapter, selections, state } = fixture();
    adapters.push(adapter);
    const opened = await adapter.open({ kind: "create", cwd: process.cwd() });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    expect(
      await session.execute({ type: "model.select", model: modelRef("hy4flash") }),
    ).toMatchObject({ ok: true });
    expect(selections).toEqual([{ id: "model", value: "hy4flash" }]);
    expect(state.window).toBe("300000");
    await session.close();
  });

  it("selects a [1M] variant whose base Model is a supplemental product-file Model", async () => {
    const tierModels = [
      { modelId: "fast-model", name: "Fast" },
      { modelId: "balanced-model", name: "Balanced" },
      { modelId: "primary-model", name: "Primary" },
      { modelId: "deep-model", name: "Deep" },
    ];
    const tierOptions = tierModels.map((model) => ({ value: model.modelId, name: model.name }));
    const { clientFactory, selections, state } = fixture({
      modelOptions: tierOptions,
      nativeModels: tierModels,
    });
    const adapter = new WorkBuddyAdapter({
      clientFactory,
      environment: {},
      readHistory: async () => "",
      productModels: async () => [{ id: "glm-5.2", name: "GLM-5.2", bundledCandidate: true }],
      platform: "win32",
    });
    adapters.push(adapter);
    const opened = await adapter.open({ kind: "create", cwd: process.cwd() });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    expect(
      await session.execute({ type: "model.select", model: modelRef(`glm-5.2${VARIANT_SUFFIX}`) }),
    ).toMatchObject({ ok: true });
    expect(selections).toEqual([
      { id: "model", value: "glm-5.2" },
      { id: "context_window", value: "1000000" },
    ]);
    expect(state).toMatchObject({ model: "glm-5.2", window: "1000000" });
    await session.close();
  });

  it("expands [1M] variants for supplemental product-file Models during merge", () => {
    const catalog = harnessModelCatalogSchema.parse({
      models: [{ ref: modelRef("fast-model"), label: "Fast" }],
      defaultModel: modelRef("fast-model"),
      thinkingOptions: [],
    });
    const options = [
      {
        id: "context_window",
        currentValue: "300000",
        options: [
          { value: "300000", name: "300K" },
          { value: "1000000", name: "1M" },
        ],
      },
    ];
    const merged = mergeWorkBuddyProductModels(
      catalog,
      [{ id: "glm-5.2", name: "GLM-5.2" }],
      ["fast-model"],
      VARIANT,
      options,
    );
    expect(merged.models.map((model) => model.ref.id)).toEqual([
      "fast-model",
      "glm-5.2",
      `fast-model${VARIANT_SUFFIX}`,
      `glm-5.2${VARIANT_SUFFIX}`,
    ]);
    expect(merged.models.at(-1)?.label).toBe("GLM-5.2 [1M]");
  });

  it("deduplicates existing [1M] variants when mergeWorkBuddyProductModels runs on an expanded catalog", () => {
    const options = [
      {
        id: "context_window",
        currentValue: "300000",
        options: [
          { value: "300000", name: "300K" },
          { value: "1000000", name: "1M" },
        ],
      },
    ];
    const expanded = harnessModelCatalogSchema.parse({
      models: [
        { ref: modelRef("fast-model"), label: "Fast" },
        { ref: modelRef(`fast-model${VARIANT_SUFFIX}`), label: `Fast${VARIANT_SUFFIX}` },
      ],
      defaultModel: modelRef("fast-model"),
      thinkingOptions: [],
    });
    const merged = mergeWorkBuddyProductModels(
      expanded,
      [{ id: "glm-5.2", name: "GLM-5.2" }],
      ["fast-model"],
      VARIANT,
      options,
    );
    expect(merged.models.map((model) => model.ref.id)).toEqual([
      "fast-model",
      `fast-model${VARIANT_SUFFIX}`,
      "glm-5.2",
      `glm-5.2${VARIANT_SUFFIX}`,
    ]);
  });

  it("preserves the [1M] variant ref across subsequent option updates and clears it when window resets", async () => {
    const { adapter, state } = fixture({ resetWindowOnReopen: true });
    adapters.push(adapter);
    const opened = await adapter.open({ kind: "create", cwd: process.cwd() });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    expect(
      await session.execute({ type: "model.select", model: modelRef(`hy4flash${VARIANT_SUFFIX}`) }),
    ).toMatchObject({ ok: true });
    expect(
      await session.execute({ type: "thinking.select", thinkingOptionId: "high" }),
    ).toMatchObject({ ok: true });
    expect(await session.readSnapshot()).toMatchObject({
      ok: true,
      value: {
        state: {
          effectiveModel: { id: `hy4flash${VARIANT_SUFFIX}` },
          effectiveThinkingOptionId: "high",
        },
      },
    });
    // Cancel the held Turn so reconnect restores both the [1M] model and thinking option.
    const turnId = hostTurnIdSchema.parse("hold");
    expect(
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "hold" }],
      }),
    ).toMatchObject({ ok: true });
    expect(await session.execute({ type: "turn.cancel", turnId })).toMatchObject({ ok: true });
    for await (const output of session.outputs) {
      if (output.kind === "event" && output.event.type === "turn.completed") break;
    }
    expect(
      await session.execute({ type: "permissionMode.select", permissionModeId: "default" }),
    ).toMatchObject({ ok: true });
    expect(await session.readSnapshot()).toMatchObject({
      ok: true,
      value: {
        state: {
          effectiveModel: { id: `hy4flash${VARIANT_SUFFIX}` },
          effectiveThinkingOptionId: "high",
        },
      },
    });
    // Resetting the native context_window option clears the [1M] suffix on the next update.
    state.window = "300000";
    expect(
      await session.execute({ type: "permissionMode.select", permissionModeId: "default" }),
    ).toMatchObject({ ok: true });
    expect(await session.readSnapshot()).toMatchObject({
      ok: true,
      value: {
        state: {
          effectiveModel: { id: "hy4flash" },
          effectiveThinkingOptionId: "high",
        },
      },
    });
    await session.close();
  });

  it("syncs the confirmed base Model when setting the context window fails", async () => {
    const { adapter, selections, state } = fixture({ rejectWindow: true });
    adapters.push(adapter);
    const opened = await adapter.open({ kind: "create", cwd: process.cwd() });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const result = await session.execute({
      type: "model.select",
      model: modelRef(`hy4flash${VARIANT_SUFFIX}`),
    });
    expect(result.ok).toBe(false);
    expect(selections).toEqual([
      { id: "model", value: "hy4flash" },
      { id: "context_window", value: "1000000" },
    ]);
    expect(state).toMatchObject({ model: "hy4flash", window: "300000" });
    expect(await session.readSnapshot()).toMatchObject({
      ok: true,
      value: { state: { effectiveModel: { id: "hy4flash" } } },
    });
    await session.close();
  });
});

describe("WorkBuddy [1M] variants from the account snapshot", () => {
  const SNAPSHOT_MODELS = [
    {
      modelId: "kimi-k3.2-flash",
      name: "Kimi-K3.2-Flash",
      credits: "x0.10",
      lengths: [300000, 1000000],
    },
    {
      modelId: "hy4flash",
      name: "Hy4 Flash",
      credits: "x0.03",
      lengths: [300000, 600000, 960000],
    },
  ];

  function snapshotFixture(initialModel = "fast-model") {
    const selections: Array<{ id: string; value: string }> = [];
    const state = { model: initialModel, thought: "enabled", window: "300000" };
    const lengths = (model: string) =>
      SNAPSHOT_MODELS.find((entry) => entry.modelId === model)?.lengths;
    const configOptions = () => {
      const options: Array<Record<string, unknown>> = [
        {
          id: "model",
          currentValue: state.model,
          options: [
            { value: "fast-model", name: "Fast" },
            { value: "kimi-k3.2-flash", name: "Kimi-K3.2-Flash" },
            { value: "hy4flash", name: "Hy4 Flash" },
          ],
        },
        { id: "mode", currentValue: "default", options: [{ value: "default", name: "Default" }] },
        {
          id: "thought_level",
          currentValue: state.thought,
          options: ["high", "enabled"].map((value) => ({ value, name: value })),
        },
      ];
      const supported = lengths(state.model);
      if (supported)
        options.push({
          id: "context_window",
          currentValue: state.window,
          options: supported.map((value) => ({ value: String(value), name: String(value) })),
        });
      return options;
    };
    const clientFactory: CodeBuddyClientFactory = ({ handlers }) => ({
      initialize: async () => ({}),
      open: async () => ({
        sessionId: "wb-snapshot-session",
        configOptions: configOptions(),
        models: {
          availableModels: SNAPSHOT_MODELS.map((model) => ({
            modelId: model.modelId,
            name: model.name,
            _meta: {
              credits: model.credits,
              supportsReasoning: true,
              effortOptions: [{ value: "high", name: "high" }],
            },
          })),
        },
      }),
      configure: async (_sessionId, id, value) => {
        selections.push({ id, value });
        if (id === "model") {
          state.model = value;
          if (!lengths(value)?.includes(Number(state.window))) state.window = "300000";
        } else if (id === "context_window") {
          if (!lengths(state.model)?.includes(Number(value))) throw new Error("window unavailable");
          state.window = value;
        } else if (id === "thought_level") {
          state.thought = value;
        }
        handlers.update({
          sessionId: "wb-snapshot-session",
          update: { sessionUpdate: "config_option_update", configOptions: configOptions() },
        });
        return { configOptions: configOptions() };
      },
      prompt: async (_sessionId, input) => ({ stopReason: "end_turn", userMessageId: input }),
      cancel: async () => {},
      answer: async () => {},
      close: async () => {},
    });
    const adapter = new WorkBuddyAdapter({
      clientFactory,
      environment: {},
      readHistory: async () => "",
      productModels: async () =>
        SNAPSHOT_MODELS.map((model) => ({
          id: model.modelId,
          name: model.name,
          credits: model.credits,
          contextWindowLengths: model.lengths,
        })),
      platform: "win32",
    });
    return { adapter, selections, state };
  }

  it("exposes [1M] variants for snapshot-capable Models even when session/new omits context_window", async () => {
    const { adapter } = snapshotFixture();
    adapters.push(adapter);
    const inspection = await adapter.inspect({ cwd: process.cwd() });
    expect(inspection.status).toBe("ready");
    expect(inspection.catalog.models.map((model) => model.ref.id)).toEqual([
      "fast-model",
      "kimi-k3.2-flash",
      "hy4flash",
      "kimi-k3.2-flash [1M]",
    ]);
  });

  it("selects a snapshot-derived [1M] variant once the Model switch exposes context_window", async () => {
    const { adapter, selections, state } = snapshotFixture();
    adapters.push(adapter);
    const opened = await adapter.open({ kind: "create", cwd: process.cwd() });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    expect(
      await session.execute({
        type: "model.select",
        model: modelRef(`kimi-k3.2-flash${VARIANT_SUFFIX}`),
      }),
    ).toMatchObject({ ok: true });
    expect(selections).toEqual([
      { id: "model", value: "kimi-k3.2-flash" },
      { id: "context_window", value: "1000000" },
    ]);
    expect(state).toMatchObject({ model: "kimi-k3.2-flash", window: "1000000" });
    expect(await session.readSnapshot()).toMatchObject({
      ok: true,
      value: { state: { effectiveModel: { id: `kimi-k3.2-flash${VARIANT_SUFFIX}` } } },
    });
    await session.close();
  });

  it("retires [1M] variants for snapshot Models whose budget stops below 1M", async () => {
    const { adapter } = snapshotFixture("kimi-k3.2-flash");
    adapters.push(adapter);
    const inspection = await adapter.inspect({ cwd: process.cwd() });
    expect(inspection.status).toBe("ready");
    expect(inspection.catalog.models.map((model) => model.ref.id)).toEqual([
      "fast-model",
      "kimi-k3.2-flash",
      "hy4flash",
      `fast-model${VARIANT_SUFFIX}`,
      `kimi-k3.2-flash${VARIANT_SUFFIX}`,
    ]);
  });
});
