import { afterEach, describe, expect, it, vi } from "vitest";
import {
  catalogModelForRef,
  formatRoleModel,
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostTurnIdSchema,
  nativeSessionRefSchema,
  parseRoleModelRef,
} from "@codexhost/shared-contracts";
import type { HarnessOutput } from "@codexhost/harness-adapter";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { CursorAdapter, CursorSession } from "../src/adapter.js";
import { CursorTransport, type CursorSessionInfo } from "../src/transport.js";
import {
  cursorCatalog,
  cursorModelRef,
  cursorModelSelection,
  recoverStoredCursorThinkingOption,
} from "../src/models.js";
import {
  cursorThinking,
  cursorThinkingCatalog,
  cursorThinkingState,
  normalizeStoredCursorThinkingOptionId,
} from "../src/thinking.js";
import {
  decodeCursorThinkingOptionId,
  decodeLegacyCursorThinkingOptionId,
  encodeCursorThinkingOptionId,
} from "../src/thinking-codec.js";
import { cursorCommands, cursorCommandPrompt } from "../src/slash-commands.js";

const legacyCursorModelRef = (raw: string) =>
  harnessModelRefSchema.parse({
    id: `cursor.${Buffer.from(raw, "utf8").toString("base64url")}`,
  });

const legacyCursorThinkingId = (values: Array<[string, string]>) =>
  harnessThinkingOptionIdSchema.parse(
    `cursor.${Buffer.from(JSON.stringify(values), "utf8").toString("base64url")}`,
  );

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing test fixture");
  return value;
}

const history = vi.hoisted(() => ({ turns: [] as Array<{ id: string; text: string }> }));
vi.mock("../src/native-history.js", () => ({
  readCursorNativeTurns: () => structuredClone(history.turns),
  readCursorNativeHistory: () => ({
    revision: JSON.stringify(history.turns),
    turns: structuredClone(history.turns),
  }),
}));
const select = (
  id: string,
  currentValue: string,
  values: string[],
  category = "thought_level",
): SessionConfigOption & { type: "select" } => ({
  id,
  name: id,
  type: "select",
  currentValue,
  category,
  options: values.map((value) => ({ value, name: value })),
});
const model = select("model", "alpha", ["alpha", "auto"], "model");
const thinking = select("thinking", "true", ["false", "true"]);
const effort = select("effort", "high", ["low", "high"]);
const context = select("context", "200k", ["200k", "1m"], "model_config");
const info: CursorSessionInfo = {
  sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  configOptions: [model, thinking, effort, context],
  nativeModels: [
    { value: "alpha", name: "Alpha", configOptions: [thinking, effort, context] },
    { value: "auto", name: "Auto", configOptions: [] },
  ],
};
const turnId = hostTurnIdSchema.parse("commands-test");
function setup() {
  const transport = new CursorTransport({ cwd: process.cwd(), environment: {} });
  transport.sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  let options = structuredClone(info.configOptions ?? []);
  vi.spyOn(transport, "configure").mockImplementation(async (id, value) => {
    if (id === "model" && value === "auto")
      options = [select("model", "auto", ["alpha", "auto"], "model")];
    else
      options = options.map((option) =>
        option.id === id ? ({ ...option, currentValue: value } as SessionConfigOption) : option,
      );
    return { configOptions: structuredClone(options) };
  });
  vi.spyOn(transport, "close").mockResolvedValue();
  const session = new CursorSession(transport, info, () => {});
  const outputs: HarnessOutput[] = [];
  const done = (async () => {
    for await (const output of session.outputs) outputs.push(output);
  })();
  return { transport, session, outputs, done };
}
afterEach(() => {
  vi.restoreAllMocks();
  history.turns = [];
});

describe("Cursor parameterized Thinking", () => {
  it("preserves each native thinking parameter and excludes unrelated model settings", () => {
    const catalog = cursorCatalog(info);
    expect(catalog.thinkingOptions).toHaveLength(4);
    expect(catalog.models[0]?.supportedThinkingOptionIds).toHaveLength(4);
    expect(catalog.models[1]?.supportedThinkingOptionIds).toEqual([]);
    expect(
      cursorThinking(info.configOptions).every(({ values }) =>
        values.every(([id]) => id !== "context"),
      ),
    ).toBe(true);
  });
  it("confirms Thinking during an active turn and clears it when the next model lacks it", async () => {
    const f = setup();
    const pending = Promise.withResolvers<{ stopReason: "cancelled" }>();
    vi.spyOn(f.transport, "prompt").mockReturnValue(pending.promise);
    try {
      await f.session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "work" }],
      });
      const option = cursorThinking(info.configOptions).find(({ values }) =>
        values.some(([id, value]) => id === "effort" && value === "low"),
      );
      if (!option) throw new Error("missing thinking option");
      expect(
        await f.session.execute({ type: "thinking.select", thinkingOptionId: option.id }),
      ).toEqual({ ok: true, value: { completed: true } });
      expect(f.session.initialState.effectiveThinkingOptionId).toBe(option.id);
      expect(f.transport.configure).not.toHaveBeenCalledWith("context", expect.anything());
      expect(
        await f.session.execute({ type: "model.select", model: cursorModelRef("auto") }),
      ).toMatchObject({ ok: true });
      expect(f.session.initialState.effectiveThinkingOptionId).toBeUndefined();
      expect(f.session.initialState.availableThinkingOptions).toEqual([]);
    } finally {
      pending.resolve({ stopReason: "cancelled" });
      await f.session.close();
      await f.done;
    }
  });
  it("does not publish a requested selection when native confirmation fails", async () => {
    const f = setup();
    vi.spyOn(f.transport, "configure").mockResolvedValue({ configOptions: [] });
    const original = structuredClone(f.session.initialState);
    try {
      expect(
        await f.session.execute({
          type: "thinking.select",
          thinkingOptionId: required(cursorThinking(info.configOptions)[0]).id,
        }),
      ).toMatchObject({ ok: false });
      expect(f.session.initialState).toEqual(original);
      expect(f.outputs.some((output) => output.kind === "event")).toBe(false);
    } finally {
      await f.session.close();
      await f.done;
    }
  });
  it("confirms a Model that is already selected without another native write", async () => {
    const f = setup();
    const current = required(f.session.initialState.effectiveModel);
    try {
      expect(await f.session.execute({ type: "model.select", model: current })).toEqual({
        ok: true,
        value: { completed: true },
      });
      expect(f.transport.configure).not.toHaveBeenCalled();
      expect(f.outputs).toEqual([
        {
          kind: "event",
          event: {
            type: "session.state.changed",
            state: expect.objectContaining({ effectiveModel: current }),
          },
        },
      ]);
    } finally {
      await f.session.close();
      await f.done;
    }
  });
  it("reports the last confirmed state if the second parameter write fails", async () => {
    const f = setup();
    const original = required(vi.mocked(f.transport.configure).getMockImplementation());
    vi.spyOn(f.transport, "configure").mockImplementation((id, value) =>
      id === "effort" ? Promise.reject(new Error("native rejected effort")) : original(id, value),
    );
    try {
      const option = required(cursorThinking(info.configOptions)[0]);
      expect(
        await f.session.execute({ type: "thinking.select", thinkingOptionId: option.id }),
      ).toMatchObject({ ok: false });
      expect(f.session.initialState).toMatchObject(
        cursorThinkingState({
          configOptions: [model, { ...thinking, currentValue: "false" }, effort],
        }),
      );
    } finally {
      await f.session.close();
      await f.done;
    }
  });
  it("replays explicit legacy bracketed parameters while keeping effectiveModel catalog-stable", async () => {
    const f = setup();
    await f.session.execute({
      type: "model.select",
      model: legacyCursorModelRef("alpha[context=1m]"),
    });
    expect(f.transport.configure).toHaveBeenCalledWith("context", "1m");
    expect(f.session.initialState.effectiveModel).toEqual(cursorModelRef("alpha"));
    await f.session.close();
    await f.done;

    const fast = (value: string) => select("fast", value, ["false", "true"], "model_config");
    const fastInfo: CursorSessionInfo = {
      ...structuredClone(info),
      configOptions: [model, thinking, effort, context, fast("false")],
      nativeModels: [
        {
          value: "alpha",
          name: "Alpha",
          configOptions: [thinking, effort, context, fast("false")],
        },
        { value: "auto", name: "Auto", configOptions: [] },
      ],
    };
    vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
      this: CursorTransport,
    ) {
      this.sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      return structuredClone(fastInfo);
    });
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    let config = structuredClone(fastInfo.configOptions ?? []);
    const configure = vi
      .spyOn(CursorTransport.prototype, "configure")
      .mockImplementation(async (id, value) => {
        config = config.map((entry) =>
          entry.id === id ? ({ ...entry, currentValue: value } as SessionConfigOption) : entry,
        );
        return { configOptions: structuredClone(config) };
      });
    const adapter = new CursorAdapter();
    try {
      const legacyFastAlpha = legacyCursorModelRef("alpha[fast=true]");
      const resumed = await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "cursor-cli",
          nativeSessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
          formatVersion: 1,
        }),
        model: legacyFastAlpha,
      });
      if (!resumed.ok) throw Error(resumed.error.message);
      expect(configure).toHaveBeenCalledWith("fast", "true");
      expect(resumed.value.initialState.effectiveModel).toEqual(
        cursorModelRef("alpha", "priority"),
      );
    } finally {
      await adapter.close();
    }
  });
  it.each(["create", "resume"] as const)(
    "does not buffer startup session.state.changed events during %s and still emits post-open updates",
    async (kind) => {
      const sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      const modeOption = select("mode", "agent", ["agent", "plan", "ask"], "mode");
      const initial: CursorSessionInfo = {
        ...structuredClone(info),
        configOptions: [modeOption, ...structuredClone(info.configOptions ?? [])],
      };
      vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
        this: CursorTransport,
      ) {
        this.sessionId = sessionId;
        return structuredClone(initial);
      });
      vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
      let config = structuredClone(initial.configOptions ?? []);
      vi.spyOn(CursorTransport.prototype, "configure").mockImplementation(async (id, value) => {
        config = config.map((entry) =>
          entry.id === id ? ({ ...entry, currentValue: value } as SessionConfigOption) : entry,
        );
        return { configOptions: structuredClone(config) };
      });
      const lowThinking = required(
        cursorThinking(info.configOptions).find(({ values }) =>
          values.some(([id, value]) => id === "effort" && value === "low"),
        ),
      ).id;
      // On create, request the already-selected model to also cover the no-op confirmation branch.
      const requestedModel =
        kind === "create" ? cursorModelRef("alpha") : legacyCursorModelRef("alpha[context=1m]");
      const expectedModel = cursorModelRef("alpha");
      const planMode = harnessPermissionModeIdSchema.parse("plan");
      const askMode = harnessPermissionModeIdSchema.parse("ask");
      const adapter = new CursorAdapter();
      try {
        const opened = await adapter.open(
          kind === "create"
            ? {
                kind,
                cwd: process.cwd(),
                model: requestedModel,
                thinkingOptionId: lowThinking,
                permissionModeId: planMode,
              }
            : {
                kind,
                cwd: process.cwd(),
                nativeRef: nativeSessionRefSchema.parse({
                  harnessId: "cursor-cli",
                  nativeSessionId: sessionId,
                  formatVersion: 1,
                }),
                model: requestedModel,
                thinkingOptionId: lowThinking,
                permissionModeId: planMode,
              },
        );
        if (!opened.ok) throw new Error(opened.error.message);
        const session = opened.value;
        expect(session.initialState).toMatchObject({
          effectiveModel: expectedModel,
          effectiveThinkingOptionId: lowThinking,
          effectivePermissionModeId: planMode,
        });
        const outputs: HarnessOutput[] = [];
        const done = (async () => {
          for await (const output of session.outputs) outputs.push(output);
        })();
        try {
          expect((await session.execute({ type: "model.select", model: expectedModel })).ok).toBe(
            true,
          );
          expect(
            (await session.execute({ type: "permissionMode.select", permissionModeId: askMode }))
              .ok,
          ).toBe(true);
        } finally {
          await session.close();
          await done;
        }
        expect(outputs).toEqual([
          {
            kind: "event",
            event: {
              type: "session.state.changed",
              state: expect.objectContaining({
                effectiveModel: expectedModel,
                effectiveThinkingOptionId: lowThinking,
                effectivePermissionModeId: planMode,
              }),
            },
          },
          {
            kind: "event",
            event: {
              type: "session.state.changed",
              state: expect.objectContaining({
                effectiveModel: expectedModel,
                effectiveThinkingOptionId: lowThinking,
                effectivePermissionModeId: askMode,
              }),
            },
          },
        ]);
      } finally {
        await adapter.close();
      }
    },
  );
  it("validates every legacy variant parameter before modifying native configuration", () => {
    expect(
      cursorModelSelection(
        info,
        legacyCursorModelRef("alpha[thinking=true,context=1m,effort=low]"),
      ),
    ).toEqual([
      ["model", "alpha"],
      ["thinking", "true"],
      ["context", "1m"],
      ["effort", "low"],
    ]);
    expect(() => cursorModelSelection(info, legacyCursorModelRef("alpha[unknown=true]"))).toThrow();
    expect(() =>
      cursorModelSelection(info, legacyCursorModelRef("alpha[effort=imaginary]")),
    ).toThrow();
    expect(() =>
      cursorModelSelection(info, legacyCursorModelRef("alpha[effort=low,effort=high]")),
    ).toThrow();
    // Session-level `mode` and `model` selectors must never be injectable via legacy model params,
    // even when targeting the currently active model whose live `configOptions` include them.
    const activeAlphaInfo: CursorSessionInfo = {
      ...info,
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "alpha",
          options: [
            { value: "alpha", name: "Alpha" },
            { value: "beta", name: "Beta" },
          ],
        },
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "plan",
          options: [
            { value: "agent", name: "Agent" },
            { value: "plan", name: "Plan" },
          ],
        },
        {
          id: "fast",
          name: "Fast",
          category: "model_config",
          type: "select",
          currentValue: "true",
          options: [{ value: "true", name: "On" }],
        },
      ],
    };
    expect(() =>
      cursorModelSelection(activeAlphaInfo, legacyCursorModelRef("alpha[mode=agent]")),
    ).toThrow();
    expect(() =>
      cursorModelSelection(activeAlphaInfo, legacyCursorModelRef("alpha[model=beta]")),
    ).toThrow();
    expect(() =>
      cursorModelSelection(activeAlphaInfo, legacyCursorModelRef("alpha[fast=true]")),
    ).toThrow();
  });
});

describe("Cursor Auto Optimize For", () => {
  // Shape reported by cursor-agent 2026.10.01 for its Auto model.
  const optimizeFor: SessionConfigOption & { type: "select" } = {
    id: "optimize_for",
    name: "Optimize For",
    description: "How Cursor Router picks a model for each request. Cost uses classic Auto.",
    category: "model_config",
    type: "select",
    currentValue: "balanced",
    options: [
      { value: "intelligence", name: "Intelligence" },
      { value: "balanced", name: "Balance" },
      { value: "cost", name: "Cost" },
    ],
  };
  const autoModel = select("model", "auto-smart", ["auto-smart", "alpha"], "model");
  const autoInfo: CursorSessionInfo = {
    sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    configOptions: [autoModel, optimizeFor],
    nativeModels: [
      { value: "auto-smart", name: "Auto", configOptions: [optimizeFor] },
      { value: "alpha", name: "Alpha", configOptions: [thinking, effort, context] },
    ],
  };
  const choice = (value: string) =>
    required(
      cursorThinking(autoInfo.configOptions).find(({ values }) =>
        values.some(([id, entry]) => id === "optimize_for" && entry === value),
      ),
    );

  it("offers Optimize For as Auto's Thinking and keeps it out of the Model Ref", () => {
    const catalog = cursorCatalog(autoInfo);
    const auto = required(
      catalog.models.find(({ ref }) => ref.id === cursorModelRef("auto-smart").id),
    );
    expect(auto.ref).toEqual(cursorModelRef("auto-smart"));
    expect(
      (auto.supportedThinkingOptionIds ?? []).map(
        (id) => catalog.thinkingOptions.find((option) => option.id === id)?.label,
      ),
    ).toEqual(["Intelligence", "Balance", "Cost"]);
    expect(catalog.defaultModel).toEqual(cursorModelRef("auto-smart"));
    expect(catalog.defaultThinkingOptionId).toBe(choice("balanced").id);
    // Non-Fast model_config parameters such as context also stay out of the Model Ref.
    expect(cursorCatalog(info).defaultModel).toEqual(cursorModelRef("alpha"));
  });

  it("applies an Optimize For choice and keeps the confirmed Model selectable", async () => {
    const transport = new CursorTransport({ cwd: process.cwd(), environment: {} });
    transport.sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    let options = structuredClone(autoInfo.configOptions ?? []);
    const configure = vi.spyOn(transport, "configure").mockImplementation(async (id, value) => {
      options = options.map((option) =>
        option.id === id ? ({ ...option, currentValue: value } as SessionConfigOption) : option,
      );
      return { configOptions: structuredClone(options) };
    });
    vi.spyOn(transport, "close").mockResolvedValue();
    const session = new CursorSession(transport, structuredClone(autoInfo), () => {});
    const done = (async () => {
      for await (const output of session.outputs) void output;
    })();
    try {
      const intelligence = choice("intelligence");
      expect(
        await session.execute({ type: "thinking.select", thinkingOptionId: intelligence.id }),
      ).toEqual({ ok: true, value: { completed: true } });
      expect(configure).toHaveBeenCalledWith("optimize_for", "intelligence");
      expect(session.initialState.effectiveThinkingOptionId).toBe(intelligence.id);
      expect(session.initialState.effectiveModel).toEqual(cursorModelRef("auto-smart"));
      const catalog = cursorCatalog(session.info);
      expect(
        catalog.models.some(({ ref }) => ref.id === session.initialState.effectiveModel?.id),
      ).toBe(true);
    } finally {
      await session.close();
      await done;
    }
  });

  it("still accepts a legacy Auto Ref that carried Optimize For", () => {
    expect(
      cursorModelSelection(autoInfo, legacyCursorModelRef("auto-smart[optimize_for=cost]")),
    ).toEqual([
      ["model", "auto-smart"],
      ["optimize_for", "cost"],
    ]);
  });
});

describe("Cursor advertised slash commands", () => {
  const native = [
    { name: "review", description: "Review changes" },
    { name: "copy-request-id", description: "Copy request ID" },
  ];
  it("honors explicit native command input while retaining legacy custom arguments", () => {
    const catalog = cursorCommands([
      ...native,
      { name: "status", description: "Native local status", input: null },
      { name: "search", description: "Search", input: { hint: "query" } },
    ]);
    expect(catalog.commands.map(({ id, argumentMode }) => [id, argumentMode])).toEqual([
      ["cursor.review", "text"],
      ["cursor.copy-request-id", "none"],
      ["cursor.status", "none"],
      ["cursor.search", "text"],
    ]);
    expect(
      cursorCommandPrompt(
        { turnId, commandId: "cursor.status", arguments: { text: "x" } },
        catalog,
      ),
    ).toMatchObject({ error: { code: "invalidRequest" } });
  });
  it("rejects unadvertised commands and invalid arguments", () => {
    const catalog = cursorCommands(native);
    expect(cursorCommandPrompt({ turnId, commandId: "cursor.compact" }, catalog)).toMatchObject({
      error: { code: "unsupported" },
    });
    expect(
      cursorCommandPrompt(
        { turnId, commandId: "cursor.review", arguments: { unexpected: true } },
        catalog,
      ),
    ).toMatchObject({ error: { code: "invalidRequest" } });
    expect(
      cursorCommandPrompt(
        { turnId, commandId: "cursor.copy-request-id", arguments: { text: "x" } },
        catalog,
      ),
    ).toMatchObject({ ok: false });
    expect(
      cursorCommandPrompt(
        { turnId, commandId: "cursor.review", arguments: { text: "latest changes" } },
        catalog,
      ),
    ).toEqual({ ok: true, value: "/review latest changes" });
  });
  it.each(["review", "copy-request-id"])("uses native history semantics for %s", async (name) => {
    const f = setup();
    f.transport.availableCommands = native;
    const prompt = vi.spyOn(f.transport, "prompt").mockImplementation(async (text, callbacks) => {
      callbacks.update({
        sessionId: f.transport.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "native output" },
        },
      });
      if (name === "review") history.turns.push({ id: "native-command-turn", text });
      return { stopReason: "end_turn" };
    });
    try {
      expect(
        await f.session.commands.execute({ turnId, commandId: `cursor.${name}` }),
      ).toMatchObject({ ok: true });
      await vi.waitFor(() =>
        expect(
          f.outputs.some(
            (output) => output.kind === "event" && output.event.type === "turn.completed",
          ),
        ).toBe(true),
      );
      const terminal = f.outputs.find(
        (output) => output.kind === "event" && output.event.type === "turn.completed",
      );
      expect(terminal).toMatchObject({ event: { outcome: { status: "succeeded" } } });
      if (name === "copy-request-id")
        expect(terminal).not.toMatchObject({ event: { nativeTurnRef: expect.anything() } });
      else
        expect(terminal).toMatchObject({
          event: { nativeTurnRef: { nativeTurnKey: "native-command-turn" } },
        });
      expect(prompt).toHaveBeenCalledWith(`/${name}`, expect.anything());
      expect(
        await f.session.commands.execute({ turnId, commandId: `cursor.${name}` }),
      ).toMatchObject({ error: { code: "invalidState" } });
    } finally {
      await f.session.close();
      await f.done;
    }
    expect(await f.session.commands.list()).toMatchObject({ error: { code: "invalidState" } });
  });
});

describe("Cursor catalog parameter defaults", () => {
  // Shape reported by cursor-agent 2026.10.22: `session/new` reflects the user's remembered
  // parameters for the live model, while `cursor/list_available_models` reports Cursor's built-in
  // defaults for every model (Grok defaults to Fast).
  const fast = (value: string) => select("fast", value, ["false", "true"], "model_config");
  const grokContext = select("context", "256k", ["256k", "500k"], "model_config");
  const liveModel = select("model", "alpha", ["alpha", "grok"], "model");
  const liveInfo: CursorSessionInfo = {
    sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    configOptions: [liveModel, effort, context, fast("false")],
    nativeModels: [
      { value: "alpha", name: "Alpha", configOptions: [effort, context, fast("true")] },
      { value: "grok", name: "Grok", configOptions: [effort, grokContext, fast("true")] },
    ],
  };

  it("uses native IDs with serviceTier priority for Fast across live and non-live models", () => {
    const catalog = cursorCatalog(liveInfo);
    expect(harnessModelCatalogSchema.safeParse(catalog).success).toBe(true);
    expect(catalog.defaultModel).toEqual({ id: "alpha" });
    expect(catalog.models.map(({ ref, fastModel }) => [ref, fastModel])).toEqual([
      [{ id: "alpha" }, { id: "alpha", serviceTier: "priority" }],
      [{ id: "grok" }, { id: "grok", serviceTier: "priority" }],
    ]);
    expect(catalog.models[1]?.supportedThinkingOptionIds).toEqual(["effort=low", "effort=high"]);
    expect(cursorModelSelection(liveInfo, cursorModelRef("grok", "priority"))).toEqual([
      ["model", "grok"],
      ["fast", "true"],
    ]);
    expect(cursorModelSelection(liveInfo, cursorModelRef("grok"))).toEqual([
      ["model", "grok"],
      ["fast", "false"],
    ]);
  });

  it("offers no Fast variant for models without a Fast parameter and rejects unsupported tiers", () => {
    const infoWithoutFast: CursorSessionInfo = {
      ...liveInfo,
      configOptions: [liveModel, effort, context],
      nativeModels: [{ value: "alpha", name: "Alpha", configOptions: [effort, context] }],
    };
    expect(cursorCatalog(infoWithoutFast).models).toEqual([
      expect.not.objectContaining({ fastModel: expect.anything() }),
      expect.objectContaining({ ref: { id: "grok" } }),
    ]);
    expect(() =>
      cursorModelSelection(infoWithoutFast, cursorModelRef("alpha", "priority")),
    ).toThrow();
    expect(() =>
      cursorModelSelection(
        liveInfo,
        harnessModelRefSchema.parse({ id: "alpha", serviceTier: "ultrafast" }),
      ),
    ).toThrow();
    expect(() =>
      cursorModelSelection(
        liveInfo,
        harnessModelRefSchema.parse({
          id: legacyCursorModelRef("alpha").id,
          serviceTier: "priority",
        }),
      ),
    ).toThrow();
  });

  it("switches the live model between Normal and Fast, explicitly writing fast=false on Fast -> Normal", async () => {
    const transport = new CursorTransport({ cwd: process.cwd(), environment: {} });
    transport.sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    let currentFast = "false";
    const configure = vi.spyOn(transport, "configure").mockImplementation(async (id, value) => {
      if (id !== "fast" || (value !== "true" && value !== "false"))
        throw new Error(`unexpected ${id}=${value}`);
      currentFast = value;
      return { configOptions: [liveModel, effort, context, fast(currentFast)] };
    });
    vi.spyOn(transport, "close").mockResolvedValue();
    const session = new CursorSession(transport, structuredClone(liveInfo), () => {});
    const done = (async () => {
      for await (const output of session.outputs) void output;
    })();
    try {
      const alphaNormal = required(cursorCatalog(liveInfo).models[0]?.ref);
      const alphaFast = required(cursorCatalog(liveInfo).models[0]?.fastModel);
      expect(alphaNormal).toEqual({ id: "alpha" });
      expect(alphaFast).toEqual({ id: "alpha", serviceTier: "priority" });

      expect(await session.execute({ type: "model.select", model: alphaFast })).toEqual({
        ok: true,
        value: { completed: true },
      });
      expect(configure).toHaveBeenNthCalledWith(1, "fast", "true");
      expect(session.initialState.effectiveModel).toEqual(alphaFast);
      expect(cursorCatalog(session.info).defaultModel).toEqual(alphaFast);

      expect(await session.execute({ type: "model.select", model: alphaNormal })).toEqual({
        ok: true,
        value: { completed: true },
      });
      expect(configure).toHaveBeenNthCalledWith(2, "fast", "false");
      expect(session.initialState.effectiveModel).toEqual(alphaNormal);
      expect(cursorCatalog(session.info).defaultModel).toEqual(alphaNormal);
    } finally {
      await session.close();
      await done;
    }
  });

  it("keeps the user's remembered parameters and matches the inspection catalog when switching models", async () => {
    const inspectCatalog = cursorCatalog(liveInfo);
    const transport = new CursorTransport({ cwd: process.cwd(), environment: {} });
    transport.sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const remembered = [
      select("model", "grok", ["alpha", "grok"], "model"),
      effort,
      grokContext,
      fast("false"),
    ];
    const configure = vi.spyOn(transport, "configure").mockImplementation(async (id, value) => {
      if (id !== "model" || value !== "grok") throw new Error(`unexpected ${id}=${value}`);
      return { configOptions: structuredClone(remembered) };
    });
    vi.spyOn(transport, "close").mockResolvedValue();
    const session = new CursorSession(transport, structuredClone(liveInfo), () => {});
    const done = (async () => {
      for await (const output of session.outputs) void output;
    })();
    try {
      const grok = required(inspectCatalog.models.find(({ label }) => label === "grok")).ref;
      expect(await session.execute({ type: "model.select", model: grok })).toEqual({
        ok: true,
        value: { completed: true },
      });
      expect(configure).toHaveBeenCalledTimes(1);
      expect(configure).not.toHaveBeenCalledWith("fast", expect.anything());
      expect(configure).not.toHaveBeenCalledWith("context", expect.anything());
      expect(session.initialState.effectiveModel).toEqual({ id: "grok" });
      expect(catalogModelForRef(inspectCatalog, session.initialState.effectiveModel)?.ref).toEqual(
        grok,
      );
      expect(
        catalogModelForRef(cursorCatalog(session.info), session.initialState.effectiveModel)?.ref,
      ).toEqual(grok);
    } finally {
      await session.close();
      await done;
    }
  });

  it("re-verifies live Fast state after switching models across remembered, stale-cache, unsupported, and legacy-CLI scenarios", async () => {
    // 1. Target model restores remembered fast=true while normal tier was requested -> explicitly writes fast=false.
    {
      const transport = new CursorTransport({ cwd: process.cwd(), environment: {} });
      transport.sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      let current = structuredClone(liveInfo.configOptions ?? []);
      const configure = vi.spyOn(transport, "configure").mockImplementation(async (id, value) => {
        if (id === "model" && value === "grok") {
          current = [
            select("model", "grok", ["alpha", "grok"], "model"),
            effort,
            grokContext,
            fast("true"),
          ];
        } else if (id === "fast") {
          current = [
            select("model", "grok", ["alpha", "grok"], "model"),
            effort,
            grokContext,
            fast(value),
          ];
        }
        return { configOptions: structuredClone(current) };
      });
      vi.spyOn(transport, "close").mockResolvedValue();
      const session = new CursorSession(transport, structuredClone(liveInfo), () => {});
      const done = (async () => {
        for await (const output of session.outputs) void output;
      })();
      try {
        expect(
          await session.execute({ type: "model.select", model: cursorModelRef("grok") }),
        ).toEqual({
          ok: true,
          value: { completed: true },
        });
        expect(configure.mock.calls).toEqual([
          ["model", "grok"],
          ["fast", "false"],
        ]);
        expect(session.initialState.effectiveModel).toEqual({ id: "grok" });
      } finally {
        await session.close();
        await done;
      }
    }

    // 2. Stale cache says target supports Fast, but live configOptions after switch omits Fast:
    //    - Normal tier succeeds without writing fast=false.
    //    - Priority tier fails while publishing the already-confirmed native normal model.
    {
      const transport = new CursorTransport({ cwd: process.cwd(), environment: {} });
      transport.sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      const configure = vi.spyOn(transport, "configure").mockImplementation(async (id, value) => {
        if (id === "model" && value === "grok") {
          return {
            configOptions: [
              select("model", "grok", ["alpha", "grok"], "model"),
              effort,
              grokContext,
            ],
          };
        }
        throw new Error(`unexpected ${id}=${value}`);
      });
      vi.spyOn(transport, "close").mockResolvedValue();
      const session = new CursorSession(transport, structuredClone(liveInfo), () => {});
      const outputs: HarnessOutput[] = [];
      const done = (async () => {
        for await (const output of session.outputs) outputs.push(output);
      })();
      try {
        expect(
          await session.execute({ type: "model.select", model: cursorModelRef("grok") }),
        ).toEqual({
          ok: true,
          value: { completed: true },
        });
        expect(configure).toHaveBeenCalledTimes(1);
        expect(configure).not.toHaveBeenCalledWith("fast", expect.anything());
        expect(session.initialState.effectiveModel).toEqual({ id: "grok" });
      } finally {
        await session.close();
        await done;
      }

      const transport2 = new CursorTransport({ cwd: process.cwd(), environment: {} });
      transport2.sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      const configure2 = vi.spyOn(transport2, "configure").mockImplementation(async (id, value) => {
        if (id === "model" && value === "grok") {
          return {
            configOptions: [
              select("model", "grok", ["alpha", "grok"], "model"),
              effort,
              grokContext,
            ],
          };
        }
        throw new Error(`unexpected ${id}=${value}`);
      });
      vi.spyOn(transport2, "close").mockResolvedValue();
      const session2 = new CursorSession(transport2, structuredClone(liveInfo), () => {});
      const outputs2: HarnessOutput[] = [];
      const done2 = (async () => {
        for await (const output of session2.outputs) outputs2.push(output);
      })();
      try {
        expect(
          await session2.execute({
            type: "model.select",
            model: cursorModelRef("grok", "priority"),
          }),
        ).toMatchObject({ ok: false });
        expect(configure2).toHaveBeenCalledTimes(1);
        expect(session2.initialState.effectiveModel).toEqual({ id: "grok" });
        expect(outputs2).toContainEqual({
          kind: "event",
          event: {
            type: "session.state.changed",
            state: expect.objectContaining({ effectiveModel: { id: "grok" } }),
          },
        });
      } finally {
        await session2.close();
        await done2;
      }
    }

    // 3. Current model is Fast (fast=true), target model does not support Fast -> normal succeeds, priority rejected.
    {
      const startFastInfo: CursorSessionInfo = {
        sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        configOptions: [select("model", "alpha", ["alpha", "auto"], "model"), fast("true")],
        nativeModels: [
          { value: "alpha", name: "Alpha", configOptions: [fast("true")] },
          { value: "auto", name: "Auto", configOptions: [] },
        ],
      };
      const transport = new CursorTransport({ cwd: process.cwd(), environment: {} });
      transport.sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      const configure = vi.spyOn(transport, "configure").mockResolvedValue({
        configOptions: [select("model", "auto", ["alpha", "auto"], "model")],
      });
      vi.spyOn(transport, "close").mockResolvedValue();
      const session = new CursorSession(transport, structuredClone(startFastInfo), () => {});
      const done = (async () => {
        for await (const output of session.outputs) void output;
      })();
      try {
        expect(session.initialState.effectiveModel).toEqual({
          id: "alpha",
          serviceTier: "priority",
        });
        expect(
          await session.execute({
            type: "model.select",
            model: cursorModelRef("auto", "priority"),
          }),
        ).toMatchObject({ ok: false });
        expect(configure).not.toHaveBeenCalled();
        expect(
          await session.execute({ type: "model.select", model: cursorModelRef("auto") }),
        ).toEqual({
          ok: true,
          value: { completed: true },
        });
        expect(configure).toHaveBeenCalledWith("model", "auto");
        expect(session.initialState.effectiveModel).toEqual({ id: "auto" });
      } finally {
        await session.close();
        await done;
      }
    }

    // 4. Older CLI with no parameterized nativeModels: switching to normal target that unexpectedly
    //    restores live fast=true still writes fast=false; if fast=false fails, published state stays fast.
    {
      const legacyCliInfo: CursorSessionInfo = {
        sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        configOptions: [select("model", "alpha", ["alpha", "grok"], "model")],
      };
      const transport = new CursorTransport({ cwd: process.cwd(), environment: {} });
      transport.sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      const configure = vi.spyOn(transport, "configure").mockImplementation(async (id, value) => {
        if (id === "model" && value === "grok") {
          return {
            configOptions: [select("model", "grok", ["alpha", "grok"], "model"), fast("true")],
          };
        }
        if (id === "fast" && value === "false") {
          throw new Error("native rejected fast reset");
        }
        throw new Error(`unexpected ${id}=${value}`);
      });
      vi.spyOn(transport, "close").mockResolvedValue();
      const session = new CursorSession(transport, structuredClone(legacyCliInfo), () => {});
      const outputs: HarnessOutput[] = [];
      const done = (async () => {
        for await (const output of session.outputs) outputs.push(output);
      })();
      try {
        expect(
          await session.execute({
            type: "model.select",
            model: cursorModelRef("grok", "priority"),
          }),
        ).toMatchObject({ ok: false });
        expect(configure).not.toHaveBeenCalled();

        expect(
          await session.execute({ type: "model.select", model: cursorModelRef("grok") }),
        ).toMatchObject({
          ok: false,
        });
        expect(configure.mock.calls).toEqual([
          ["model", "grok"],
          ["fast", "false"],
        ]);
        // Confirmed native state after model switch must remain published without faking success.
        expect(session.initialState.effectiveModel).toEqual({
          id: "grok",
          serviceTier: "priority",
        });
        expect(outputs).toContainEqual({
          kind: "event",
          event: {
            type: "session.state.changed",
            state: expect.objectContaining({
              effectiveModel: { id: "grok", serviceTier: "priority" },
            }),
          },
        });
      } finally {
        await session.close();
        await done;
      }
    }
  });

  it("matches the inspection catalog and allows Thinking selection after switching to a context-bearing model without Fast", async () => {
    const startInfo: CursorSessionInfo = {
      sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      configOptions: [select("model", "auto-smart", ["auto-smart", "grok-4.7"], "model")],
      nativeModels: [
        { value: "auto-smart", name: "Auto", configOptions: [] },
        { value: "grok-4.7", name: "Grok 4.7", configOptions: [effort, grokContext] },
      ],
    };
    const inspectCatalog = cursorCatalog(startInfo);
    const transport = new CursorTransport({ cwd: process.cwd(), environment: {} });
    transport.sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    let currentOptions = structuredClone(startInfo.configOptions ?? []);
    const configure = vi.spyOn(transport, "configure").mockImplementation(async (id, value) => {
      if (id === "model" && value === "grok-4.7") {
        currentOptions = [
          select("model", "grok-4.7", ["auto-smart", "grok-4.7"], "model"),
          structuredClone(effort),
          structuredClone(grokContext),
        ];
      } else {
        currentOptions = currentOptions.map((option) =>
          option.id === id ? ({ ...option, currentValue: value } as SessionConfigOption) : option,
        );
      }
      return { configOptions: structuredClone(currentOptions) };
    });
    vi.spyOn(transport, "close").mockResolvedValue();
    const session = new CursorSession(transport, structuredClone(startInfo), () => {});
    const done = (async () => {
      for await (const output of session.outputs) void output;
    })();
    try {
      const grokEntry = required(
        inspectCatalog.models.find(({ ref }) => ref.id === cursorModelRef("grok-4.7").id),
      );
      expect(grokEntry.supportedThinkingOptionIds).toEqual(["effort=low", "effort=high"]);
      expect(await session.execute({ type: "model.select", model: grokEntry.ref })).toEqual({
        ok: true,
        value: { completed: true },
      });
      expect(configure).toHaveBeenCalledWith("model", "grok-4.7");
      expect(configure).not.toHaveBeenCalledWith("context", expect.anything());
      expect(session.initialState.effectiveModel).toEqual(grokEntry.ref);
      expect(catalogModelForRef(inspectCatalog, session.initialState.effectiveModel)).toEqual(
        grokEntry,
      );
      const lowEffort = required(
        cursorThinking(session.info.configOptions).find(({ values }) =>
          values.some(([id, value]) => id === "effort" && value === "low"),
        ),
      );
      expect(lowEffort.id).toBe("effort=low");
      expect(
        await session.execute({ type: "thinking.select", thinkingOptionId: lowEffort.id }),
      ).toEqual({ ok: true, value: { completed: true } });
      expect(session.initialState.effectiveModel).toEqual(grokEntry.ref);
      expect(session.initialState.effectiveThinkingOptionId).toBe(lowEffort.id);
    } finally {
      await session.close();
      await done;
    }
  });

  it("normalizes legacy Base64URL and parameterized Cursor Model Refs to native catalog entries without splitting literal native IDs", () => {
    const adapter = new CursorAdapter();
    const mixedInfo: CursorSessionInfo = {
      sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      configOptions: [
        select(
          "model",
          "auto-smart",
          [
            "auto-smart",
            "grok",
            "grok-4.7",
            "model",
            "model[effort=high]",
            "foo",
            "foo~fast",
            "cursor.Z3Jvaw",
            "cursor-native:x",
          ],
          "model",
        ),
      ],
      nativeModels: [
        { value: "auto-smart", name: "Auto", configOptions: [] },
        { value: "grok", name: "Grok", configOptions: [effort, grokContext, fast("true")] },
        { value: "grok-4.7", name: "Grok 4.7", configOptions: [effort, grokContext] },
        { value: "model", name: "Model", configOptions: [] },
        { value: "model[effort=high]", name: "Literal Bracketed", configOptions: [] },
        { value: "foo", name: "Foo", configOptions: [fast("false")] },
        { value: "foo~fast", name: "Literal Foo Fast", configOptions: [fast("false")] },
        { value: "cursor.Z3Jvaw", name: "Literal Legacy Prefix", configOptions: [] },
        { value: "cursor-native:x", name: "Literal Escape Prefix", configOptions: [] },
      ],
    };
    const catalog = cursorCatalog(mixedInfo);
    expect(harnessModelCatalogSchema.safeParse(catalog).success).toBe(true);

    // Current native/priority/escaped refs pass through unchanged.
    expect(adapter.normalizeStoredModelRef(cursorModelRef("grok-4.7"), catalog)).toEqual({
      id: "grok-4.7",
    });
    expect(adapter.normalizeStoredModelRef(cursorModelRef("grok", "priority"), catalog)).toEqual({
      id: "grok",
      serviceTier: "priority",
    });

    // Legacy Base64URL and parameterized refs migrate to native/priority refs.
    expect(adapter.normalizeStoredModelRef(legacyCursorModelRef("grok-4.7"), catalog)).toEqual({
      id: "grok-4.7",
    });
    expect(
      adapter.normalizeStoredModelRef(legacyCursorModelRef("grok-4.7[context=256k]"), catalog),
    ).toEqual({ id: "grok-4.7" });
    // Without fastModel metadata, fast=true must not silently downgrade to the normal tier.
    expect(
      adapter.normalizeStoredModelRef(
        legacyCursorModelRef("grok-4.7[context=256k,fast=true]"),
        catalog,
      ),
    ).toBeUndefined();
    expect(
      adapter.normalizeStoredModelRef(
        legacyCursorModelRef("grok[context=256k,fast=false]"),
        catalog,
      ),
    ).toEqual({ id: "grok" });
    expect(
      adapter.normalizeStoredModelRef(
        legacyCursorModelRef("grok[context=256k,fast=true]"),
        catalog,
      ),
    ).toEqual({ id: "grok", serviceTier: "priority" });
    expect(adapter.normalizeStoredModelRef(legacyCursorModelRef("grok"), catalog)).toEqual({
      id: "grok",
    });

    // Exact native match takes precedence over legacy bracket parsing.
    expect(
      adapter.normalizeStoredModelRef(legacyCursorModelRef("model[effort=high]"), catalog),
    ).toEqual({ id: "model[effort=high]" });

    // Reserved suffix/namespace collisions round-trip cleanly and stay distinct in Role strings.
    const fooFast = cursorModelRef("foo", "priority");
    const literalFooFast = cursorModelRef("foo~fast");
    const literalFooFastPriority = cursorModelRef("foo~fast", "priority");
    expect(formatRoleModel(fooFast)).toBe("foo~fast");
    expect(formatRoleModel(literalFooFast)).toBe("cursor-native:foo%7Efast");
    expect(formatRoleModel(literalFooFastPriority)).toBe("cursor-native:foo%7Efast~fast");
    expect(parseRoleModelRef(formatRoleModel(fooFast))).toEqual(fooFast);
    expect(parseRoleModelRef(formatRoleModel(literalFooFast))).toEqual(literalFooFast);
    expect(parseRoleModelRef(formatRoleModel(literalFooFastPriority))).toEqual(
      literalFooFastPriority,
    );

    expect(
      adapter.normalizeStoredModelRef(legacyCursorModelRef("foo~fast[fast=true]"), catalog),
    ).toEqual(literalFooFastPriority);
    expect(adapter.normalizeStoredModelRef(legacyCursorModelRef("cursor.Z3Jvaw"), catalog)).toEqual(
      { id: "cursor-native:cursor.Z3Jvaw" },
    );
    expect(
      adapter.normalizeStoredModelRef(legacyCursorModelRef("cursor-native:x"), catalog),
    ).toEqual({ id: "cursor-native:cursor-native%3Ax" });
    // Legacy `cursor.Z3Jvaw` (base64url of "grok") still migrates unambiguously to `grok`.
    expect(
      adapter.normalizeStoredModelRef(
        harnessModelRefSchema.parse({ id: "cursor.Z3Jvaw" }),
        catalog,
      ),
    ).toEqual({ id: "grok" });

    // Escaped reserved-suffix models (`foo~fast`) can be selected live in both normal and priority tiers.
    const reservedInfo: CursorSessionInfo = {
      sessionId: "cursor-reserved",
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "grok",
          options: [
            { value: "grok", name: "Grok" },
            { value: "foo~fast", name: "Foo Fast Literal" },
          ],
        },
      ],
      nativeModels: [
        {
          value: "foo~fast",
          name: "Foo Fast Literal",
          configOptions: [
            {
              id: "fast",
              name: "Fast",
              category: "model_config",
              type: "select",
              currentValue: "false",
              options: [
                { value: "false", name: "Off" },
                { value: "true", name: "On" },
              ],
            },
          ],
        },
      ],
    };
    expect(cursorModelSelection(reservedInfo, literalFooFast)).toEqual([
      ["model", "foo~fast"],
      ["fast", "false"],
    ]);
    expect(cursorModelSelection(reservedInfo, literalFooFastPriority)).toEqual([
      ["model", "foo~fast"],
      ["fast", "true"],
    ]);

    // Malformed, unknown, non-canonical, and unsupported-tier inputs return undefined.
    expect(
      adapter.normalizeStoredModelRef(legacyCursorModelRef("missing[context=256k]"), catalog),
    ).toBeUndefined();
    expect(
      adapter.normalizeStoredModelRef(
        legacyCursorModelRef("grok[context=256k,fast=maybe]"),
        catalog,
      ),
    ).toBeUndefined();
    expect(
      adapter.normalizeStoredModelRef(
        legacyCursorModelRef("grok[context=256k,context=500k]"),
        catalog,
      ),
    ).toBeUndefined();
    expect(
      adapter.normalizeStoredModelRef(legacyCursorModelRef("grok[broken]"), catalog),
    ).toBeUndefined();
    expect(
      adapter.normalizeStoredModelRef(harnessModelRefSchema.parse({ id: "other.Z3Jvaw" }), catalog),
    ).toBeUndefined();
    expect(
      adapter.normalizeStoredModelRef(
        harnessModelRefSchema.parse({ id: "cursor.Z3Jvaw==" }),
        catalog,
      ),
    ).toBeUndefined();
    expect(
      adapter.normalizeStoredModelRef(
        harnessModelRefSchema.parse({ id: "cursor-native:grok" }),
        catalog,
      ),
    ).toBeUndefined();
    expect(
      adapter.normalizeStoredModelRef(
        harnessModelRefSchema.parse({ id: cursorModelRef("grok-4.7").id, serviceTier: "priority" }),
        catalog,
      ),
    ).toBeUndefined();
    expect(
      adapter.normalizeStoredModelRef(
        harnessModelRefSchema.parse({ id: cursorModelRef("grok").id, serviceTier: "ultrafast" }),
        catalog,
      ),
    ).toBeUndefined();
  });
});

describe("Cursor canonical Thinking combinations and migration", () => {
  it("produces deterministic canonical IDs independent of option order while preserving native configure order", async () => {
    const thinkingFirst = cursorThinking([model, thinking, effort, context]);
    const effortFirst = cursorThinking([model, effort, thinking, context]);
    expect(thinkingFirst.map(({ id }) => id)).toEqual([
      "effort=low,thinking=false",
      "effort=high,thinking=false",
      "effort=low,thinking=true",
      "effort=high,thinking=true",
    ]);
    expect(new Set(effortFirst.map(({ id }) => id))).toEqual(
      new Set(thinkingFirst.map(({ id }) => id)),
    );

    // Native configOptions has [thinking, effort], so configure must run thinking BEFORE effort
    // even though the canonical ID sorts `effort` before `thinking`.
    const f = setup();
    try {
      const targetId = harnessThinkingOptionIdSchema.parse("effort=low,thinking=false");
      expect(
        await f.session.execute({ type: "thinking.select", thinkingOptionId: targetId }),
      ).toEqual({
        ok: true,
        value: { completed: true },
      });
      expect(vi.mocked(f.transport.configure).mock.calls).toEqual([
        ["thinking", "false"],
        ["effort", "low"],
      ]);
      expect(f.session.initialState.effectiveThinkingOptionId).toBe(targetId);
    } finally {
      await f.session.close();
      await f.done;
    }
  });

  it("round-trips commas, equals, percent, slashes, spaces, Chinese, and empty values and rejects malformed encodings", () => {
    const cases: Array<[Array<[string, string]>, string]> = [
      [[["effort", "high,extra"]], "effort=high%2Cextra"],
      [[["a=b", "x"]], "a%3Db=x"],
      [[["effort", "a/b"]], "effort=a%2Fb"],
      [[["effort", "high effort"]], "effort=high%20effort"],
      [[["effort", "%2C"]], "effort=%252C"],
      [[["effort", "高"]], "effort=%E9%AB%98"],
      [[["effort", ""]], "effort="],
      [
        [
          ["thinking", "true"],
          ["effort", "high"],
        ],
        "effort=high,thinking=true",
      ],
    ];
    for (const [entries, expected] of cases) {
      const encoded = encodeCursorThinkingOptionId(entries);
      expect(encoded).toBe(expected);
      const expectedSorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      expect(decodeCursorThinkingOptionId(expected)).toEqual(expectedSorted);
    }

    // Duplicate keys, empty key, empty input, lone surrogates fail encoding.
    expect(encodeCursorThinkingOptionId([])).toBeUndefined();
    expect(
      encodeCursorThinkingOptionId([
        ["effort", "low"],
        ["effort", "high"],
      ]),
    ).toBeUndefined();
    expect(encodeCursorThinkingOptionId([["", "high"]])).toBeUndefined();
    expect(encodeCursorThinkingOptionId([["effort", "\uD800"]])).toBeUndefined();

    // Non-canonical order, duplicate keys, lowercase hex, truncated/bad escapes, over-encoding, bad UTF-8 fail decoding.
    for (const invalid of [
      "thinking=true,effort=high",
      "effort=low,effort=high",
      "effort=high%2c",
      "effort=high%2",
      "effort=high%ZZ",
      "effort=%61",
      "effort=%FF",
      "=high",
      "effort",
      "effort=a=b",
      "effort=high,",
      ",effort=high",
    ]) {
      expect(decodeCursorThinkingOptionId(invalid)).toBeUndefined();
    }
  });

  it("blocks injecting fast, context, or mode through thinking.select", async () => {
    const fastOption = select("fast", "false", ["false", "true"], "model_config");
    const modeOption = select("mode", "agent", ["agent", "plan", "ask"], "mode");
    const sessionInfo: CursorSessionInfo = {
      sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      configOptions: [model, modeOption, thinking, effort, context, fastOption],
      nativeModels: [
        { value: "alpha", name: "Alpha", configOptions: [thinking, effort, context, fastOption] },
      ],
    };
    const transport = new CursorTransport({ cwd: process.cwd(), environment: {} });
    transport.sessionId = sessionInfo.sessionId;
    const configure = vi.spyOn(transport, "configure");
    vi.spyOn(transport, "close").mockResolvedValue();
    const session = new CursorSession(transport, structuredClone(sessionInfo), () => {});
    const done = (async () => {
      for await (const output of session.outputs) void output;
    })();
    try {
      for (const injected of ["fast=true", "context=1m", "mode=plan", "effort=low,fast=true"]) {
        expect(
          await session.execute({
            type: "thinking.select",
            thinkingOptionId: harnessThinkingOptionIdSchema.parse(injected),
          }),
        ).toMatchObject({ ok: false, error: { code: "unsupported" } });
      }
      expect(configure).not.toHaveBeenCalled();
    } finally {
      await session.close();
      await done;
    }
  });

  it("normalizes legacy cursor.<base64url> Thinking IDs regardless of tuple order and rejects partial or malformed inputs", () => {
    const adapter = new CursorAdapter();
    const singleEffortInfo: CursorSessionInfo = {
      sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      configOptions: [select("model", "alpha", ["alpha", "beta"], "model"), thinking, effort],
      nativeModels: [
        { value: "alpha", name: "Alpha", configOptions: [thinking, effort] },
        { value: "beta", name: "Beta", configOptions: [effort] },
      ],
    };
    const catalog = cursorCatalog(singleEffortInfo);
    const alphaRef = cursorModelRef("alpha");
    const betaRef = cursorModelRef("beta");

    // Reordered legacy tuples normalize to the same canonical ID.
    expect(
      adapter.normalizeStoredThinkingOptionId(
        legacyCursorThinkingId([
          ["thinking", "true"],
          ["effort", "low"],
        ]),
        catalog,
        alphaRef,
      ),
    ).toBe("effort=low,thinking=true");
    expect(
      adapter.normalizeStoredThinkingOptionId(
        legacyCursorThinkingId([
          ["effort", "low"],
          ["thinking", "true"],
        ]),
        catalog,
        alphaRef,
      ),
    ).toBe("effort=low,thinking=true");
    // Without model, matches against catalog-wide thinkingOptions.
    expect(
      adapter.normalizeStoredThinkingOptionId(
        legacyCursorThinkingId([
          ["thinking", "true"],
          ["effort", "low"],
        ]),
        catalog,
      ),
    ).toBe("effort=low,thinking=true");

    // Partial field matching is strictly rejected in both directions.
    expect(
      normalizeStoredCursorThinkingOptionId(
        legacyCursorThinkingId([
          ["thinking", "true"],
          ["effort", "high"],
        ]),
        catalog,
        betaRef,
      ),
    ).toBeUndefined();
    expect(
      normalizeStoredCursorThinkingOptionId(
        legacyCursorThinkingId([["effort", "high"]]),
        catalog,
        alphaRef,
      ),
    ).toBeUndefined();

    // Malformed legacy JSON, duplicate keys, non-canonical base64url, non-thinking params rejected.
    const rawLegacy = (payload: string) =>
      harnessThinkingOptionIdSchema.parse(
        `cursor.${Buffer.from(payload, "utf8").toString("base64url")}`,
      );
    for (const invalid of [
      rawLegacy("[]"),
      rawLegacy("{}"),
      rawLegacy('"effort=high"'),
      rawLegacy('[["effort"]]'),
      rawLegacy('[["effort","high","extra"]]'),
      rawLegacy('[["effort",1]]'),
      rawLegacy('[["","high"]]'),
      rawLegacy('[["effort","low"],["effort","high"]]'),
      rawLegacy("not-json"),
      harnessThinkingOptionIdSchema.parse("cursor.W10="),
      harnessThinkingOptionIdSchema.parse("cursor.////"),
      legacyCursorThinkingId([["fast", "true"]]),
      legacyCursorThinkingId([["context", "1m"]]),
    ]) {
      expect(decodeLegacyCursorThinkingOptionId(invalid)).toEqual(
        invalid.startsWith("cursor.") &&
          (invalid === legacyCursorThinkingId([["fast", "true"]]) ||
            invalid === legacyCursorThinkingId([["context", "1m"]]))
          ? expect.any(Array)
          : undefined,
      );
      expect(normalizeStoredCursorThinkingOptionId(invalid, catalog, alphaRef)).toBeUndefined();
      expect(normalizeStoredCursorThinkingOptionId(invalid, catalog, betaRef)).toBeUndefined();
    }
  });

  it("recovers canonical Thinking IDs from legacy parameterized Model Refs without false partial matches", () => {
    const adapter = new CursorAdapter();
    const optimizeFor: SessionConfigOption & { type: "select" } = {
      id: "optimize_for",
      name: "Optimize For",
      category: "model_config",
      type: "select",
      currentValue: "balanced",
      options: [
        { value: "intelligence", name: "Intelligence" },
        { value: "balanced", name: "Balance" },
        { value: "cost", name: "Cost" },
      ],
    };
    const multiInfo: CursorSessionInfo = {
      sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      configOptions: [
        select("model", "alpha", ["alpha", "auto-smart", "model[effort=high]"], "model"),
        thinking,
        effort,
        context,
      ],
      nativeModels: [
        { value: "alpha", name: "Alpha", configOptions: [thinking, effort, context] },
        { value: "auto-smart", name: "Auto", configOptions: [optimizeFor] },
        { value: "model[effort=high]", name: "Literal", configOptions: [effort] },
      ],
    };
    const catalog = cursorCatalog(multiInfo);
    const alphaEntry = required(catalog.models.find(({ ref }) => ref.id === "alpha"));
    const autoEntry = required(catalog.models.find(({ ref }) => ref.id === "auto-smart"));
    const literalEntry = required(
      catalog.models.find(({ ref }) => ref.id === "model[effort=high]"),
    );

    expect(
      adapter.recoverStoredThinkingOption(
        legacyCursorModelRef("alpha[thinking=true,context=1m,effort=low]"),
        alphaEntry,
      ),
    ).toBe("effort=low,thinking=true");
    expect(
      adapter.recoverStoredThinkingOption(
        legacyCursorModelRef("auto-smart[optimize_for=cost]"),
        autoEntry,
      ),
    ).toBe("optimize_for=cost");
    // Partial combination or non-thinking-only params return undefined.
    expect(
      recoverStoredCursorThinkingOption(legacyCursorModelRef("alpha[effort=low]"), alphaEntry),
    ).toBeUndefined();
    expect(
      recoverStoredCursorThinkingOption(
        legacyCursorModelRef("alpha[context=1m,fast=true]"),
        alphaEntry,
      ),
    ).toBeUndefined();
    // Exact literal native model name is never misinterpreted as bracketed Thinking params.
    expect(
      recoverStoredCursorThinkingOption(legacyCursorModelRef("model[effort=high]"), literalEntry),
    ).toBeUndefined();

    // Unvalidated embedded Thinking params keep the legacy Model Ref instead of dropping Thinking.
    expect(
      adapter.normalizeStoredModelRef(
        legacyCursorModelRef("alpha[thinking=true,context=1m,effort=low]"),
        catalog,
      ),
    ).toEqual({ id: "alpha" });
    expect(
      adapter.normalizeStoredModelRef(legacyCursorModelRef("alpha[effort=low]"), catalog),
    ).toBeUndefined();
    const noThinkingMetadataCatalog = cursorCatalog({
      sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      configOptions: [select("model", "auto-smart", ["auto-smart", "alpha"], "model")],
    });
    expect(
      adapter.normalizeStoredModelRef(
        legacyCursorModelRef("alpha[thinking=true,context=1m,effort=low]"),
        noThinkingMetadataCatalog,
      ),
    ).toBeUndefined();
    expect(
      adapter.normalizeStoredModelRef(
        legacyCursorModelRef("alpha[context=1m,fast=true]"),
        noThinkingMetadataCatalog,
      ),
    ).toBeUndefined();
    expect(
      adapter.normalizeStoredModelRef(
        legacyCursorModelRef("alpha[context=1m,fast=false]"),
        noThinkingMetadataCatalog,
      ),
    ).toEqual({ id: "alpha" });
  });

  it("enforces the 64-combination and 128-length limits without truncation or misprojecting active state", () => {
    // 64 combinations allowed, 65 skipped with explicit diagnostic.
    const eight = Array.from({ length: 8 }, (_, index) => `v${index}`);
    const nine = Array.from({ length: 9 }, (_, index) => `v${index}`);
    const exact64 = cursorThinkingCatalog([
      select("dim_a", "v0", eight),
      select("dim_b", "v0", eight),
    ]);
    expect(exact64.combinationLimitExceeded).toBe(false);
    expect(exact64.options).toHaveLength(64);

    const over64 = cursorThinkingCatalog([
      select("dim_a", "v0", eight),
      select("dim_b", "v0", nine),
    ]);
    expect(over64.combinationLimitExceeded).toBe(true);
    expect(over64.options).toEqual([]);
    expect(
      cursorThinkingState({
        configOptions: [model, select("dim_a", "v0", eight), select("dim_b", "v0", nine)],
      }),
    ).toEqual({ availableThinkingOptions: [] });

    // 128-code-unit ID kept; 129-code-unit ID skipped; active unrepresentable config is NOT projected onto another option.
    const exact128Value = "a".repeat(128 - "effort=".length);
    const over128Value = "b".repeat(129 - "effort=".length);
    const lengthOption = select("effort", over128Value, ["low", exact128Value, over128Value]);
    const lengthResult = cursorThinkingCatalog([lengthOption]);
    expect(lengthResult.combinationLimitExceeded).toBe(false);
    expect(lengthResult.unrepresentableCount).toBe(1);
    expect(lengthResult.options.map(({ id }) => id)).toEqual([
      "effort=low",
      `effort=${exact128Value}`,
    ]);
    const state = cursorThinkingState({ configOptions: [model, lengthOption] });
    expect(state.availableThinkingOptions.map(({ id }) => id)).toEqual([
      "effort=low",
      `effort=${exact128Value}`,
    ]);
    expect(state.effectiveThinkingOptionId).toBeUndefined();
  });
});
