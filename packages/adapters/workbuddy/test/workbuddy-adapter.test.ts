import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseHostUsage,
  type HarnessOutput,
  type HarnessSession,
} from "@codexhost/harness-adapter";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import {
  codeBuddyPrimaryHistoryPath,
  codeBuddyProjectSlug,
  CodeBuddyAdapter,
  CodeBuddyError,
  modelRef,
  type CodeBuddyClient,
  type CodeBuddyClientFactory,
} from "@codexhost/adapter-codebuddy";
import {
  harnessAccountSnapshotSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostTurnIdSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";
import { WorkBuddyAdapter } from "../src/workbuddy-adapter.js";
import { workBuddyRuntimeProfile, WORKBUDDY_RUNTIME_PROFILE } from "../src/common.js";

const adapters: CodeBuddyAdapter[] = [];
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close()));
});

const configOptions = [
  {
    id: "model",
    currentValue: "native/model",
    options: [{ value: "native/model", name: "Native Model" }],
  },
  {
    id: "mode",
    currentValue: "default",
    options: ["default", "plan", "fullAccess"].map((value) => ({ value, name: value })),
  },
  {
    id: "thought_level",
    currentValue: "low",
    options: ["low", "high"].map((value) => ({ value, name: value })),
  },
];

function fakeFactory(): CodeBuddyClientFactory {
  return () =>
    ({
      initialize: async () => ({ protocolVersion: 1 }),
      open: async (_cwd, sessionId) => ({
        sessionId: sessionId ?? "workbuddy-native",
        configOptions,
      }),
      configure: async (_sessionId, id, value) => ({
        configOptions: configOptions.map((option) => ({
          ...option,
          currentValue: option.id === id ? value : option.currentValue,
        })),
      }),
      prompt: async () => ({ stopReason: "end_turn" }),
      cancel: async () => {},
      answer: async () => {},
      close: async () => {},
    }) satisfies CodeBuddyClient;
}

async function contextFixture(Adapter: typeof CodeBuddyAdapter, history = "") {
  let handlers: Parameters<CodeBuddyClientFactory>[0]["handlers"] | undefined;
  const options = (model = "native/model") =>
    configOptions.map((option) => ({
      ...option,
      type: "select" as const,
      name: option.id,
      ...(option.id === "model"
        ? {
            currentValue: model,
            options: [...option.options, { value: "other", name: "Other Model" }],
          }
        : {}),
    }));
  const configure = vi.fn<CodeBuddyClient["configure"]>(async (_sessionId, id, value) => ({
    configOptions: options().map((option) => ({
      ...option,
      currentValue: option.id === id ? value : option.currentValue,
    })),
  }));
  const adapter = new Adapter({
    environment: {},
    readHistory: async () => history,
    clientFactory: (context) => {
      handlers = context.handlers;
      return {
        ...fakeFactory()(context),
        open: async () => ({ sessionId: "context-session", configOptions: options() }),
        configure,
      };
    },
  });
  adapters.push(adapter);
  const opened = await adapter.open({ kind: "create", cwd: process.cwd() });
  if (!opened.ok) throw Error(opened.error.message);
  const session = opened.value;
  const outputs: HarnessOutput[] = [];
  const collected = (async () => {
    for await (const output of session.outputs) outputs.push(output);
  })();
  return {
    session,
    outputs,
    configure,
    options,
    update(update: SessionNotification["update"]) {
      if (!handlers) throw Error("No native client");
      handlers.update({ sessionId: "context-session", update });
    },
    async usage() {
      await session.close();
      await collected;
      return outputs.flatMap((output) =>
        output.kind === "event" && output.event.type === "session.usage.changed"
          ? [output.event.usage === null ? null : parseHostUsage(output.event.usage)]
          : [],
      );
    },
  };
}

describe.each([
  { name: "CodeBuddy", Adapter: CodeBuddyAdapter },
  { name: "WorkBuddy", Adapter: WorkBuddyAdapter },
])("$name context ownership", ({ Adapter }) => {
  it("clears the previous context when a Model selection has no new usage", async () => {
    const f = await contextFixture(Adapter);
    f.update({ sessionUpdate: "usage_update", used: 30000, size: 300000 });
    expect(
      await f.session.execute({ type: "model.select", model: modelRef("other") }),
    ).toMatchObject({
      ok: true,
    });
    await f.session.refreshUsage?.();
    expect((await f.usage()).at(-1)).toBeNull();
    const cleared = f.outputs.findIndex(
      (output) =>
        output.kind === "event" &&
        output.event.type === "session.usage.changed" &&
        output.event.usage === null,
    );
    const changed = f.outputs.findIndex(
      (output) =>
        output.kind === "event" &&
        output.event.type === "session.state.changed" &&
        output.event.state.effectiveModel?.id === modelRef("other").id,
    );
    expect(cleared).toBeGreaterThanOrEqual(0);
    expect(changed).toBeGreaterThan(cleared);
  });

  it.each(["selection", "native update"])(
    "keeps cumulative usage when %s invalidates the context",
    async (trigger) => {
      const history = JSON.stringify({
        id: "assistant",
        type: "message",
        role: "assistant",
        content: "reply",
        providerData: {
          messageId: "request",
          model: "native/model",
          rawUsage: {
            prompt_tokens: 100,
            completion_tokens: 20,
            total_tokens: 120,
            credit: 2,
          },
        },
      });
      const f = await contextFixture(Adapter, history);
      await f.session.refreshUsage?.();
      f.update({ sessionUpdate: "usage_update", used: 30000, size: 300000 });
      if (trigger === "selection")
        expect(
          await f.session.execute({ type: "model.select", model: modelRef("other") }),
        ).toMatchObject({ ok: true });
      else f.update({ sessionUpdate: "config_option_update", configOptions: f.options("other") });
      await f.session.refreshUsage?.();
      const usage = (await f.usage()).at(-1);
      expect(usage).toEqual({
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        totalCredits: 2,
      });
    },
  );

  it.each(["before", "after"])(
    "handles usage arriving %s Model confirmation and before the configure response",
    async (timing) => {
      const f = await contextFixture(Adapter);
      f.update({ sessionUpdate: "usage_update", used: 30000, size: 300000 });
      f.configure.mockImplementationOnce(async () => {
        if (timing === "after")
          f.update({ sessionUpdate: "config_option_update", configOptions: f.options("other") });
        f.update({ sessionUpdate: "usage_update", used: 40000, size: 1000000 });
        return { configOptions: f.options("other") };
      });
      expect(
        await f.session.execute({ type: "model.select", model: modelRef("other") }),
      ).toMatchObject({ ok: true });
      const usage = await f.usage();
      expect(usage[0]).toMatchObject({ contextWindowTokens: 300000 });
      if (timing === "before") expect(usage.at(-1)).toBeNull();
      else {
        const firstNew = usage.findIndex((value) => value?.contextWindowTokens === 1000000);
        expect(firstNew).toBeGreaterThan(0);
        expect(usage.slice(firstNew)).toEqual(
          expect.arrayContaining([
            { contextUsedTokens: 40000, contextWindowTokens: 1000000, contextUsagePercent: 4 },
          ]),
        );
        expect(usage.slice(firstNew).every((value) => value?.contextWindowTokens === 1000000)).toBe(
          true,
        );
      }
    },
  );

  it.each([
    {
      name: "same Model",
      select: (session: HarnessSession) =>
        session.execute({ type: "model.select", model: modelRef("native/model") }),
    },
    {
      name: "Thinking",
      select: (session: HarnessSession) =>
        session.execute({
          type: "thinking.select",
          thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
        }),
    },
    {
      name: "Permission Mode",
      select: (session: HarnessSession) =>
        session.execute({
          type: "permissionMode.select",
          permissionModeId: harnessPermissionModeIdSchema.parse("plan"),
        }),
    },
  ])("keeps context across $name selection without a Model change", async ({ select }) => {
    const f = await contextFixture(Adapter);
    f.update({ sessionUpdate: "usage_update", used: 30000, size: 300000 });
    expect(await select(f.session)).toMatchObject({ ok: true });
    f.update({ sessionUpdate: "config_option_update", configOptions: f.options() });
    expect((await f.usage()).every((usage) => usage?.contextWindowTokens === 300000)).toBe(true);
  });
});

describe("WorkBuddy Adapter identity", () => {
  it.each(["notification", "explicit refresh"])(
    "publishes persisted requests before Turn completion on %s",
    async (trigger) => {
      let context: Parameters<CodeBuddyClientFactory>[0] | undefined;
      let history = "";
      const pending = Promise.withResolvers<Record<string, unknown>>();
      const adapter = new WorkBuddyAdapter({
        readHistory: async () => history,
        clientFactory: (options) => {
          context = options;
          return { ...fakeFactory()(options), prompt: () => pending.promise };
        },
      });
      adapters.push(adapter);
      const opened = await adapter.open({ kind: "create", cwd: process.cwd(), environment: {} });
      if (!opened.ok) throw Error(opened.error.message);
      const session = opened.value;
      const outputs: HarnessOutput[] = [];
      const collected = (async () => {
        for await (const output of session.outputs) outputs.push(output);
      })();
      try {
        expect(
          await session.execute({
            type: "turn.start",
            turnId: hostTurnIdSchema.parse("usage-turn"),
            input: [{ type: "text", text: "inspect" }],
          }),
        ).toMatchObject({ ok: true });
        // Two persisted requests matching the reported WorkBuddy token totals. The native
        // prompt remains pending (e.g. waiting for a tool permission), not a finished Turn.
        history =
          [
            { id: "user", type: "message", role: "user", content: "inspect" },
            ...[28905, 28931].map((input, index) => ({
              id: `assistant-${index}`,
              parentId: index ? "assistant-0" : "user",
              type: "message",
              role: "assistant",
              content: "reply",
              providerData: {
                messageId: `request-${index}`,
                model: "deepseek-v4.1-flash",
                rawUsage: {
                  prompt_tokens: input,
                  completion_tokens: index ? 204 : 9,
                  total_tokens: input + (index ? 204 : 9),
                  prompt_tokens_details: { cached_tokens: 28672 },
                  prompt_cache_write_tokens: 0,
                  completion_thinking_tokens: index ? 35 : 0,
                  credit: 0,
                },
              },
            })),
          ]
            .map((row) => JSON.stringify(row))
            .join("\n") + "\n";
        if (!context) throw Error("No native client");
        const refresh = async () => {
          if (trigger === "explicit refresh") await session.refreshUsage?.();
          else
            context?.handlers.update({
              sessionId: "workbuddy-native",
              update: {
                sessionUpdate: "usage_update",
                used: 28931,
                size: 185000,
              },
            });
        };
        await refresh();
        await vi.waitFor(() =>
          expect(outputs).toContainEqual({
            kind: "event",
            event: {
              type: "session.usage.changed",
              usage: expect.objectContaining({
                inputTokens: 57836,
                outputTokens: 213,
                cachedInputTokens: 57344,
                cacheHitRatePercent: (28672 / 28931) * 100,
                reasoningOutputTokens: 35,
              }),
            },
          }),
        );
        const requests = () =>
          outputs.filter((o) => o.kind === "event" && o.event.type === "usage.request");
        expect(requests()).toHaveLength(2);
        expect(requests()[0]).toMatchObject({
          event: {
            request: {
              model: "deepseek-v4.1-flash",
              cachedInputTokens: 28672,
            },
          },
        });
        await refresh();
        await session.refreshUsage?.();
        expect(requests()).toHaveLength(2);
        expect(outputs.some((o) => o.kind === "event" && o.event.type === "turn.completed")).toBe(
          false,
        );
      } finally {
        await session.close();
        pending.resolve({ stopReason: "cancelled" });
        await collected;
      }
    },
  );
  it("keeps refresh failures and late reads from changing Session lifecycle", async () => {
    const read = Promise.withResolvers<string>();
    const readHistory = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("Native history is mid-append"))
      .mockReturnValueOnce(read.promise);
    const adapter = new WorkBuddyAdapter({ clientFactory: fakeFactory(), readHistory });
    adapters.push(adapter);
    const opened = await adapter.open({ kind: "create", cwd: process.cwd(), environment: {} });
    if (!opened.ok) throw Error(opened.error.message);
    const session = opened.value;
    const outputs: HarnessOutput[] = [];
    const collected = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    try {
      await expect(session.refreshUsage?.()).resolves.toBeUndefined();
      const refresh = session.refreshUsage?.();
      // An overlapping notification must not start another file read.
      await session.refreshUsage?.();
      expect(readHistory).toHaveBeenCalledTimes(2);
      await session.close();
      read.resolve("");
      await refresh;
      await collected;
      expect(outputs).toEqual([
        { kind: "event", event: { type: "usage.history", complete: true } },
      ]);
    } finally {
      read.resolve("");
      await session.close();
      await collected;
    }
  });

  it("opens a WorkBuddy Session with a self-parent history row and merges credit rows", async () => {
    const history = [
      { id: "user", type: "message", role: "user", content: "hi" },
      {
        id: "loop",
        type: "message",
        role: "user",
        parentId: "loop",
        content: "summary",
        providerData: { isCompactInternal: true },
      },
      {
        id: "n1",
        type: "reasoning",
        parentId: "loop",
        providerData: {
          messageId: "m1",
          conversationRequestId: "q1",
          rawUsage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, credit: 0.2 },
        },
      },
      {
        id: "n2",
        type: "reasoning",
        parentId: "n1",
        providerData: {
          messageId: "m2",
          conversationRequestId: "q1",
          rawUsage: { prompt_tokens: 80, completion_tokens: 8, total_tokens: 88 },
        },
      },
      {
        id: "mu2",
        type: "model-usage",
        parentId: "n2",
        providerData: {
          messageId: "m2",
          conversationRequestId: "q1",
          rawUsage: { credit: 10.77 },
        },
      },
      {
        id: "cu1",
        type: "credit-usage",
        parentId: "n2",
        providerData: {
          conversationRequestId: "q1",
          messageId: "team-msg",
          stageId: "stage-a",
          credit: 0.2,
        },
      },
      {
        id: "cu2",
        type: "credit-usage",
        parentId: "n2",
        providerData: {
          conversationRequestId: "q1",
          messageId: "team-msg",
          stageId: "stage-b",
          credit: 0.15,
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n");
    const adapter = new WorkBuddyAdapter({
      environment: {},
      readHistory: async () => history,
      clientFactory: fakeFactory(),
    });
    adapters.push(adapter);
    const opened = await adapter.open({
      kind: "resume",
      cwd: process.cwd(),
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: "workbuddy",
        nativeSessionId: "workbuddy-native",
        formatVersion: 1,
      }),
      environment: {},
    });
    if (!opened.ok) throw Error(opened.error.message);
    const session = opened.value;
    try {
      expect(session.initialUsage).toMatchObject({
        inputTokens: 180,
        totalCredits: 11.32,
      });
      expect((await session.readSnapshot()).ok).toBe(true);
    } finally {
      await session.close();
    }
  });

  it("refreshes totalCredits on size-zero credit usage_update frames without clobbering context", async () => {
    let context: Parameters<CodeBuddyClientFactory>[0] | undefined;
    const nativeRow = {
      id: "row-user",
      type: "message",
      role: "user",
      content: "hi",
      providerData: {
        messageId: "msg-1",
        conversationRequestId: "conv-1",
        rawUsage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, credit: 0.5 },
      },
    };
    let history = JSON.stringify(nativeRow) + "\n";
    const readHistory = vi.fn(async () => history);
    const adapter = new WorkBuddyAdapter({
      environment: {},
      readHistory,
      clientFactory: (options) => {
        context = options;
        return fakeFactory()(options);
      },
    });
    adapters.push(adapter);
    const opened = await adapter.open({ kind: "create", cwd: process.cwd(), environment: {} });
    if (!opened.ok) throw Error(opened.error.message);
    const session = opened.value;
    const usages: Array<Record<string, unknown> | null> = [];
    const collected = (async () => {
      for await (const output of session.outputs) {
        if (output.kind === "event" && output.event.type === "session.usage.changed")
          usages.push(output.event.usage as Record<string, unknown> | null);
      }
    })();
    const send = (update: Record<string, unknown>) => {
      if (!context) throw Error("No native client");
      context.handlers.update({
        sessionId: "workbuddy-native",
        update: update as Parameters<typeof context.handlers.update>[0]["update"],
      });
    };
    try {
      await session.refreshUsage?.();
      await vi.waitFor(() =>
        expect(usages.at(-1)).toMatchObject({ totalCredits: 0.5, inputTokens: 100 }),
      );
      send({ sessionUpdate: "usage_update", used: 1000, size: 200000 });
      await vi.waitFor(() =>
        expect(usages.at(-1)).toMatchObject({
          totalCredits: 0.5,
          contextUsedTokens: 1000,
          contextWindowTokens: 200000,
        }),
      );
      // Let the context frame's background refresh settle before counting reads.
      await vi.waitFor(() => expect(readHistory.mock.calls.length).toBeGreaterThanOrEqual(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      const settledReads = readHistory.mock.calls.length;

      send({ sessionUpdate: "usage_update", used: 0, size: 0 });
      send({
        sessionUpdate: "usage_update",
        used: 0,
        size: 0,
        cost: { amount: 2, currency: "USD" },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(readHistory).toHaveBeenCalledTimes(settledReads);

      // Native team-member and generation-tool frames carry used:0, size:0 with credit metadata.
      history +=
        JSON.stringify({
          id: "cu-1",
          type: "credit-usage",
          parentId: "row-user",
          providerData: {
            conversationRequestId: "conv-1",
            stageId: "stage-1",
            messageId: "team-msg",
            credit: 0.75,
          },
        }) + "\n";
      send({
        sessionUpdate: "usage_update",
        used: 0,
        size: 0,
        cost: { amount: 0.75, currency: "" },
        _meta: {
          "codebuddy.ai/requestId": "conv-1",
          "codebuddy.ai/requestCredits": { "conv-1": 0.75 },
        },
      });
      await vi.waitFor(() =>
        expect(usages.at(-1)).toMatchObject({
          totalCredits: 1.25,
          contextUsedTokens: 1000,
          contextWindowTokens: 200000,
        }),
      );
    } finally {
      await session.close();
      await collected;
    }
  });

  it("opens WorkBuddy Sessions with WorkBuddy native identity and honest history capabilities", async () => {
    const adapter = new WorkBuddyAdapter({ clientFactory: fakeFactory() });
    adapters.push(adapter);
    const opened = await adapter.open({ kind: "create", cwd: process.cwd(), environment: {} });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    expect(adapter.harnessId).toBe("workbuddy");
    expect(opened.value).toMatchObject({
      harnessId: "workbuddy",
      initialState: {
        nativeRef: {
          harnessId: "workbuddy",
          nativeSessionId: "workbuddy-native",
          formatVersion: 1,
        },
      },
      capabilities: {
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: true },
        subagents: { observe: true, readTranscript: true },
        autonomousTurns: { observe: true },
      },
    });
  });

  it.each(["darwin", "linux", "win32"] as const)(
    "supplements the four global tiers on %s and requires a known ID and native confirmation",
    async (platform) => {
      const tiers = ["fast-model", "balanced-model", "primary-model", "deep-model"] as const;
      const options = (currentValue: string) => [
        {
          id: "model",
          currentValue,
          options: [...tiers, "custom-local:extra", "custom-local:team/local"].map((value) => ({
            value,
            name: value,
          })),
        },
        ...configOptions.slice(1),
      ];
      let current = "team/local";
      const adapter = new WorkBuddyAdapter({
        platform,
        environment: {},
        readHistory: async () => "",
        productModels: async () => [
          { id: "extra", name: "Extra", bundledCandidate: true },
          { id: "refused", name: "Refused", bundledCandidate: true },
        ],
        clientFactory: (context) => ({
          ...fakeFactory()(context),
          open: async () => ({ sessionId: "tiers", configOptions: options(current) }),
          configure: async (_session, id, value) => {
            if (id === "model")
              current = value === "refused" ? tiers[0] : value.replace(/^custom-local:/u, "");
            return { configOptions: options(current) };
          },
        }),
      });
      adapters.push(adapter);
      const inspection = await adapter.inspect({ cwd: process.cwd() });
      if (inspection.status !== "ready") throw Error("inspection failed");
      expect(inspection.catalog.defaultModel?.id).toBe("custom-local:team/local");
      expect(inspection.catalog.models.map((m) => m.ref.id)).toEqual([
        ...tiers,
        "custom-local:extra",
        "custom-local:team/local",
        "extra",
        "refused",
      ]);
      expect(inspection.catalog.models.at(-1)?.label).toBe("Refused · Bundled");
      const opened = await adapter.open({
        kind: "create",
        cwd: process.cwd(),
        model: modelRef("extra"),
      });
      if (!opened.ok) throw Error(opened.error.message);
      expect(opened.value.initialState.effectiveModel?.id).toBe("extra");
      const refreshed = await adapter.inspect({ cwd: process.cwd(), refresh: true });
      if (refreshed.status !== "ready") throw Error("refresh failed");
      expect(refreshed.catalog.models.map((m) => m.ref.id)).toEqual(
        inspection.catalog.models.map((m) => m.ref.id),
      );
      expect(refreshed.catalog.defaultModel?.id).toBe("extra");
      expect(refreshed.catalog.models.at(-2)?.label).toBe("Extra · Bundled");
      const select = (id: string) =>
        opened.value.execute({ type: "model.select", model: modelRef(id) });
      expect(await select("unknown")).toMatchObject({
        ok: false,
        error: { code: "invalidRequest" },
      });
      expect(await select("refused")).toMatchObject({
        ok: false,
        error: { code: "protocolError" },
      });
      expect(await select("custom-local:extra")).toMatchObject({ ok: true });
      expect(
        await opened.value.execute({
          type: "thinking.select",
          thinkingOptionId: harnessThinkingOptionIdSchema.parse("low"),
        }),
      ).toMatchObject({ ok: true });
      expect(await opened.value.readSnapshot()).toMatchObject({
        value: { state: { effectiveModel: modelRef("custom-local:extra") } },
      });
      expect(await select("extra")).toMatchObject({ ok: true });
      expect(await opened.value.readSnapshot()).toMatchObject({
        value: { state: { effectiveModel: modelRef("extra") } },
      });
    },
  );

  it("checks the exact Model echo when ACP replaces the tier list during a switch back", async () => {
    const tiers = ["fast-model", "balanced-model", "primary-model", "deep-model"];
    const options = (currentValue: string, ids: string[]) => [
      { id: "model", currentValue, options: ids.map((value) => ({ value, name: value })) },
      ...configOptions.slice(1),
    ];
    const configure = vi
      .fn<CodeBuddyClient["configure"]>()
      .mockResolvedValueOnce({ configOptions: options("extra", tiers) })
      .mockResolvedValueOnce({ configOptions: options("extra", tiers) })
      .mockResolvedValueOnce({ configOptions: options("fast-model", ["extra", "native"]) });
    const adapter = new WorkBuddyAdapter({
      platform: "darwin",
      environment: {},
      productModels: async () => [{ id: "extra", name: "Extra", bundledCandidate: true }],
      clientFactory: (context) => ({
        ...fakeFactory()(context),
        open: async () => ({ sessionId: "tiers", configOptions: options("fast-model", tiers) }),
        configure,
      }),
    });
    adapters.push(adapter);
    const opened = await adapter.open({
      kind: "create",
      cwd: process.cwd(),
      model: modelRef("extra"),
    });
    if (!opened.ok) throw Error(opened.error.message);
    const select = (id: string) =>
      opened.value.execute({ type: "model.select", model: modelRef(id) });
    expect(await select("fast-model")).toMatchObject({ error: { code: "protocolError" } });
    expect(await select("fast-model")).toMatchObject({ ok: true });
    expect(await select("deep-model")).toMatchObject({ error: { code: "invalidRequest" } });
    expect(configure).toHaveBeenCalledTimes(3);
  });

  it("adds deduplicated WorkBuddy product-file Models to the selectable catalog", async () => {
    const adapter = new WorkBuddyAdapter({
      platform: "win32",
      clientFactory: fakeFactory(),
      productModels: async () => [
        { id: "native/model", name: "Native Model" },
        { id: "glm-5.2", name: "GLM-5.2", credits: "x0.79 credits" },
        { id: "glm-5.2-alias", name: "glm-5.2", credits: "x0.79 credits" },
      ],
    });
    adapters.push(adapter);

    expect(await adapter.inspect({ cwd: process.cwd() })).toMatchObject({
      status: "ready",
      catalog: {
        models: [
          { label: "Native Model" },
          { ref: { id: "glm-5.2" }, label: "GLM-5.2 · 0.79x" },
          { ref: { id: "glm-5.2-alias" }, label: "glm-5.2 · 0.79x" },
        ],
      },
    });
  });

  it("selects a product-file Model even when ACP omits it from the option rows", async () => {
    const adapter = new WorkBuddyAdapter({
      platform: "win32",
      clientFactory: fakeFactory(),
      productModels: async () => [{ id: "glm-5.2", name: "GLM-5.2" }],
    });
    adapters.push(adapter);

    const opened = await adapter.open({
      kind: "create",
      cwd: process.cwd(),
      environment: {},
      model: modelRef("glm-5.2"),
    });

    expect(opened).toMatchObject({
      ok: true,
      value: {
        initialState: {
          effectiveModel: modelRef("glm-5.2"),
          resolvedModelLabel: "glm-5.2",
        },
      },
    });
  });

  it("keeps unlisted Windows product-file Model selection distinct from a custom-local option", async () => {
    const optionsWithCustomLocal = configOptions.map((option) =>
      option.id === "model"
        ? {
            ...option,
            options: [
              ...option.options,
              { value: "custom-local:glm-5.2", name: "Custom Local GLM-5.2" },
            ],
          }
        : option,
    );
    const adapter = new WorkBuddyAdapter({
      platform: "win32",
      clientFactory: () => ({
        initialize: async () => ({ protocolVersion: 1 }),
        open: async (_cwd, sessionId) => ({
          sessionId: sessionId ?? "workbuddy-native",
          configOptions: optionsWithCustomLocal,
        }),
        configure: async (_sessionId, id, value) => ({
          configOptions: optionsWithCustomLocal.map((option) => ({
            ...option,
            currentValue: option.id === id ? value : option.currentValue,
          })),
        }),
        prompt: async () => ({ stopReason: "end_turn" }),
        cancel: async () => {},
        answer: async () => {},
        close: async () => {},
      }),
      productModels: async () => [{ id: "glm-5.2", name: "GLM-5.2" }],
    });
    adapters.push(adapter);

    const opened = await adapter.open({
      kind: "create",
      cwd: process.cwd(),
      environment: {},
      model: modelRef("glm-5.2"),
    });

    expect(opened).toMatchObject({
      ok: true,
      value: {
        initialState: {
          effectiveModel: modelRef("glm-5.2"),
          resolvedModelLabel: "glm-5.2",
        },
      },
    });
  });

  it("keeps macOS on the ACP catalog and rejects Models omitted by ACP", async () => {
    const adapter = new WorkBuddyAdapter({
      platform: "darwin",
      clientFactory: fakeFactory(),
      productModels: async () => [{ id: "glm-5.2", name: "GLM-5.2" }],
    });
    adapters.push(adapter);

    expect(await adapter.inspect({ cwd: process.cwd() })).toMatchObject({
      status: "ready",
      catalog: { models: [{ label: "Native Model" }] },
    });
    expect(
      await adapter.open({
        kind: "create",
        cwd: process.cwd(),
        environment: {},
        model: modelRef("glm-5.2"),
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "invalidRequest" },
    });
  });

  it.each([
    ["global", "workbuddy", "WORKBUDDY_CONFIG_DIR"],
    ["cn", "workbuddy-cn", "WORKBUDDYCN_CONFIG_DIR"],
  ] as const)(
    "reads cold %s WorkBuddy history from disk without spawning a client",
    async (distribution, harnessId, configEnvKey) => {
      const root = await mkdtemp(path.join(tmpdir(), "wb-cold-read-"));
      try {
        const environment = { [configEnvKey]: root };
        const profile = workBuddyRuntimeProfile(distribution);
        const nativeRef = nativeSessionRefSchema.parse({
          harnessId,
          nativeSessionId: "wb-cold-side-chat-1",
          formatVersion: 1,
        });
        const file = codeBuddyPrimaryHistoryPath(root, nativeRef, environment, profile);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(
          file,
          [
            {
              type: "message",
              role: "user",
              id: "wb-user-1",
              content: [
                { type: "input_text", text: "<side_chat_context>ctx</side_chat_context>\n\nhello" },
              ],
            },
            {
              type: "message",
              role: "assistant",
              id: "wb-assistant-1",
              parentId: "wb-user-1",
              status: "completed",
              content: [{ type: "output_text", text: "reply" }],
            },
          ]
            .map((row) => JSON.stringify(row))
            .join("\n"),
          "utf8",
        );
        const adapter = new WorkBuddyAdapter({
          distribution,
          environment,
          clientFactory: () => {
            throw new Error("readSnapshot must not create an ACP client");
          },
        });
        adapters.push(adapter);

        const result = await adapter.readSnapshot({ nativeRef, cwd: root });
        if (!result.ok) throw new Error(result.error.message);
        expect(result.value.turns).toHaveLength(1);
        expect(result.value.turns[0]).toMatchObject({
          nativeTurnRef: { harnessId, nativeTurnKey: "wb-user-1" },
          checkpoint: { harnessId, checkpointId: "wb-user-1" },
          input: [{ type: "text", text: "<side_chat_context>ctx</side_chat_context>\n\nhello" }],
        });

        const otherHarnessId = distribution === "global" ? "workbuddy-cn" : "workbuddy";
        expect(
          await adapter.readSnapshot({
            cwd: root,
            nativeRef: { ...nativeRef, harnessId: otherHarnessId },
          }),
        ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("rejects CodeBuddy refs instead of crossing Harness history", async () => {
    const adapter = new WorkBuddyAdapter({ clientFactory: fakeFactory() });
    adapters.push(adapter);
    expect(
      await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "codebuddy",
          nativeSessionId: "native",
          formatVersion: 1,
        }),
      }),
    ).toMatchObject({
      error: { code: "invalidRequest", message: expect.stringContaining("WorkBuddy") },
    });
  });

  it.each([
    ["darwin", ".workbuddy-ai", "from WorkBuddy macOS/Windows"],
    ["win32", ".workbuddy-ai", "from WorkBuddy macOS/Windows"],
    ["linux", ".workbuddy-ai", "from WorkBuddy macOS/Windows"],
  ] as const)(
    "reads %s default history only from %s",
    async (platform, _expectedDirectory, expectedInput) => {
      const home = await mkdtemp(path.join(tmpdir(), "codexhost-workbuddy-"));
      const cwd = await mkdtemp(path.join(tmpdir(), "codexhost-workbuddy-cwd-"));
      const sessionId = "workbuddy-history";
      const slug = codeBuddyProjectSlug(cwd, WORKBUDDY_RUNTIME_PROFILE);
      const desktopWorkBuddyProject = path.join(home, ".workbuddy-ai", "projects", slug);
      const linuxWorkBuddyProject = path.join(home, ".workbuddy", "projects", slug);
      const codeBuddyProject = path.join(home, ".codebuddy", "projects", slug);
      await Promise.all([
        mkdir(desktopWorkBuddyProject, { recursive: true }),
        mkdir(linuxWorkBuddyProject, { recursive: true }),
        mkdir(codeBuddyProject, { recursive: true }),
      ]);
      const rows = (input: string) =>
        [
          { type: "message", role: "user", id: "user", sessionId, cwd, content: input },
          {
            type: "message",
            role: "assistant",
            id: "assistant",
            parentId: "user",
            sessionId,
            cwd,
            status: "completed",
            content: "done",
          },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n");
      await Promise.all([
        writeFile(
          path.join(desktopWorkBuddyProject, `${sessionId}.jsonl`),
          rows("from WorkBuddy macOS/Windows"),
        ),
        writeFile(
          path.join(linuxWorkBuddyProject, `${sessionId}.jsonl`),
          rows("from WorkBuddy Linux"),
        ),
        writeFile(path.join(codeBuddyProject, `${sessionId}.jsonl`), rows("from CodeBuddy")),
      ]);

      const adapter = new WorkBuddyAdapter({
        platform,
        environment: { HOME: home, CODEBUDDY_CONFIG_DIR: path.join(home, ".codebuddy") },
        clientFactory: fakeFactory(),
      });
      adapters.push(adapter);
      const opened = await adapter.open({
        kind: "resume",
        cwd,
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "workbuddy",
          nativeSessionId: sessionId,
          formatVersion: 1,
        }),
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      expect(await opened.value.readSnapshot()).toMatchObject({
        value: { turns: [{ input: [{ text: expectedInput }] }] },
      });
    },
  );

  it.each([
    ["global", "workbuddy", "WorkBuddy"],
    ["cn", "workbuddy-cn", "WorkBuddy CN"],
  ] as const)(
    "verifies %s authentication during availability probes and refreshes after sign-in",
    async (distribution, harnessId, brand) => {
      let signedIn = false;
      const clients: Array<{ ephemeral: boolean; closed: boolean }> = [];
      const initialize = vi
        .fn<CodeBuddyClient["initialize"]>()
        .mockResolvedValue({ protocolVersion: 1 });
      const open = vi.fn<CodeBuddyClient["open"]>(async (_cwd, sessionId) => {
        if (!signedIn) {
          throw Object.assign(new Error("Authentication required"), { code: -32000 });
        }
        return { sessionId: sessionId ?? "workbuddy-native", configOptions };
      });
      const adapter = new WorkBuddyAdapter({
        distribution,
        platform: "win32",
        clientFactory: (context) => {
          const tracker = { ephemeral: context.ephemeral, closed: false };
          clients.push(tracker);
          return {
            ...fakeFactory()(context),
            initialize,
            open,
            close: async () => {
              tracker.closed = true;
            },
          };
        },
        productModels: async () => [{ id: "static-model", name: "Static Model" }],
      });
      adapters.push(adapter);

      expect(adapter.harnessId).toBe(harnessId);
      await expect(adapter.inspect({ purpose: "availability" })).resolves.toMatchObject({
        status: "unavailable",
        error: { code: "authenticationRequired", message: `${brand}: Authentication required` },
      });
      expect(open).toHaveBeenCalledTimes(1);
      expect(clients).toEqual([{ ephemeral: true, closed: true }]);

      // After sign-in, refresh clears the unauthenticated cache and shares the full inspection.
      signedIn = true;
      await expect(
        adapter.inspect({ purpose: "availability", refresh: true }),
      ).resolves.toMatchObject({
        status: "ready",
        catalog: {
          models: expect.arrayContaining([{ ref: { id: "static-model" }, label: "Static Model" }]),
        },
      });
      await expect(adapter.inspect()).resolves.toMatchObject({ status: "ready" });
      expect(open).toHaveBeenCalledTimes(2);
      expect(clients).toHaveLength(2);
      expect(clients.every((client) => client.ephemeral && client.closed)).toBe(true);

      // An initialize-stage auth failure still fails without calling open.
      initialize.mockRejectedValueOnce(
        new CodeBuddyError("authenticationRequired", "Sign in again"),
      );
      await expect(
        adapter.inspect({ purpose: "availability", refresh: true }),
      ).resolves.toMatchObject({
        status: "unavailable",
        error: { code: "authenticationRequired", message: `${brand}: Sign in again` },
      });
      expect(open).toHaveBeenCalledTimes(2);
    },
  );

  it("brands authentication failures as WorkBuddy", async () => {
    const adapter = new WorkBuddyAdapter({
      clientFactory: () => {
        throw new CodeBuddyError("authenticationRequired", "Authentication required");
      },
    });
    adapters.push(adapter);
    expect(await adapter.inspect()).toMatchObject({
      status: "unavailable",
      error: { code: "authenticationRequired", message: "WorkBuddy: Authentication required" },
    });
  });
});

describe("WorkBuddyAdapter account balance", () => {
  it.each([
    [
      "global",
      "WORKBUDDY_CONFIG_DIR",
      "workbuddy-desktop-ai.info",
      "WorkBuddy",
      "https://www.workbuddy.ai",
    ],
    [
      "cn",
      "WORKBUDDYCN_CONFIG_DIR",
      "workbuddy-desktop.info",
      "WorkBuddy CN",
      "https://www.workbuddy.cn",
    ],
  ] as const)(
    "exposes DeepSeek-style credits balance and unlimited support for %s without opening model sessions",
    async (distribution, configEnvVar, infoFileName, label, expectedOrigin) => {
      const root = await mkdtemp(path.join(tmpdir(), "wb-adapter-balance-"));
      try {
        const authDir = path.join(root, "auth");
        await mkdir(authDir, { recursive: true, mode: 0o700 });
        await writeFile(
          path.join(authDir, infoFileName),
          JSON.stringify({
            account: { uid: "adapter-test-uid" },
            auth: { accessToken: "adapter-test-token-123456" },
          }),
          { mode: 0o600 },
        );
        const origins: string[] = [];
        const fetchMock = vi.fn(async (input: unknown) => {
          const url = String(input);
          origins.push(url);
          if (url.endsWith("/v2/billing/meter/get-enterprise-user-usage")) {
            return new Response(JSON.stringify({ code: 0, data: { limitNum: -1 } }), {
              status: 200,
            });
          }
          if (url.endsWith("/billing/meter/get-user-resource-summary")) {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  Packages: [
                    { PackageCode: "TCACA_code_001_PqouKr6QWV", CycleRemainCapacity: 42.25 },
                  ],
                  SubscriptionPackageCode: "",
                  IsPaidUser: false,
                },
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ code: 0, data: { Accounts: [], TotalCount: 0 } }), {
            status: 200,
          });
        });

        const adapter = new WorkBuddyAdapter({
          distribution,
          platform: process.platform,
          environment: { HOME: root, [configEnvVar]: root },
          clientFactory: fakeFactory(),
          balanceDependencies: {
            fetch: fetchMock as unknown as typeof fetch,
            resolveElectronExecutable: () => process.execPath,
          },
        });
        adapters.push(adapter);

        // No eager I/O or fabricated values before first refresh.
        expect(adapter.balance?.()).toBeNull();
        expect(adapter.credits?.()).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();

        const balance = await adapter.refreshBalance?.();
        expect(balance).toEqual({
          amount: 42.25,
          currency: "credits",
          label,
        });
        expect(adapter.balance?.()).toEqual(balance);
        expect(adapter.credits?.()).toBeNull();

        const rows = await adapter.inspectAccounts?.();
        expect(rows).toHaveLength(1);
        expect(harnessAccountSnapshotSchema.safeParse(rows?.[0]).success).toBe(true);
        expect(rows?.[0]).toEqual({ label, balance });
        expect(await adapter.inspectAccount?.()).toEqual(rows?.[0]);
        expect(origins.every((url) => url.startsWith(`${expectedOrigin}/`))).toBe(true);

        const version = adapter.accountCacheVersion?.();
        expect(version).toBeTruthy();
        expect(version).not.toContain("adapter-test-token");
        expect(version).not.toContain("adapter-test-uid");

        // Enterprise unlimited path via inspectAccounts({ refresh: true }).
        await writeFile(
          path.join(authDir, infoFileName),
          JSON.stringify({
            account: { uid: "adapter-test-uid", enterpriseId: "adapter-test-ent" },
            auth: { accessToken: "adapter-test-token-123456" },
          }),
          { mode: 0o600 },
        );
        const unlimitedRows = await adapter.inspectAccounts?.({ refresh: true });
        expect(unlimitedRows).toEqual([
          { label, credits: { periodType: "unknown", creditBalance: { unlimited: true } } },
        ]);
        expect(adapter.credits?.()).toEqual({
          periodType: "unknown",
          creditBalance: { unlimited: true },
        });
        expect(adapter.balance?.()).toBeNull();
        expect(await adapter.refreshCredits?.()).toEqual(adapter.credits?.());

        // close() disposes the balance service without touching model sessions.
        await adapter.close();
        const callsAtClose = fetchMock.mock.calls.length;
        expect(await adapter.refreshBalance?.()).toBeNull();
        expect(await adapter.inspectAccounts?.()).toEqual([]);
        expect(fetchMock.mock.calls.length).toBe(callsAtClose);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
