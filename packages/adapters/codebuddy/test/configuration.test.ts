import { expect, it, vi } from "vitest";
import {
  harnessIdSchema,
  hostTurnIdSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";
import { CODEBUDDY_RUNTIME_PROFILE } from "../src/common.js";
import {
  capabilitiesForProfile,
  configuration,
  modelRef,
  restoreConfiguration,
} from "../src/configuration.js";
import { CodeBuddySession } from "../src/session.js";
import { CodeBuddyAdapter } from "../src/codebuddy-adapter.js";
import { configOptions, fixture } from "./fixtures.js";

const profile = {
  ...CODEBUDDY_RUNTIME_PROFILE,
  harnessId: harnessIdSchema.parse("workbuddy"),
  contextWindowSelection: true,
  modelRates: true,
  defaultThinkingOptionId: "enabled",
};
const window = (currentValue: unknown, options: unknown) => ({
  id: "context_window",
  type: "select",
  currentValue,
  options,
});
const available = [{ value: "300000", name: "300K" }];

it.each([true, false])(
  "keeps context usage with its native Model during a joint selection (accepted=%s)",
  async (accepted) => {
    const native = fixture();
    let model = "native/model";
    let context = "300000";
    const options = () => [
      ...configOptions(model),
      window(context, [...available, { value: "600000", name: "600K" }]),
    ];
    const session = new CodeBuddySession(
      { kind: "create", cwd: process.cwd() },
      {},
      (input) => {
        const client = native.clientFactory(input);
        client.open = async () => ({ sessionId: "native-session", configOptions: options() });
        client.configure = async (_sessionId, id, value) => {
          if (id === "model") {
            model = value;
            context = "300000";
          }
          if (id === "context_window") {
            client.update({ sessionUpdate: "usage_update", used: 222, size: 600000 });
            if (!accepted) {
              throw new Error("Window rejected");
            }
            context = value;
          }
          return { configOptions: options() };
        };
        return client;
      },
      async () => "",
      () => {},
      profile,
    );
    const usages: unknown[] = [];
    const outputs = (async () => {
      for await (const output of session.outputs) {
        if (output.kind === "event" && output.event.type === "session.usage.changed") {
          usages.push(output.event.usage);
        }
      }
    })();
    try {
      await session.initialize();
      expect(
        await session.execute({
          type: "model.select",
          model: modelRef("other"),
          contextWindowTokens: 600000,
        }),
      ).toHaveProperty("ok", accepted);
    } finally {
      await session.close();
      await outputs;
    }
    if (accepted) {
      expect(usages.at(-1)).toMatchObject({ contextUsedTokens: 222, contextWindowTokens: 600000 });
    } else {
      expect(usages.at(-1) ?? {}).not.toHaveProperty("contextUsedTokens");
    }
  },
);

it.each(["accepted", "removed-window", "removed-option", "unconfirmed", "cleanup-failed"])(
  "confirms an explicit creation budget before returning a Session (%s)",
  async (scenario) => {
    const native = fixture();
    const adapter = new CodeBuddyAdapter({
      ...native,
      profile,
      clientFactory: (input) => {
        const client = native.clientFactory(input);
        const options = (value: string) => [
          ...configOptions(),
          ...(scenario === "removed-window" || scenario === "cleanup-failed"
            ? []
            : [
                window(
                  value,
                  scenario === "removed-option"
                    ? available
                    : [...available, { value: "600000", name: "600K" }],
                ),
              ]),
        ];
        client.open = async () => ({ sessionId: "created", configOptions: options("300000") });
        client.configure = async (_sessionId, id, value) => ({
          configOptions: options(
            id === "context_window" && scenario !== "unconfirmed" ? value : "300000",
          ),
        });
        if (scenario === "cleanup-failed") {
          client.close = async () => {
            throw new Error("Native cleanup could not be confirmed");
          };
        }
        return client;
      },
    });
    try {
      const opened = await adapter.open({
        kind: "create",
        cwd: process.cwd(),
        contextWindowTokens: 600000,
      });
      if (scenario === "accepted") {
        expect(opened).toMatchObject({
          ok: true,
          value: { initialState: { contextWindow: { currentValue: 600000 } } },
        });
      } else {
        expect(opened.ok).toBe(false);
        if (scenario === "cleanup-failed") {
          expect(opened).toMatchObject({ ok: false, error: { code: "nativeFailure" } });
        } else {
          expect(native.clients[0]?.closed).toBe(true);
        }
      }
    } finally {
      await adapter.close();
    }
  },
);

it.each(["selection", "restoration", "combined-selection", "resume-removed-thinking"])(
  "resumes after cancellation retires a client during context %s",
  async (stage) => {
    const native = fixture();
    const entered = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Record<string, unknown>>();
    const session = new CodeBuddySession(
      { kind: "create", cwd: process.cwd() },
      {},
      (input) => {
        const client = native.clientFactory(input);
        const resumedWithoutLow = stage === "resume-removed-thinking" && native.clients.length > 1;
        const thinking = resumedWithoutLow ? "high" : "low";
        const modelOptions = (model = "native/model") =>
          configOptions(model, "default", thinking).map((option) =>
            resumedWithoutLow && option.id === "thought_level"
              ? { ...option, options: [{ value: "high", name: "High" }] }
              : option,
          );
        client.open = async () => ({
          sessionId: "native-session",
          configOptions: [
            ...modelOptions(),
            window("300000", [...available, { value: "600000", name: "600K" }]),
          ],
        });
        let model = "native/model";
        client.configure = async (_sessionId, id, value) => {
          if (id === "model") {
            model = value;
          }
          return { configOptions: [...modelOptions(model), window("300000", available)] };
        };
        if (native.clients.length === 1) {
          client.configure = async (_sessionId, id) => {
            if (stage === "combined-selection" && id === "model") {
              return {
                configOptions: [
                  ...configOptions("other"),
                  window("300000", [...available, { value: "600000", name: "600K" }]),
                ],
              };
            }
            if (stage === "restoration" && id === "context_window") {
              throw new Error("Native response lost");
            }
            entered.resolve();
            return pending.promise;
          };
          const close = client.close.bind(client);
          client.close = async () => {
            pending.reject(new Error("Native client retired"));
            await close();
          };
        }
        return client;
      },
      native.readHistory,
      () => {},
      profile,
    );
    const turnId = hostTurnIdSchema.parse("cancel-context");
    const observedModels: string[] = [];
    const outputs = (async () => {
      for await (const output of session.outputs) {
        if (output.kind === "event" && output.event.type === "session.state.changed") {
          observedModels.push(output.event.state.effectiveModel?.id ?? "");
        }
      }
    })();
    try {
      await session.initialize();
      expect(
        await session.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "hold" }],
        }),
      ).toMatchObject({ ok: true });
      const selection = session.execute({
        type: "model.select",
        model: modelRef(stage === "combined-selection" ? "other" : "native/model"),
        contextWindowTokens: 600000,
      });
      await entered.promise;
      expect(observedModels).not.toContain("other");
      expect(await session.execute({ type: "turn.cancel", turnId })).toMatchObject({ ok: true });
      expect(await selection).toMatchObject({ ok: false });
      await vi.waitFor(async () =>
        expect(await session.readSnapshot()).toMatchObject({ ok: true }),
      );
      expect(
        await session.execute({
          type: "thinking.select",
          thinkingOptionId: stage === "resume-removed-thinking" ? "high" : "low",
        }),
      ).toMatchObject({ ok: true });
      expect(await session.readSnapshot()).toMatchObject({
        ok: true,
        value: {
          state: {
            effectiveModel: modelRef("native/model"),
            effectiveThinkingOptionId: stage === "resume-removed-thinking" ? "high" : "low",
            contextWindow: { currentValue: 300000 },
          },
        },
      });
    } finally {
      await session.close();
      await outputs;
    }
  },
);

it.each([
  "accepted",
  "unavailable",
  "rejected",
  "rollback-failed",
  "model-threw",
  "model-unconfirmed",
  "model-rollback-failed",
  "same-model-threw",
  "same-model-unconfirmed",
  "same-model-rollback-failed",
  "same-model-unavailable",
  "invalid-model",
])(
  "selects a Model and context together and restores a rejected selection (%s)",
  async (scenario) => {
    const native = fixture();
    let model = "native/model";
    let context = "300000";
    const options = () => [
      ...configOptions(model),
      window(context, [...available, { value: "600000", name: "600K" }]),
    ];
    const session = new CodeBuddySession(
      { kind: "create", cwd: process.cwd() },
      {},
      (input) => {
        const client = native.clientFactory(input);
        client.open = async () => ({ sessionId: "native-session", configOptions: options() });
        client.configure = async (_sessionId, id, value) => {
          if (id === "model") {
            if (scenario === "same-model-unavailable" || scenario === "invalid-model") {
              throw new Error("A local rejection must not reset the native Model");
            }
            if (scenario.endsWith("rollback-failed") && value === "native/model") {
              throw new Error("Native Model restore failed");
            }
            model = value;
            context = "300000";
            if (value === "other") {
              if (scenario === "model-threw" || scenario === "model-rollback-failed") {
                throw new Error("Native Model response was lost");
              }
              if (scenario === "model-unconfirmed") {
                return { configOptions: [] };
              }
            }
          } else if (id === "context_window" && scenario.startsWith("same-model-")) {
            context = value;
            if (scenario === "same-model-unconfirmed") {
              return { configOptions: [] };
            }
            throw new Error("Native window response was lost");
          } else if (id === "context_window" && scenario === "accepted") {
            context = value;
          }
          return { configOptions: options() };
        };
        return client;
      },
      async () => "",
      () => {},
      profile,
    );
    try {
      await session.initialize();
      const selected = await session.execute({
        type: "model.select",
        model: modelRef(
          scenario.startsWith("same-model-")
            ? "native/model"
            : scenario === "invalid-model"
              ? "missing"
              : "other",
        ),
        contextWindowTokens: scenario.includes("unavailable") ? 1000000 : 600000,
      });
      expect(selected.ok).toBe(scenario === "accepted");
      const snapshot = await session.readSnapshot();
      if (scenario.endsWith("rollback-failed")) {
        expect(snapshot).toMatchObject({ ok: false, error: { code: "invalidState" } });
      } else {
        const accepted = scenario === "accepted";
        expect(model).toBe(accepted ? "other" : "native/model");
        expect(context).toBe(accepted ? "600000" : "300000");
        expect(snapshot).toMatchObject({
          ok: true,
          value: {
            state: {
              effectiveModel: { id: model },
              contextWindow: { currentValue: Number(context) },
            },
          },
        });
      }
    } finally {
      await session.close();
    }
  },
);

it.each([
  window("300000", []),
  window("600000", available),
  window("invalid", available),
  window("300000", [{ value: "300000", name: "" }]),
])("keeps the model catalog when the optional native context is invalid (%#)", (context) => {
  const result = configuration([...configOptions(), context], profile);
  expect(result.catalog.defaultModel).toEqual({ id: "native/model" });
  expect(result.state.contextWindow).toBeUndefined();
});

it("uses profile capabilities independently of the product ID", () => {
  const other = { ...profile, harnessId: harnessIdSchema.parse("native-context") };
  const result = configuration([...configOptions(), window("300000", available)], other);
  expect(result.state.contextWindow?.currentValue).toBe(300000);
  expect(capabilitiesForProfile(other).configuration.selectContextWindow).toBe(true);
  expect(capabilitiesForProfile().configuration.selectContextWindow).toBeUndefined();
});

it("exposes the native default thinking option separately from the active selection", () => {
  const options = configOptions().map((option) =>
    option.id === "thought_level"
      ? {
          ...option,
          currentValue: "high",
          options: [
            { value: "enabled", name: "On (default)" },
            { value: "high", name: "High" },
          ],
        }
      : option,
  );
  const result = configuration(options, profile, [
    {
      modelId: "native/model",
      _meta: { effortOptions: [{ value: "high", name: "High" }] },
    },
  ]);
  expect(result.catalog.defaultThinkingOptionId).toBe("enabled");
  expect(result.state.effectiveThinkingOptionId).toBe("high");
});

it.each([false, true])(
  "restores the native configuration when the saved context disappears (%s)",
  async (missing) => {
    const config = configuration(
      [...configOptions(), ...(missing ? [] : [window("300000", available)])],
      profile,
    );
    const result = await restoreConfiguration(
      config,
      {
        effectiveModel: config.state.effectiveModel!,
        contextWindow: { currentValue: 600000, options: [{ value: 600000, label: "600K" }] },
      },
      profile,
      async () => {
        throw new Error("An unavailable context must not be sent to ACP");
      },
    );
    expect(result.state.contextWindow?.currentValue).toBe(missing ? undefined : 300000);
  },
);

it.each([
  { kind: "resume", scenario: "removed-window" },
  { kind: "resume", scenario: "removed-option" },
  { kind: "resume", scenario: "different-model" },
  { kind: "resume", scenario: "removed-thinking" },
  { kind: "resume", scenario: "no-thinking" },
  { kind: "create", scenario: "removed-thinking" },
  { kind: "create", scenario: "removed-window" },
  { kind: "create", scenario: "removed-option" },
] as const)(
  "restores $kind configuration from current native options ($scenario)",
  async ({ kind, scenario }) => {
    const native = fixture();
    const selections: Array<{ id: string; value: string }> = [];
    let options: unknown[] = [
      ...configOptions().map((option) =>
        scenario === "removed-thinking" && option.id === "thought_level"
          ? { ...option, currentValue: "high", options: [{ value: "high", name: "High" }] }
          : scenario === "no-thinking" && option.id === "thought_level"
            ? { ...option, currentValue: "", options: [] }
            : option,
      ),
      ...(scenario === "removed-window"
        ? []
        : [
            window(
              "300000",
              scenario === "different-model"
                ? [...available, { value: "600000", name: "600K" }]
                : available,
            ),
          ]),
    ];
    const nativeRef = nativeSessionRefSchema.parse({
      harnessId: profile.harnessId,
      nativeSessionId: "source",
      formatVersion: 1,
      locator: {
        codebuddyDerived: 1,
        configuration: {
          model: "native/model",
          contextWindowTokens: 600000,
          ...(["removed-thinking", "no-thinking"].includes(scenario) ? { thinking: "low" } : {}),
        },
      },
    });
    const session = new CodeBuddySession(
      kind === "create"
        ? {
            kind,
            cwd: process.cwd(),
            contextWindowTokens: 600000,
            ...(scenario === "removed-thinking" ? { thinkingOptionId: "low" } : {}),
          }
        : {
            kind: "resume",
            cwd: process.cwd(),
            nativeRef,
            ...(scenario === "different-model" ? { model: modelRef("other") } : {}),
          },
      {},
      (input) => {
        const client = native.clientFactory(input);
        client.open = async () => ({ sessionId: "source", configOptions: options });
        client.configure = async (_sessionId, id, value) => {
          selections.push({ id, value });
          options = options.map((option) => {
            const row = option as Record<string, unknown>;
            return { ...row, ...(row.id === id ? { currentValue: value } : {}) };
          });
          return { configOptions: options };
        };
        return client;
      },
      async () => "",
      () => {},
      profile,
    );
    try {
      if (kind === "create" && scenario === "removed-thinking") {
        await expect(session.initialize()).rejects.toThrow("thought_level");
        return;
      }
      await session.initialize();
      if (["removed-thinking", "no-thinking"].includes(scenario)) {
        expect(session.initialState.effectiveThinkingOptionId).toBe(
          scenario === "removed-thinking" ? "high" : undefined,
        );
        expect(selections).not.toContainEqual({ id: "thought_level", value: "low" });
      }
      expect(session.initialState.contextWindow?.currentValue).toBe(
        scenario === "removed-window" ? undefined : 300000,
      );
      expect(selections).not.toContainEqual({ id: "context_window", value: "600000" });
      expect(session.initialState.effectiveModel?.id).toBe(
        scenario === "different-model" ? "other" : "native/model",
      );
    } finally {
      await session.close();
    }
  },
);
