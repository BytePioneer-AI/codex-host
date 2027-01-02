import assert from "node:assert/strict";
import * as fs from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync, StatementSync } from "node:sqlite";
import type { InitializeResponse } from "@agentclientprotocol/sdk";
import type { HarnessOutput, HarnessSession } from "@codexhost/harness-adapter";
import {
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostInteractionIdSchema,
  hostTurnIdSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AntigravityAdapter,
  type AntigravityAdapterOptions,
  AntigravitySession,
  DETACHED_TOOL_CALL_IDLE_TTL_MS,
  normalizeAntigravityError,
} from "../src/antigravity-adapter.js";
import {
  AntigravityTransportError,
  type AntigravityAcpAvailableModel,
  type AntigravityAcpConfigOption,
  type AntigravityAcpEvent,
  type AntigravityAcpTransportLike,
  type AntigravityAcpTransportOptions,
  type AntigravityActivePromptHandler,
  type AntigravityOpenAcpSessionInput,
  type AntigravityPromptInputPart,
  type AntigravityPromptResult,
  type AntigravitySessionInteractionHandler,
  type AntigravitySessionEventHandler,
} from "../src/acp-types.js";
import * as nativeFork from "../src/fork.js";
import { readNativeDbFingerprint } from "../src/native-db-fingerprint.js";
import { readNativeHistory } from "../src/native-replay.js";
import * as nativeBoundaries from "../src/native-turn-boundaries.js";
import * as promptWindowsStore from "../src/prompt-windows.js";
const { promptWindowsDirectory, promptWindowsPath, readPromptWindows } = promptWindowsStore;
import { AntigravitySessionUsageTracker } from "../src/acp-usage.js";
import { AntigravityWakeObserver, WAKE_COMMIT_POLL_DELAYS_MS } from "../src/wake-observer.js";
import {
  answerStep,
  checkpointStep,
  createNativeHistoryDatabase,
  planModeSwitch,
  runField,
  systemStep,
  textField,
  userStep,
} from "../../../../tests/fixtures/antigravity/native-history-fixture.js";
import {
  bytes,
  nanoseconds,
  writeNativeTimingDatabase,
} from "../../../../tests/fixtures/antigravity/native-timing-fixture.js";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof fs>();
  return { ...actual, createReadStream: vi.fn(actual.createReadStream) };
});

const mode = harnessPermissionModeIdSchema.parse;
const model = (id: string) => harnessModelRefSchema.parse({ id });
const thinking = harnessThinkingOptionIdSchema.parse;
const turnId = hostTurnIdSchema.parse;
const ref = (id: string = randomUUID(), locator?: object) =>
  nativeSessionRefSchema.parse({
    harnessId: "antigravity",
    nativeSessionId: id,
    formatVersion: 1,
    ...(locator ? { locator } : {}),
  });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const config = (): AntigravityAcpConfigOption[] => [
  {
    id: "model",
    category: "model",
    name: "Model",
    currentValue: "gemini",
    options: [
      { value: "gemini", name: "Gemini" },
      { value: "claude", name: "Claude" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking",
    currentValue: "low",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
];
class FakeTransport implements AntigravityAcpTransportLike {
  sessionId: string | null = null;
  isClosed = false;
  get skipPermissions() {
    return this.options.skipPermissions === true;
  }
  eventHandler: AntigravitySessionEventHandler | null = null;
  interactionHandler: AntigravitySessionInteractionHandler | null = null;
  queuedSessionEvents: AntigravityAcpEvent[] = [];
  handler?: AntigravityActivePromptHandler;
  parts?: readonly AntigravityPromptInputPart[];
  result = deferred<AntigravityPromptResult>();
  steerResults: Array<ReturnType<typeof deferred<AntigravityPromptResult>>> = [];
  config = config();
  availableModels: AntigravityAcpAvailableModel[] = [];
  constructor(readonly options: AntigravityAcpTransportOptions) {}
  initialize = vi.fn(async (): Promise<InitializeResponse> => ({
    protocolVersion: 1,
    agentCapabilities: {},
  }));
  setSessionEventHandler(handler: AntigravitySessionEventHandler | null) {
    this.eventHandler = handler;
    if (handler) for (const event of this.queuedSessionEvents.splice(0)) handler(event);
  }
  setSessionInteractionHandler(handler: AntigravitySessionInteractionHandler | null) {
    this.interactionHandler = handler;
  }
  openSession = vi.fn(async (input: AntigravityOpenAcpSessionInput) => {
    this.sessionId = input.sessionId ?? randomUUID();
    return {
      opened: {
        sessionId: this.sessionId,
        configOptions: this.config,
        ...(this.availableModels.length
          ? {
              models: {
                currentModelId: this.availableModels[0]!.modelId,
                availableModels: this.availableModels,
              },
            }
          : {}),
        modes: { currentModeId: "default", availableModes: [] },
      },
    };
  });
  setMode = vi.fn(async (value: string) => {
    void value;
  });
  setConfigOption = vi.fn(async (id: string, value: string) => {
    this.config = this.config.map((entry) =>
      entry.id === id ? { ...entry, currentValue: value } : entry,
    );
    return this.config;
  });
  prompt = vi.fn(
    (parts: readonly AntigravityPromptInputPart[], handler: AntigravityActivePromptHandler) => {
      this.parts = parts;
      this.handler = handler;
      return this.result.promise;
    },
  );
  steer = vi.fn((parts: readonly AntigravityPromptInputPart[]) => {
    this.parts = parts;
    const next = deferred<AntigravityPromptResult>();
    this.steerResults.push(next);
    return next.promise;
  });
  cancel = vi.fn(async () => {});
  closeSession = vi.fn(async () => {
    this.sessionId = null;
  });
  close = vi.fn(async () => {
    this.isClosed = true;
    this.result.resolve({ stopReason: "cancelled" });
  });
}
const ISOLATED_TEST_AUTH_SLOTS_DIR = path.join(os.tmpdir(), "codexhost-antigravity-test-no-slots");
const ISOLATED_TEST_AUTH_DEPENDENCIES: NonNullable<
  ConstructorParameters<typeof AntigravityAdapter>[0]
>["authDependencies"] = {
  storage: {
    platform: "linux",
    homeDirectory: path.join(os.tmpdir(), "codexhost-antigravity-test-no-auth"),
    isWsl: async () => true,
  },
};
const adapters: AntigravityAdapter[] = [];
const directories: string[] = [];
function fixture(
  options: ConstructorParameters<typeof AntigravityAdapter>[0] = {},
  configureTransport?: (transport: FakeTransport, index: number) => void,
) {
  const transports: FakeTransport[] = [];
  const adapter = new AntigravityAdapter({
    authSlotsDir: ISOLATED_TEST_AUTH_SLOTS_DIR,
    authDependencies: ISOLATED_TEST_AUTH_DEPENDENCIES,
    ...options,
    createTransport: (input) => {
      const transport = new FakeTransport(input);
      configureTransport?.(transport, transports.length);
      transports.push(transport);
      return transport;
    },
  });
  adapters.push(adapter);
  return { adapter, transports };
}
async function sessionOf(result: Awaited<ReturnType<AntigravityAdapter["open"]>>) {
  if (!result.ok) throw new Error(result.error.message);
  const outputs: HarnessOutput[] = [];
  void (async () => {
    for await (const output of result.value.outputs) outputs.push(output);
  })();
  return { session: result.value, outputs };
}
function required<T>(value: T | null | undefined): T {
  assert(value != null);
  return value;
}
const events = (outputs: HarnessOutput[]) =>
  outputs.flatMap((output) => (output.kind === "event" ? [output.event] : []));
async function start(session: HarnessSession, transports: FakeTransport[], id = "t1") {
  expect(
    await session.execute({
      type: "turn.start",
      turnId: turnId(id),
      input: [{ type: "text", text: "hello" }],
    }),
  ).toEqual({ ok: true, value: { turnId: id } });
  await vi.waitFor(() => expect(transports.at(-1)?.handler).toBeDefined());
  return required(transports.at(-1));
}
async function completed(outputs: HarnessOutput[], id = "t1", timeout?: number) {
  await vi.waitFor(
    () =>
      expect(
        events(outputs).filter((event) => event.type === "turn.completed" && event.turnId === id),
      ).toHaveLength(1),
    timeout === undefined ? undefined : { timeout },
  );
}
it("keeps an unconfirmed startup shutdown visible across later attempts", async () => {
  const closing = deferred<void>();
  const finishClose = deferred<void>();
  const { adapter } = fixture({}, (transport, index) => {
    transport.openSession.mockRejectedValue(new Error("create failed"));
    if (index === 0)
      transport.close.mockImplementation(async () => {
        closing.resolve();
        await finishClose.promise;
        throw new Error("shutdown unconfirmed");
      });
  });
  const { session, outputs } = await sessionOf(
    await adapter.open({ kind: "create", cwd: process.cwd() }),
  );
  const send = (id: string) =>
    session.execute({
      type: "turn.start",
      turnId: turnId(id),
      input: [{ type: "text", text: "hello" }],
    });
  await send("first");
  await closing.promise;
  expect(session.failedStartupReleased).toBe(false);
  finishClose.resolve();
  await completed(outputs, "first");
  await send("retry");
  await completed(outputs, "retry");
  expect(session.failedStartupReleased).toBe(false);
});

/** A Session after its first Turn, on an account that agy reads from a file in its home. */
async function signedInSession(environment: NodeJS.ProcessEnv = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-sample-account-"));
  directories.push(home);
  const tokenFile = path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  await mkdir(path.dirname(tokenFile), { recursive: true });
  const signIn = (email: string) =>
    writeFile(tokenFile, JSON.stringify({ id_token_email: email, refresh_token: email }));
  await signIn("old@example.com");
  const { adapter, transports } = fixture(
    {
      command: path.join(home, "no-agy"),
      environment: { HOME: home, USERPROFILE: home, ...environment },
      authDependencies: {
        storage: { platform: "linux", homeDirectory: home, isWsl: async () => true },
      },
    },
    (transport) => {
      transport.initialize.mockResolvedValue({
        protocolVersion: 1,
        agentInfo: { name: "agy", version: "1.6.4" },
      });
    },
  );
  const { session, outputs } = await sessionOf(await adapter.open({ kind: "create", cwd: home }));
  (await start(session, transports)).result.resolve({ stopReason: "end_turn" });
  await completed(outputs);
  const { signal } = new AbortController();
  const sample = () => {
    const answer = required(session.sample?.({ instructions: "", input: "", signal }));
    answer.catch(() => undefined);
    return answer;
  };
  return { session, transports, sample, signIn, signOut: () => rm(tokenFile) };
}

it.each(["switched", "signed out"] as const)(
  "does not sample when the account was %s during the Turn",
  async (change) => {
    const { session, transports, sample, signIn, signOut } = await signedInSession();
    await (change === "switched" ? signIn("new@example.com") : signOut());
    await expect(sample()).rejects.toThrow(/account/u);
    expect(transports).toHaveLength(1);
    await session.close();
  },
);

it("samples without an account when the environment holds the credentials of every process", async () => {
  const { session, transports, sample, signOut } = await signedInSession({ GEMINI_API_KEY: "key" });
  await signOut();
  sample();
  await vi.waitFor(() => expect(transports[1]?.handler).toBeDefined());
  await session.close();
});

it("ends a running sample with its Session and waits until it has cleaned up", async () => {
  const { session, transports, sample: request } = await signedInSession();
  const sample = request();
  await vi.waitFor(() => expect(transports[1]?.handler).toBeDefined());
  await session.close();
  expect(fs.existsSync(required(transports[1]).options.cwd)).toBe(false);
  await expect(sample).rejects.toThrow();
});

/** CortexStepMetadata field 1 is the step's native creation time. */
function stampStep(db: DatabaseSync, idx: number, atMs: number) {
  db.prepare("UPDATE steps SET metadata = ? WHERE idx = ?").run(
    bytes(1, nanoseconds(BigInt(atMs) * 1_000_000n)),
    idx,
  );
}
/** A committed planner response that requests a tool, so it is not a final reply. */
function nativeToolCall(
  db: DatabaseSync,
  idx: number,
  text: string,
  toolCallId: string,
  name: string,
  args: object,
  run = "",
) {
  const call = Buffer.concat([
    textField(1, toolCallId),
    textField(2, name),
    textField(3, JSON.stringify(args)),
  ]);
  db.prepare("INSERT INTO steps VALUES (?, 15, 3, ?)").run(
    idx,
    Buffer.concat([runField(run), bytes(20, Buffer.concat([textField(1, text), bytes(7, call)]))]),
  );
  db.prepare("INSERT INTO steps VALUES (?, 132, 3, ?)").run(
    idx + 1,
    Buffer.concat([
      bytes(5, bytes(4, textField(1, toolCallId))),
      bytes(140, bytes(2, textField(1, "ok"))),
    ]),
  );
}
function expectOneTerminalPerItem(outputs: HarnessOutput[]) {
  const started = events(outputs)
    .filter(
      (event) =>
        event.type === "item.started" &&
        (event.item.type === "agentMessage" || event.item.type === "reasoning"),
    )
    .map((event) => (event.type === "item.started" ? event.item.itemId : ""));
  const completed = events(outputs)
    .filter(
      (event) =>
        event.type === "item.completed" &&
        (event.snapshot.item.type === "agentMessage" || event.snapshot.item.type === "reasoning"),
    )
    .map((event) => (event.type === "item.completed" ? event.snapshot.item.itemId : ""));
  expect([...completed].sort()).toEqual([...started].sort());
  expect(new Set(completed).size).toBe(completed.length);
}
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close()));
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
  vi.restoreAllMocks();
});

describe("Antigravity ACP Session", () => {
  it("prewarms without a transport or persistent identity, then closes idempotently", async () => {
    const { adapter, transports } = fixture();
    const { session } = await sessionOf(await adapter.open({ kind: "create", cwd: process.cwd() }));
    expect(transports).toHaveLength(0);
    expect(session.initialState.nativeRef).toBeUndefined();
    await session.close();
    await session.close();
    expect(transports).toHaveLength(0);
    expect(await session.execute({ type: "turn.cancel", turnId: turnId("x") })).toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
  });
  it("keeps unopened drafts unconfirmed until configured or started, and opens once on pre-Turn config", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd(), model: model("claude") }),
    );
    expect(session.initialState.effectiveModel).toBeUndefined();
    expect(transports).toHaveLength(0);
    expect(
      await session.execute({
        type: "permissionMode.select",
        permissionModeId: mode("dangerously-skip-permissions"),
      }),
    ).toEqual({ ok: true, value: { completed: true } });
    expect(transports).toHaveLength(1);
    expect(transports[0]?.skipPermissions).toBe(true);
    expect(transports[0]?.setConfigOption).toHaveBeenCalledWith("model", "claude");
    expect(session.initialState).toMatchObject({
      effectiveModel: model("claude"),
      effectivePermissionModeId: "dangerously-skip-permissions",
    });
    expect(events(outputs)).toContainEqual(
      expect.objectContaining({
        type: "session.state.changed",
        state: expect.objectContaining({
          effectiveModel: model("claude"),
          effectivePermissionModeId: "dangerously-skip-permissions",
        }),
      }),
    );
  });
  it("reconciles effort-suffixed and single-variant ACP model IDs", async () => {
    const { adapter, transports } = fixture();
    const { session } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd(), model: model("gemini-high") }),
    );
    const transport = await start(session, transports);
    expect(transport.setConfigOption.mock.calls).toEqual([
      ["model", "gemini"],
      ["thought_level", "high"],
    ]);
    transport.config = [
      {
        id: "model",
        category: "model",
        name: "Model",
        currentValue: "gemini",
        options: [
          { value: "gemini", name: "Gemini" },
          { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
        ],
      },
    ];
    transport.eventHandler?.({ type: "config.update", configOptions: transport.config });
    expect(await session.execute({ type: "model.select", model: model("gpt-oss-120b") })).toEqual({
      ok: true,
      value: { completed: true },
    });
    expect(session.initialState.effectiveModel).toEqual(model("gpt-oss-120b-medium"));
    expect(session.initialState.availableThinkingOptions).toEqual([]);
    expect(session.modelCatalog()).toMatchObject({
      defaultModel: model("gpt-oss-120b-medium"),
      thinkingOptions: [],
      thinkingOptionsScope: "activeModel",
    });
  });
  it("exposes live ACP modelCatalog() on AntigravitySession across open, model.select, and config.update", async () => {
    const { adapter, transports } = fixture();
    const { session } = await sessionOf(await adapter.open({ kind: "create", cwd: process.cwd() }));
    expect(session.modelCatalog()).toBeUndefined();
    const transport = await start(session, transports);
    expect(session.modelCatalog()).toMatchObject({
      defaultModel: model("gemini"),
      thinkingOptionsScope: "activeModel",
    });
    expect(
      session.modelCatalog()?.models.find(({ ref }) => ref.id === "gemini")
        ?.supportedThinkingOptionIds,
    ).toEqual(["low", "high"]);

    // model.select updates #catalog synchronously via #setConfig
    transport.setConfigOption.mockImplementationOnce(async (_id, value) => [
      {
        id: "model",
        category: "model",
        name: "Model",
        currentValue: value,
        options: [
          { value: "gemini", name: "Gemini" },
          { value: "claude", name: "Claude" },
        ],
      },
    ]);
    await session.execute({ type: "model.select", model: model("claude") });
    expect(session.modelCatalog()).toMatchObject({
      defaultModel: model("claude"),
      thinkingOptions: [],
      thinkingOptionsScope: "activeModel",
    });

    // config.update also refreshes #catalog
    transport.config = [
      {
        id: "model",
        category: "model",
        name: "Model",
        currentValue: "gemini",
        options: [
          { value: "gemini", name: "Gemini" },
          { value: "claude", name: "Claude" },
        ],
      },
      {
        id: "thought_level",
        name: "Thought Level",
        currentValue: "low",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ];
    transport.eventHandler?.({ type: "config.update", configOptions: transport.config });
    expect(session.modelCatalog()).toMatchObject({
      defaultModel: model("gemini"),
      thinkingOptionsScope: "activeModel",
    });
    expect(
      session.modelCatalog()?.models.find(({ ref }) => ref.id === "gemini")
        ?.supportedThinkingOptionIds,
    ).toEqual(["low", "high"]);
  });
  it("preserves per-model thinking efforts from availableModels, normalizes Extra to XHigh, and clamps on switch", async () => {
    const { adapter, transports } = fixture();
    const availableModels: AntigravityAcpAvailableModel[] = [
      { modelId: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
      { modelId: "gemini-4-neon-medium", name: "Gemini Neon (Medium)" },
      { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
      { modelId: "gemini-4-neon-xhigh", name: "Gemini Neon (XHigh)" },
      { modelId: "gemini-4-carbon-low", name: "Gemini Carbon (Low)" },
      { modelId: "gemini-4-carbon-medium", name: "Gemini Carbon (Medium)" },
      { modelId: "gemini-4-carbon-high", name: "Gemini Carbon (High)" },
      { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    ];
    const modelChoices = [
      { value: "gemini-4-neon", name: "Gemini Neon" },
      { value: "gemini-4-carbon", name: "Gemini Carbon" },
      { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    ];
    adapter.options.createTransport = (options) => {
      const transport = new FakeTransport(options);
      transport.availableModels = availableModels;
      transport.config = [
        {
          id: "model",
          category: "model",
          name: "Model",
          currentValue: "gemini-4-neon",
          options: modelChoices,
        },
        {
          id: "thought_level",
          name: "Thinking",
          currentValue: "xhigh",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" },
          ],
        },
      ];
      transports.push(transport);
      return transport;
    };

    const { session } = await sessionOf(await adapter.open({ kind: "create", cwd: process.cwd() }));
    const transport = await start(session, transports);

    expect(session.initialState.availableThinkingOptions).toEqual([
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "XHigh" },
    ]);
    expect(session.modelCatalog()).toMatchObject({
      defaultModel: model("gemini-4-neon"),
      defaultThinkingOptionId: "xhigh",
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "xhigh", label: "XHigh" },
      ],
    });
    expect(session.modelCatalog()?.thinkingOptionsScope).toBeUndefined();
    expect(
      session.modelCatalog()?.models.find(({ ref }) => ref.id === "gemini-4-carbon")
        ?.supportedThinkingOptionIds,
    ).toEqual(["low", "medium", "high"]);
    expect(
      session.modelCatalog()?.models.find(({ ref }) => ref.id === "gemini-pro-orchestrator-neon")
        ?.supportedThinkingOptionIds,
    ).toEqual([]);

    // Switching from an xhigh model to a high-capped model clamps effectiveThinkingOptionId to high
    // while keeping xhigh available on gemini-4-neon in the session catalog.
    transport.setConfigOption.mockImplementation(async (id, value) => {
      if (id === "model" && value === "gemini-4-carbon") {
        transport.config = [
          {
            id: "model",
            category: "model",
            name: "Model",
            currentValue: "gemini-4-carbon",
            options: modelChoices,
          },
          {
            id: "thought_level",
            name: "Thinking",
            currentValue: "xhigh",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        ];
      } else if (id === "thought_level") {
        transport.config = transport.config.map((entry) =>
          entry.id === "thought_level" ? { ...entry, currentValue: value } : entry,
        );
      } else if (id === "model" && value === "gemini-pro-orchestrator-neon") {
        transport.config = [
          {
            id: "model",
            category: "model",
            name: "Model",
            currentValue: "gemini-pro-orchestrator-neon",
            options: modelChoices,
          },
        ];
      }
      return transport.config;
    });

    expect(
      await session.execute({ type: "model.select", model: model("gemini-4-carbon") }),
    ).toEqual({ ok: true, value: { completed: true } });
    expect(session.initialState.effectiveModel).toEqual(model("gemini-4-carbon"));
    expect(session.initialState.effectiveThinkingOptionId).toBe("high");
    expect(
      session.modelCatalog()?.models.find(({ ref }) => ref.id === "gemini-4-neon")
        ?.supportedThinkingOptionIds,
    ).toEqual(["low", "medium", "high", "xhigh"]);

    expect(
      await session.execute({
        type: "model.select",
        model: model("gemini-pro-orchestrator-neon"),
      }),
    ).toEqual({ ok: true, value: { completed: true } });
    expect(session.initialState.effectiveModel).toEqual(model("gemini-pro-orchestrator-neon"));
    expect(session.initialState.effectiveThinkingOptionId).toBeUndefined();
    expect(session.initialState.availableThinkingOptions).toEqual([]);
  });
  it("reconciles colon-delimited and grouped ACP model options via availableModels", async () => {
    const groupedConfig = (): AntigravityAcpConfigOption[] => [
      {
        id: "model",
        category: "model",
        name: "Model",
        currentValue: "1-3/gemini-4-hydrogen",
        options: [
          { value: "1-3/gemini-4-hydrogen", name: "Gemini 4 Hydrogen · 150agy" },
          { value: "gemini-4-neon-·-150agy", name: "Gemini 4 Neon · 150agy" },
          { value: "gemini-4-neon-·-routing-group", name: "Gemini 4 Neon · routing group" },
          { value: "1-3/gpt-oss:medium", name: "GPT-OSS · 150agy (Medium)" },
        ],
      },
      {
        id: "thought_level",
        name: "Thinking",
        currentValue: "low",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "XHigh" },
        ],
      },
    ];
    const availableModels: AntigravityAcpAvailableModel[] = [
      { modelId: "1-3/gemini-4-hydrogen", name: "Gemini 4 Hydrogen · 150agy" },
      { modelId: "1-3/gemini-4-neon:low", name: "Gemini 4 Neon · 150agy (Low)" },
      { modelId: "1-3/gemini-4-neon:high", name: "Gemini 4 Neon · 150agy (High)" },
      { modelId: "1-3/gemini-4-neon:xhigh", name: "Gemini 4 Neon · 150agy (XHigh)" },
      { modelId: "auto/gemini-4-neon:medium", name: "Gemini 4 Neon · routing group (Medium)" },
      { modelId: "auto/gemini-4-neon:high", name: "Gemini 4 Neon · routing group (High)" },
    ];
    const { adapter, transports } = fixture();
    adapter.options.createTransport = (options) => {
      const transport = new FakeTransport(options);
      transport.config = groupedConfig();
      transport.availableModels = availableModels;
      transports.push(transport);
      return transport;
    };

    const { session } = await sessionOf(
      await adapter.open({
        kind: "create",
        cwd: process.cwd(),
        model: model("1-3/gemini-4-neon:high"),
      }),
    );
    const transport = await start(session, transports);
    expect(transport.setConfigOption.mock.calls).toEqual([
      ["model", "gemini-4-neon-·-150agy"],
      ["thought_level", "high"],
    ]);
    expect(session.initialState).toMatchObject({
      effectiveModel: model("1-3/gemini-4-neon"),
      effectiveThinkingOptionId: "high",
    });

    transport.setConfigOption.mockClear();
    expect(
      await session.execute({
        type: "model.select",
        model: model("auto/gemini-4-neon:medium"),
      }),
    ).toEqual({ ok: true, value: { completed: true } });
    expect(transport.setConfigOption.mock.calls).toEqual([
      ["model", "gemini-4-neon-·-routing-group"],
      ["thought_level", "medium"],
    ]);

    transport.setConfigOption.mockClear();
    expect(
      await session.execute({
        type: "model.select",
        model: model("1-3/gemini-4-neon"),
      }),
    ).toEqual({ ok: true, value: { completed: true } });
    expect(transport.setConfigOption.mock.calls).toEqual([["model", "gemini-4-neon-·-150agy"]]);

    transport.setConfigOption.mockClear();
    expect(
      await session.execute({
        type: "model.select",
        model: model("1-3/gpt-oss"),
      }),
    ).toEqual({ ok: true, value: { completed: true } });
    expect(transport.setConfigOption.mock.calls).toEqual([["model", "1-3/gpt-oss:medium"]]);

    expect(
      await session.execute({
        type: "model.select",
        model: model("1-3/unknown-model:high"),
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: "unsupported",
        message: "Antigravity does not offer model=1-3/unknown-model:high",
      },
    });
  });
  it("refuses ambiguous grouped ACP model names instead of guessing", async () => {
    const { adapter, transports } = fixture();
    adapter.options.createTransport = (options) => {
      const transport = new FakeTransport(options);
      transport.config = [
        {
          id: "model",
          category: "model",
          name: "Model",
          currentValue: "gemini-4-neon-a",
          options: [
            { value: "gemini-4-neon-a", name: "Gemini 4 Neon" },
            { value: "gemini-4-neon-b", name: "Gemini 4 Neon" },
          ],
        },
      ];
      transport.availableModels = [
        { modelId: "1-3/gemini-4-neon:high", name: "Gemini 4 Neon (High)" },
      ];
      transports.push(transport);
      return transport;
    };
    const { session } = await sessionOf(await adapter.open({ kind: "create", cwd: process.cwd() }));
    await start(session, transports);
    expect(
      await session.execute({
        type: "model.select",
        model: model("1-3/gemini-4-neon:high"),
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: "unsupported",
        message: "Antigravity does not offer model=1-3/gemini-4-neon:high",
      },
    });
  });
  it("respects explicit thinking overrides, rejects cross-route display-name collisions, and rejects retired effort variants", async () => {
    const { adapter: overrideAdapter, transports: overrideTransports } = fixture();
    overrideAdapter.options.createTransport = (options) => {
      const transport = new FakeTransport(options);
      transport.config = [
        {
          id: "model",
          category: "model",
          name: "Model",
          currentValue: "foo:high",
          options: [
            { value: "foo:high", name: "Foo (High)" },
            { value: "foo:low", name: "Foo (Low)" },
          ],
        },
      ];
      transport.availableModels = [
        { modelId: "foo-high", name: "Foo (High)" },
        { modelId: "foo-low", name: "Foo (Low)" },
      ];
      overrideTransports.push(transport);
      return transport;
    };
    const { session: overrideSession } = await sessionOf(
      await overrideAdapter.open({
        kind: "create",
        cwd: process.cwd(),
        model: model("foo-high"),
        thinkingOptionId: thinking("low"),
      }),
    );
    const overrideTransport = await start(overrideSession, overrideTransports);
    expect(overrideTransport.setConfigOption.mock.calls).toEqual([["model", "foo:low"]]);
    expect(overrideSession.initialState.effectiveModel).toEqual(model("foo:low"));

    const { adapter: collisionAdapter, transports: collisionTransports } = fixture();
    collisionAdapter.options.createTransport = (options) => {
      const transport = new FakeTransport(options);
      transport.config = [
        {
          id: "model",
          category: "model",
          name: "Model",
          currentValue: "gemini-4-neon",
          options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
        },
        {
          id: "thought_level",
          name: "Thinking",
          currentValue: "low",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
          ],
        },
      ];
      transport.availableModels = [
        { modelId: "1-3/gemini-4-neon:low", name: "Gemini 4 Neon (Low)" },
        { modelId: "2-1/gemini-4-neon:low", name: "Gemini 4 Neon (Low)" },
      ];
      collisionTransports.push(transport);
      return transport;
    };
    const { session: collisionSession } = await sessionOf(
      await collisionAdapter.open({ kind: "create", cwd: process.cwd() }),
    );
    await start(collisionSession, collisionTransports);
    expect(
      await collisionSession.execute({
        type: "model.select",
        model: model("1-3/gemini-4-neon:low"),
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: "unsupported",
        message: "Antigravity does not offer model=1-3/gemini-4-neon:low",
      },
    });

    const { adapter: retiredAdapter, transports: retiredTransports } = fixture();
    retiredAdapter.options.createTransport = (options) => {
      const transport = new FakeTransport(options);
      transport.config = [
        {
          id: "model",
          category: "model",
          name: "Model",
          currentValue: "foo-·-150agy",
          options: [{ value: "foo-·-150agy", name: "Foo · 150agy" }],
        },
        {
          id: "thought_level",
          name: "Thinking",
          currentValue: "low",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
          ],
        },
      ];
      transport.availableModels = [
        { modelId: "1-3/foo:low", name: "Foo · 150agy (Low)" },
        { modelId: "1-3/foo:medium", name: "Foo · 150agy (Medium)" },
      ];
      retiredTransports.push(transport);
      return transport;
    };
    const { session: retiredSession } = await sessionOf(
      await retiredAdapter.open({ kind: "create", cwd: process.cwd() }),
    );
    await start(retiredSession, retiredTransports);
    expect(
      await retiredSession.execute({
        type: "model.select",
        model: model("1-3/foo:high"),
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: "unsupported",
        message: "Antigravity does not offer model=1-3/foo:high",
      },
    });
    expect(
      await retiredSession.execute({
        type: "model.select",
        model: model("1-3/foo"),
      }),
    ).toEqual({ ok: true, value: { completed: true } });

    // Cold resume with a base Model ID and a stale/retired `thinkingOptionId` under non-empty
    // `availableModels` must still select the grouped model and degrade via `#resolveThinkingChoice`.
    const { session: coldResumeBaseSession } = await sessionOf(
      await retiredAdapter.open({
        kind: "resume",
        nativeRef: ref(),
        cwd: process.cwd(),
        model: model("1-3/foo"),
        thinkingOptionId: thinking("xhigh"),
      }),
    );
    const coldResumeTransport = await start(coldResumeBaseSession, retiredTransports);
    expect(coldResumeTransport.setConfigOption.mock.calls).toEqual([["model", "foo-·-150agy"]]);
    expect(coldResumeBaseSession.initialState.effectiveModel).toEqual(model("1-3/foo"));
    expect(coldResumeBaseSession.initialState.effectiveThinkingOptionId).toEqual(thinking("low"));

    // Standalone single-variant models (e.g. `native-high` / `gpt-oss-120b-medium`) present in
    // `availableModels` must still open cleanly when paired with a stale or different `thinkingOptionId`.
    const { adapter: singleVariantAdapter, transports: singleVariantTransports } = fixture();
    singleVariantAdapter.options.createTransport = (options) => {
      const transport = new FakeTransport(options);
      transport.config = [
        {
          id: "model",
          category: "model",
          name: "Model",
          currentValue: "native-high",
          options: [
            { value: "native-high", name: "Native High" },
            { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
          ],
        },
      ];
      transport.availableModels = [
        { modelId: "native-high", name: "Native High" },
        { modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
      ];
      singleVariantTransports.push(transport);
      return transport;
    };
    const { session: nativeHighSession } = await sessionOf(
      await singleVariantAdapter.open({
        kind: "resume",
        nativeRef: ref(),
        cwd: process.cwd(),
        model: model("native-high"),
        thinkingOptionId: thinking("low"),
      }),
    );
    const nativeHighTransport = await start(nativeHighSession, singleVariantTransports);
    expect(nativeHighTransport.setConfigOption.mock.calls).toEqual([["model", "native-high"]]);
    expect(nativeHighSession.initialState.effectiveModel).toEqual(model("native-high"));

    const { session: singleVariantSession } = await sessionOf(
      await singleVariantAdapter.open({
        kind: "resume",
        nativeRef: ref(),
        cwd: process.cwd(),
        model: model("gpt-oss-120b-medium"),
        thinkingOptionId: thinking("xhigh"),
      }),
    );
    const singleVariantTransport = await start(singleVariantSession, singleVariantTransports);
    expect(singleVariantTransport.setConfigOption.mock.calls).toEqual([
      ["model", "gpt-oss-120b-medium"],
    ]);
    expect(singleVariantSession.initialState.effectiveModel).toEqual(model("gpt-oss-120b-medium"));

    // When an effort-suffixed model switch confirms a model whose post-switch `thought_level`
    // options do not include the requested implied effort, report `unsupported` instead of
    // silently succeeding with an unapplied thinking level.
    const { adapter: narrowedPostSwitchAdapter, transports: narrowedPostSwitchTransports } =
      fixture();
    narrowedPostSwitchAdapter.options.createTransport = (options) => {
      const transport = new FakeTransport(options);
      transport.config = [
        {
          id: "model",
          category: "model",
          name: "Model",
          currentValue: "other-slug",
          options: [
            { value: "other-slug", name: "Other" },
            { value: "foo-·-150agy", name: "Foo · 150agy" },
          ],
        },
        {
          id: "thought_level",
          name: "Thinking",
          currentValue: "low",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ];
      transport.availableModels = [
        { modelId: "1-3/foo:low", name: "Foo · 150agy (Low)" },
        { modelId: "1-3/foo:high", name: "Foo · 150agy (High)" },
      ];
      transport.setConfigOption.mockImplementation(async (configId, value) => {
        if (configId === "model" && value === "foo-·-150agy") {
          transport.config = [
            {
              ...transport.config[0]!,
              currentValue: value,
            },
            {
              id: "thought_level",
              name: "Thinking",
              currentValue: "low",
              options: [{ value: "low", name: "Low" }],
            },
          ];
          return transport.config;
        }
        transport.config = transport.config.map((option) =>
          option.id === configId ? { ...option, currentValue: value } : option,
        );
        return transport.config;
      });
      narrowedPostSwitchTransports.push(transport);
      return transport;
    };
    const { session: narrowedPostSwitchSession } = await sessionOf(
      await narrowedPostSwitchAdapter.open({ kind: "create", cwd: process.cwd() }),
    );
    await start(narrowedPostSwitchSession, narrowedPostSwitchTransports);
    expect(
      await narrowedPostSwitchSession.execute({
        type: "model.select",
        model: model("1-3/foo:high"),
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: "unsupported",
        message: "Antigravity does not offer thinking=high",
      },
    });
  });
  it.each(["create", "resume"] as const)(
    "cancels during %s initialization without faulting or cancelling an unopened native Session",
    async (kind) => {
      const gate = deferred<InitializeResponse>();
      let transport: FakeTransport | undefined;
      const { adapter, transports } = fixture();
      adapter.options.createTransport = (options) => {
        transport = new FakeTransport(options);
        transports.push(transport);
        transport.initialize.mockReturnValue(gate.promise);
        return transport;
      };
      const { session, outputs } = await sessionOf(
        await adapter.open(
          kind === "resume"
            ? { kind, cwd: process.cwd(), nativeRef: ref() }
            : { kind, cwd: process.cwd() },
        ),
      );
      await session.execute({
        type: "turn.start",
        turnId: turnId("cancel-init"),
        input: [{ type: "text", text: "hello" }],
      });
      await vi.waitFor(() => expect(transport).toBeDefined());
      expect(await session.execute({ type: "turn.cancel", turnId: turnId("cancel-init") })).toEqual(
        {
          ok: true,
          value: { cancellationRequested: true },
        },
      );
      expect(required(transport).cancel).not.toHaveBeenCalled();
      gate.resolve({ protocolVersion: 1, agentCapabilities: {} });
      await completed(outputs, "cancel-init");
      expect(events(outputs).some((e) => e.type === "session.faulted")).toBe(false);
      const next = await start(session, transports, "after-cancel");
      next.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "after-cancel");
    },
  );
  it.each(["create", "resume"] as const)(
    "waits for historical usage replay before submitting a %s prompt",
    async (kind) => {
      const gate =
        deferred<Awaited<ReturnType<AntigravitySessionUsageTracker["replayHistoricalRequests"]>>>();
      const replay = vi
        .spyOn(AntigravitySessionUsageTracker.prototype, "replayHistoricalRequests")
        .mockReturnValueOnce(gate.promise);
      const home = await mkdtemp(path.join(os.tmpdir(), "agy-usage-open-"));
      directories.push(home);
      const nativeRef = ref();
      if (kind === "resume")
        (await createNativeHistoryDatabase(home, nativeRef.nativeSessionId)).close();
      const { adapter, transports } = fixture({ environment: { HOME: home, USERPROFILE: home } });
      const { session, outputs } = await sessionOf(
        await adapter.open(
          kind === "resume" ? { kind, cwd: home, nativeRef } : { kind, cwd: home },
        ),
      );
      if (kind === "resume") {
        expect((await session.readSnapshot()).ok).toBe(true);
        expect(transports).toHaveLength(0);
      }
      await session.execute({
        type: "turn.start",
        turnId: turnId("replay"),
        input: [{ type: "text", text: "hello" }],
      });
      await vi.waitFor(() => expect(replay).toHaveBeenCalledOnce());
      const writer = required(transports.at(-1));
      expect(writer.prompt).not.toHaveBeenCalled();
      gate.resolve({ requests: [], complete: true, usage: null });
      await vi.waitFor(() => expect(writer.prompt).toHaveBeenCalledOnce());
      writer.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "replay");
    },
  );
  it.each([
    ["create", undefined, 40],
    ["resume", undefined, 40],
    ["create", "claude", 80],
    ["resume", "claude", 80],
  ] as const)(
    "keeps initial and configuration context updates for %s (model %s)",
    async (kind, selected, used) => {
      const home = await mkdtemp(path.join(os.tmpdir(), "agy-context-open-"));
      directories.push(home);
      const { adapter, transports } = fixture({ environment: { HOME: home, USERPROFILE: home } });
      adapter.options.createTransport = (options) => {
        const transport = new FakeTransport(options);
        transports.push(transport);
        transport.queuedSessionEvents.push({ type: "usage.context", used: 40, size: 100 });
        transport.setConfigOption.mockImplementation(async (id, value) => {
          transport.config = transport.config.map((entry) =>
            entry.id === id ? { ...entry, currentValue: value } : entry,
          );
          transport.eventHandler?.({ type: "usage.context", used: 80, size: 100 });
          return transport.config;
        });
        return transport;
      };
      const input = { cwd: home, ...(selected ? { model: model(selected) } : {}) };
      const { session, outputs } = await sessionOf(
        await adapter.open(
          kind === "create" ? { kind, ...input } : { kind, ...input, nativeRef: ref() },
        ),
      );
      if (!(session instanceof AntigravitySession)) throw new Error("Expected AntigravitySession");
      await session.initialize();
      expect(session.initialUsage).toMatchObject({
        contextUsedTokens: used,
        contextWindowTokens: 100,
      });
      await session.refreshUsage();
      const usageEvents = events(outputs).filter((event) => event.type === "session.usage.changed");
      expect(usageEvents.at(-1)).toMatchObject({
        usage: { contextUsedTokens: used, contextWindowTokens: 100 },
      });
    },
  );
  it("projects context window onto per-model native max_context_tokens across resume and model switches", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-context-native-window-"));
    directories.push(home);
    const nativeRef = ref();
    const sessionId = nativeRef.nativeSessionId;
    const log = path.join(
      home,
      ".gemini/antigravity-cli/brain",
      sessionId,
      ".system_generated/logs/transcript.jsonl",
    );
    await mkdir(path.dirname(log), { recursive: true });
    await writeFile(
      log,
      `${JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 1,
        model: "gemini-4-neon-xhigh",
        input_tokens: 100,
        cache_read_tokens: 50,
        output_tokens: 20,
      })}\n`,
    );
    await writeNativeTimingDatabase(home, [{ step: 1, maxContextTokens: 512_000 }], sessionId);
    const { adapter } = fixture({ environment: { HOME: home, USERPROFILE: home } });
    adapter.options.createTransport = (options) => {
      const transport = new FakeTransport(options);
      transport.config = [
        {
          id: "model",
          category: "model",
          name: "Model",
          currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
          ],
        },
        {
          id: "thought_level",
          name: "Thinking",
          currentValue: "xhigh",
          options: [{ value: "xhigh", name: "XHigh" }],
        },
      ];
      transport.queuedSessionEvents.push({
        type: "usage.context",
        used: 362_000,
        size: 1_048_576,
      });
      return transport;
    };
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "resume", nativeRef, cwd: home }),
    );
    if (!(session instanceof AntigravitySession)) throw new Error("Expected AntigravitySession");
    await session.initialize();
    await session.refreshUsage();
    const latestUsage = () =>
      events(outputs)
        .filter((event) => event.type === "session.usage.changed")
        .at(-1)?.usage;
    expect(latestUsage()).toMatchObject({
      contextUsedTokens: 362_000,
      contextWindowTokens: 512_000,
      contextUsagePercent: (362_000 / 512_000) * 100,
    });

    // Switching to an unseen model falls back to ACP's reported size instead of leaking 512K.
    expect(
      await session.execute({ type: "model.select", model: model("claude-sonnet-5-5") }),
    ).toEqual({ ok: true, value: { completed: true } });
    expect(latestUsage()).toMatchObject({
      contextUsedTokens: 362_000,
      contextWindowTokens: 1_048_576,
      contextUsagePercent: (362_000 / 1_048_576) * 100,
    });

    // Switching back restores Gemini 4 Neon's verified native 512K limit immediately.
    expect(await session.execute({ type: "model.select", model: model("gemini-4-neon") })).toEqual({
      ok: true,
      value: { completed: true },
    });
    expect(latestUsage()).toMatchObject({
      contextUsedTokens: 362_000,
      contextWindowTokens: 512_000,
      contextUsagePercent: (362_000 / 512_000) * 100,
    });
  });
  it("marks missing derived history incomplete instead of publishing an empty zero-cost ledger", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-derived-usage-"));
    directories.push(home);
    const nativeRef = ref();
    const db = await createNativeHistoryDatabase(home, nativeRef.nativeSessionId);
    userStep(db, 0, "Persisted input without usage");
    db.close();
    const { adapter } = fixture({ environment: { HOME: home, USERPROFILE: home } });
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "resume", nativeRef, cwd: home }),
    );
    expect((await session.readSnapshot()).ok).toBe(true);
    await session.refreshUsage?.();
    const history = events(outputs).filter((event) => event.type === "usage.history");
    expect(history.length).toBeGreaterThan(0);
    expect(history.every((event) => event.complete === false)).toBe(true);
    expect(events(outputs).some((event) => event.type === "usage.request")).toBe(false);
    expect(history.every((event) => Object.keys(event).sort().join(",") === "complete,type")).toBe(
      true,
    );
  });
  it("clears active usage state after prompt throws and allows idle refresh and the next Turn", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-failed-usage-"));
    directories.push(home);
    const { adapter, transports } = fixture({ environment: { HOME: home, USERPROFILE: home } });
    adapter.options.createTransport = (options) => {
      const transport = new FakeTransport(options);
      transports.push(transport);
      transport.prompt.mockRejectedValueOnce(new Error("prompt failed"));
      return transport;
    };
    const { session, outputs } = await sessionOf(await adapter.open({ kind: "create", cwd: home }));
    await session.execute({
      type: "turn.start",
      turnId: turnId("throws"),
      input: [{ type: "text", text: "hello" }],
    });
    await completed(outputs, "throws");
    await session.refreshUsage?.();
    expect(
      events(outputs)
        .filter((event) => event.type === "usage.history")
        .at(-1),
    ).toMatchObject({ complete: true });
    const next = await start(session, transports, "after-throw");
    next.result.resolve({ stopReason: "end_turn" });
    await completed(outputs, "after-throw");
    await session.refreshUsage?.();
    expect(
      events(outputs)
        .filter((event) => event.type === "usage.history")
        .at(-1),
    ).toMatchObject({ complete: true });
  });
  it("does not let usage observation failure turn a successful prompt into failure", async () => {
    vi.spyOn(
      AntigravitySessionUsageTracker.prototype,
      "collectNewTranscriptRequests",
    ).mockRejectedValueOnce(new Error("unreadable transcript"));
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs);
    expect(events(outputs).find((event) => event.type === "turn.completed")).toMatchObject({
      outcome: { status: "succeeded" },
    });
    expect(events(outputs)).toContainEqual({ type: "usage.history", complete: false });
  });
  it("closes in-flight initialization without opening a native conversation", async () => {
    const gate = deferred<InitializeResponse>();
    let transport: FakeTransport | undefined;
    const adapter = new AntigravityAdapter({
      authSlotsDir: ISOLATED_TEST_AUTH_SLOTS_DIR,
      authDependencies: ISOLATED_TEST_AUTH_DEPENDENCIES,
      createTransport: (options) => {
        transport = new FakeTransport(options);
        transport.initialize.mockReturnValue(gate.promise);
        return transport;
      },
    });
    adapters.push(adapter);
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    await session.execute({
      type: "turn.start",
      turnId: turnId("t1"),
      input: [{ type: "text", text: "hello" }],
    });
    await vi.waitFor(() => expect(transport).toBeDefined());
    await session.close();
    gate.resolve({ protocolVersion: 1, agentCapabilities: {} });
    await completed(outputs);
    expect(required(transport).openSession).not.toHaveBeenCalled();
    expect(required(transport).prompt).not.toHaveBeenCalled();
  });
  it("retries a failed close rather than permanently caching its rejection", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    transport.close.mockRejectedValueOnce(new Error("close failed"));
    await expect(session.close()).rejects.toThrow("close failed");
    await session.close();
    await session.close();
    expect(transport.close).toHaveBeenCalledTimes(2);
    await completed(outputs);
    expect(events(outputs).filter((event) => event.type === "turn.completed")).toHaveLength(1);
  });
  it("locks the idle source while native history derivation is awaiting I/O", async () => {
    const gate = deferred<Awaited<ReturnType<typeof nativeFork.forkAntigravitySession>>>();
    const derive = vi.spyOn(nativeFork, "forkAntigravitySession").mockReturnValue(gate.promise);
    const { adapter, transports } = fixture();
    const nativeRef = ref();
    const { session } = await sessionOf(
      await adapter.open({ kind: "resume", nativeRef, cwd: process.cwd() }),
    );
    const forked = adapter.open({
      kind: "fork",
      sourceRef: nativeRef,
      checkpoint: { ...nativeRef, checkpointId: "turn-0" },
      cwd: process.cwd(),
    });
    await vi.waitFor(() => expect(derive).toHaveBeenCalledOnce());
    expect(
      await session.execute({
        type: "turn.start",
        turnId: turnId("blocked"),
        input: [{ type: "text", text: "next" }],
      }),
    ).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    gate.resolve({
      ok: false,
      error: { code: "nativeFailure", message: "derivation failed", retryable: false },
    });
    await forked;
    await start(session, transports);
  });
  it("forks a committed prefix without holding up the running or next source Turn", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-live-fork-"));
    directories.push(home);
    const resume = deferred<undefined>();
    const { adapter, transports } = fixture(
      { environment: { HOME: home, USERPROFILE: home } },
      (transport, index) => {
        if (index === 1) {
          const open = required(transport.openSession.getMockImplementation());
          transport.openSession.mockImplementation(async (input) => {
            await resume.promise;
            return open(input);
          });
        }
      },
    );
    const nativeRef = ref();
    const db = await createNativeHistoryDatabase(home, nativeRef.nativeSessionId);
    db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);`);
    db.prepare("INSERT INTO trajectory_meta VALUES (?, ?)").run(
      randomUUID(),
      nativeRef.nativeSessionId,
    );
    try {
      const source = await sessionOf(await adapter.open({ kind: "resume", cwd: home, nativeRef }));
      const transport = await start(source.session, transports);
      userStep(db, 0, "early input");
      answerStep(db, 1, "early answer");
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(source.outputs);
      const terminal = events(source.outputs).find((event) => event.type === "turn.completed");
      assert(terminal?.outcome.checkpoint);
      const request = {
        kind: "fork" as const,
        cwd: home,
        sourceRef: nativeRef,
        checkpoint: terminal.outcome.checkpoint,
      };
      transport.result = deferred();
      await start(source.session, transports, "t2");
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
      const busy = { ok: false, error: { code: "sessionBusy", retryable: true } };
      expect(await adapter.open(request)).toMatchObject({
        ...busy,
        error: { ...busy.error, message: expect.stringContaining("no committed user input") },
      });
      // A committed wake between these prompts is outside the earlier user checkpoint.
      systemStep(db, 2, "wake-between-prompts");
      answerStep(db, 3, "timer expired", "wake-between-prompts");
      userStep(db, 4, "source-only input");
      expect(
        await adapter.open({
          ...request,
          checkpoint: { ...request.checkpoint, checkpointId: "turn-1" },
        }),
      ).toMatchObject(busy);
      expect(
        await adapter.open({ kind: "rollbackLastTurn", cwd: home, sourceRef: nativeRef }),
      ).toMatchObject(busy);

      const forked = adapter.open(request);
      await vi.waitFor(() => expect(transports).toHaveLength(2), { timeout: 10_000 });
      expect(transport.cancel).not.toHaveBeenCalled();
      answerStep(db, 5, "source-only answer");
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(source.outputs, "t2");
      transport.result = deferred();
      await start(source.session, [transport], "t3");
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(3));
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(source.outputs, "t3");
      resume.resolve(undefined);

      const branch = await sessionOf(await forked);
      const derivedId = required(branch.session.initialState.nativeRef).nativeSessionId;
      expect(derivedId).not.toBe(nativeRef.nativeSessionId);
      const inputs = async (session: HarnessSession) => {
        const snapshot = await session.readSnapshot();
        assert(snapshot.ok);
        return snapshot.value.turns.map((turn) => turn.input);
      };
      expect(await inputs(branch.session)).toEqual([[{ type: "text", text: "early input" }]]);
      const branchTransport = await start(branch.session, transports, "branch");
      const derivedDb = new DatabaseSync(nativeFork.nativeConversationDbPath(derivedId, home));
      try {
        userStep(derivedDb, 2, "branch-only input");
        answerStep(derivedDb, 3, "branch-only answer");
      } finally {
        derivedDb.close();
      }
      branchTransport.result.resolve({ stopReason: "end_turn" });
      await completed(branch.outputs, "branch");
      expect(await inputs(branch.session)).toEqual([
        [{ type: "text", text: "early input" }],
        [{ type: "text", text: "branch-only input" }],
      ]);
      expect(await inputs(source.session)).toEqual([
        [{ type: "text", text: "early input" }],
        [],
        [{ type: "text", text: "source-only input" }],
      ]);
    } finally {
      resume.resolve(undefined);
      db.close();
    }
  });
  it("forks earlier persisted turns on a resumed session while a newer turn or subagent runs", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-live-fork-resumed-"));
    directories.push(home);
    const activePrompt = deferred<AntigravityPromptResult>();
    const { adapter, transports } = fixture(
      { environment: { HOME: home, USERPROFILE: home } },
      (transport, index) => {
        if (index === 0) transport.result = activePrompt;
      },
    );
    const nativeRef = ref();
    const db = await createNativeHistoryDatabase(home, nativeRef.nativeSessionId);
    db.exec(`PRAGMA journal_mode = WAL;
      ALTER TABLE steps ADD COLUMN metadata BLOB;
      CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);`);
    db.prepare("INSERT INTO trajectory_meta VALUES (?, ?)").run(
      randomUUID(),
      nativeRef.nativeSessionId,
    );
    userStep(db, 0, "turn 0");
    answerStep(db, 1, "answer 0");
    userStep(db, 2, "turn 1");
    answerStep(db, 3, "answer 1");
    const subActive = randomUUID();
    const summaryPath = path.join(home, ".gemini", "antigravity-cli", "conversation_summaries.db");
    const summaries = new DatabaseSync(summaryPath);
    summaries.exec(
      "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, status TEXT, step_count INTEGER, last_user_input_time TEXT, raw_summary BLOB, last_user_input_step_index INTEGER, last_modified_time TEXT, not_fully_idle INTEGER, killed INTEGER, parent_conversation_id TEXT)",
    );
    summaries
      .prepare(
        "INSERT INTO conversation_summaries VALUES (?, 'CASCADE_RUN_STATUS_RUNNING', 4, '2026-01-01T00:00:00Z', ?, 2, '2026-01-01T00:00:00Z', 1, 0, NULL)",
      )
      .run(nativeRef.nativeSessionId, Buffer.from("main"));
    try {
      const source = await sessionOf(await adapter.open({ kind: "resume", cwd: home, nativeRef }));
      const transport = await start(source.session, transports);
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(1));

      // Before turn-2's userStep commits, turn-0 already has cutoff=2 (turn-1) so it forks immediately.
      const forkedEarly = await adapter.open({
        kind: "fork",
        cwd: home,
        sourceRef: nativeRef,
        checkpoint: { ...nativeRef, checkpointId: "turn-0" },
      });
      expect(forkedEarly).toMatchObject({ ok: true });
      if (forkedEarly.ok) await forkedEarly.value.close();

      // Commit turn-2 and spawn a running subagent owned by turn-2.
      userStep(db, 4, "turn 2 active");
      answerStep(db, 5, `spawned ${subActive}`);
      summaries
        .prepare(
          "INSERT INTO conversation_summaries VALUES (?, 'CASCADE_RUN_STATUS_RUNNING', 1, '2026-01-01T00:00:00Z', ?, 0, '2026-01-01T00:00:00Z', 1, 0, ?)",
        )
        .run(subActive, Buffer.from("sub"), nativeRef.nativeSessionId);
      const forkedPrev = await adapter.open({
        kind: "fork",
        cwd: home,
        sourceRef: nativeRef,
        checkpoint: { ...nativeRef, checkpointId: "turn-1" },
      });
      expect(forkedPrev.ok).toBe(true);
      if (forkedPrev.ok) {
        const snap = await forkedPrev.value.readSnapshot();
        assert(snap.ok);
        expect(snap.value.turns.map((turn) => turn.input)).toEqual([
          [{ type: "text", text: "turn 0" }],
          [{ type: "text", text: "turn 1" }],
        ]);
        await forkedPrev.value.close();
      }
      activePrompt.resolve({ stopReason: "end_turn" });
      await completed(source.outputs);
    } finally {
      summaries.close();
      db.close();
    }
  });
  it("forks earlier persisted turns on an idle session while background work is active", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-live-fork-wake-idle-"));
    directories.push(home);
    const { adapter, transports } = fixture({ environment: { HOME: home, USERPROFILE: home } });
    const nativeRef = ref();
    const db = await createNativeHistoryDatabase(home, nativeRef.nativeSessionId);
    db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);`);
    db.prepare("INSERT INTO trajectory_meta VALUES (?, ?)").run(
      randomUUID(),
      nativeRef.nativeSessionId,
    );
    userStep(db, 0, "idle turn 0");
    answerStep(db, 1, "idle answer 0");
    systemStep(db, 2, "wake-bg", "task_notification");
    answerStep(db, 3, "wake bg answer", "wake-bg");
    try {
      const source = await sessionOf(await adapter.open({ kind: "resume", cwd: home, nativeRef }));
      const transport = await start(source.session, transports);
      userStep(db, 4, "settled turn");
      answerStep(db, 5, "settled answer");
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(source.outputs);
      const spy = vi.spyOn(source.session, "hasBackgroundWork").mockReturnValue(true);
      try {
        const forked = await adapter.open({
          kind: "fork",
          cwd: home,
          sourceRef: nativeRef,
          checkpoint: { ...nativeRef, checkpointId: "turn-0" },
        });
        expect(forked).toMatchObject({ ok: true });
        if (forked.ok) await forked.value.close();
        const forkedWake = await adapter.open({
          kind: "fork",
          cwd: home,
          sourceRef: nativeRef,
          checkpoint: { ...nativeRef, checkpointId: "wake-2" },
        });
        expect(forkedWake).toMatchObject({ ok: true });
        if (forkedWake.ok) await forkedWake.value.close();
      } finally {
        spy.mockRestore();
      }
    } finally {
      db.close();
    }
  });
  it.each(["retry", "trailing"])(
    "collects a late transcript via %s and attributes cross-Turn timing",
    async (mode) => {
      const home = await mkdtemp(path.join(os.tmpdir(), "agy-native-metering-"));
      directories.push(home);
      const { adapter, transports } = fixture({ environment: { HOME: home, USERPROFILE: home } });
      const { session, outputs } = await sessionOf(
        await adapter.open({ kind: "create", cwd: home }),
      );
      const transport = await start(session, transports);
      const sessionId = required(transport.sessionId);
      const created = Date.now();
      const metadata = [
        {
          step: 1,
          input: 13035,
          cached: 0,
          output: 146,
          thought: 107,
          created,
          started: created + 1,
          completed: created + 3,
        },
      ];
      const database = new DatabaseSync(await writeNativeTimingDatabase(home, metadata, sessionId));
      try {
        database.exec("DELETE FROM gen_metadata");
      } finally {
        database.close();
      }
      const log = path.join(
        home,
        ".gemini/antigravity-cli/brain",
        sessionId,
        ".system_generated/logs/transcript.jsonl",
      );
      await mkdir(path.dirname(log), { recursive: true });
      const notice = () =>
        required(transport.handler).onEvent({ type: "usage.context", used: 13181, size: 1048576 });
      const commitTranscript = () =>
        writeFile(
          log,
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            status: "DONE",
            step_index: 1,
            model: "gemini-4-carbon-medium",
            input_tokens: 13035,
            cache_read_tokens: 0,
            output_tokens: 146,
          }) + "\n",
        );
      const expectRequest = () =>
        expect(events(outputs).filter((event) => event.type === "usage.request")).toMatchObject([
          { request: { outputTokens: 146, cacheWriteInputTokens: 0, reasoningOutputTokens: 107 } },
        ]);
      if (mode === "retry") {
        const historyCount = () =>
          events(outputs).filter((event) => event.type === "usage.history").length;
        const before = historyCount();
        notice();
        await vi.waitFor(() => expect(historyCount()).toBeGreaterThan(before));
        expect(events(outputs).filter((event) => event.type === "usage.request")).toEqual([]);
        await commitTranscript();
        await vi.waitFor(expectRequest);
      } else {
        // Hold the first filesystem read at EOF so the next scan is the only one that sees the commit.
        await writeFile(log, "");
        const eof = deferred<undefined>();
        const release = deferred<undefined>();
        const { createReadStream, read, open, close } = await vi.importActual<typeof fs>("node:fs");
        vi.mocked(fs.createReadStream).mockImplementationOnce((file, options) =>
          createReadStream(file, {
            ...(typeof options === "string" ? { encoding: options } : options),
            fs: {
              open,
              close,
              read: (fd, buffer, offset, length, position, callback) => {
                read(fd, buffer, offset, length, position, (error, bytesRead, data) => {
                  eof.resolve(undefined);
                  void release.promise.then(() => callback(error, bytesRead, data));
                });
              },
            },
          }),
        );
        const work = session.refreshUsage?.();
        await eof.promise;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          await commitTranscript();
          notice();
          notice();
          release.resolve(undefined);
          await work;
          await setImmediate();
          expectRequest();
        } finally {
          release.resolve(undefined);
          await vi.runAllTimersAsync();
          vi.useRealTimers();
        }
      }
      expect(events(outputs).filter((event) => event.type === "usage.request.timing")).toEqual([]);
      await vi.waitFor(() =>
        expect(
          events(outputs)
            .filter((event) => event.type === "usage.history")
            .at(-1),
        ).toEqual({ type: "usage.history", complete: true }),
      );
      expect(events(outputs).some((event) => event.type === "turn.completed")).toBe(false);
      transport.result.resolve({
        stopReason: "end_turn",
        usage: {
          inputTokens: 13035,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          outputTokens: 146,
          thoughtTokens: 107,
          totalTokens: 13181,
        },
      });
      await completed(outputs);
      expect(events(outputs).filter((event) => event.type === "usage.request.timing")).toEqual([]);
      delete transport.handler;
      transport.result = deferred<AntigravityPromptResult>();
      await start(session, transports, "t2");
      await writeNativeTimingDatabase(home, metadata, sessionId);
      notice();
      await vi.waitFor(() =>
        expect(events(outputs).filter((event) => event.type === "usage.request.timing")).toEqual([
          {
            type: "usage.request.timing",
            turnId: "t1",
            timing: {
              requestId: "step:1",
              requestStartedAtMs: created,
              timeToFirstOutputMs: 1,
              output: { outputTokens: 39, startedAtMs: created + 1, completedAtMs: created + 3 },
            },
          },
        ]),
      );
      expect(events(outputs).filter((event) => event.type === "usage.request")).toHaveLength(1);
      expect(
        events(outputs)
          .filter((event) => event.type === "usage.history")
          .at(-1),
      ).toEqual({ type: "usage.history", complete: true });
    },
  );

  it("streams ordered text/reasoning, usage and stable Turn identity", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-stream-turn-"));
    directories.push(home);
    const { adapter, transports } = fixture({ environment: { HOME: home, USERPROFILE: home } });
    const { session, outputs } = await sessionOf(await adapter.open({ kind: "create", cwd: home }));
    const transport = await start(session, transports);
    const db = await createNativeHistoryDatabase(home, required(transport.sessionId));
    try {
      userStep(db, 0, "hello", "prompt");
      answerStep(db, 1, "hello", "prompt");
    } finally {
      db.close();
    }
    const handler = required(transport.handler);
    handler.onEvent({ type: "agent.thought", text: "reason" });
    handler.onEvent({ type: "agent.text", text: "hel" });
    handler.onEvent({ type: "agent.text", text: "lo" });
    handler.onEvent({ type: "usage.context", used: 10, size: 100 });
    transport.result.resolve({
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 2 },
    });
    await completed(outputs);
    const stream = events(outputs);
    expect(
      stream.filter((event) => event.type === "item.completed").map((event) => event.snapshot.item),
    ).toMatchObject([
      { type: "reasoning", text: "reason" },
      { type: "agentMessage", text: "hello" },
    ]);
    expect(stream.find((event) => event.type === "turn.completed")).toMatchObject({
      nativeTurnRef: { nativeTurnKey: "turn-0" },
      outcome: { status: "succeeded", checkpoint: { checkpointId: "turn-0" } },
    });
    expect(stream).toContainEqual({
      type: "session.usage.changed",
      usage: { contextUsagePercent: 10, contextUsedTokens: 10, contextWindowTokens: 100 },
    });
    expect(stream).toContainEqual(
      expect.objectContaining({
        type: "session.usage.changed",
        observedForTurnId: "t1",
        usage: expect.objectContaining({
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 12,
          contextUsedTokens: 10,
          contextWindowTokens: 100,
        }),
      }),
    );
    const terminal = stream.find((event) => event.type === "turn.completed");
    expect(nativeTurnRefSchema.safeParse(terminal?.nativeTurnRef).success).toBe(true);
    expect(stream.filter((event) => event.type === "turn.started")).toHaveLength(1);
  });
  it("rejects busy/empty turns and foreign cancellation without extra lifecycle events", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    expect(
      await session.execute({ type: "turn.start", turnId: turnId("empty"), input: [] }),
    ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    const transport = await start(session, transports);
    expect(
      await session.execute({
        type: "turn.start",
        turnId: turnId("second"),
        input: [{ type: "text", text: "next" }],
      }),
    ).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(await session.execute({ type: "turn.cancel", turnId: turnId("other") })).toMatchObject({
      ok: false,
      error: { code: "invalidRequest" },
    });
    expect(transport.cancel).not.toHaveBeenCalled();
    expect(events(outputs).filter((event) => event.type === "turn.started")).toHaveLength(1);
  });
  it("waits for cancellation terminal confirmation and isolates late callbacks from the next Turn", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    const oldHandler = required(transport.handler);
    await session.execute({ type: "turn.cancel", turnId: turnId("t1") });
    expect(events(outputs).filter((event) => event.type === "turn.completed")).toHaveLength(0);
    transport.result.resolve({ stopReason: "cancelled" });
    await completed(outputs);
    transport.result = deferred();
    await start(session, transports, "t2");
    await vi.waitFor(() => expect(transport.handler).not.toBe(oldHandler));
    oldHandler.onEvent({ type: "agent.text", text: "late" });
    required(transport.handler).onEvent({ type: "agent.text", text: "new" });
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs, "t2");
    expect(
      events(outputs)
        .filter((event) => event.type === "item.completed")
        .map((event) => event.snapshot.item),
    ).toMatchObject([{ text: "new" }]);
  });
  it("respawns agy acp before the next Turn when the Keyring account changed outside CodexHost", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-account-switch-"));
    directories.push(home);
    const tokenFile = path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    await mkdir(path.dirname(tokenFile), { recursive: true });
    const login = (email: string) =>
      writeFile(tokenFile, JSON.stringify({ id_token_email: email, refresh_token: email }));
    await login("old@example.com");
    const { adapter, transports } = fixture({
      environment: { HOME: home, USERPROFILE: home },
      authDependencies: {
        storage: { platform: "linux", homeDirectory: home, isWsl: async () => true },
      },
    });
    const { session, outputs } = await sessionOf(await adapter.open({ kind: "create", cwd: home }));
    const first = await start(session, transports);
    first.result.resolve({ stopReason: "end_turn" });
    await completed(outputs);
    first.result = deferred();
    await start(session, transports, "t2");
    first.result.resolve({ stopReason: "end_turn" });
    await completed(outputs, "t2");
    expect(transports).toHaveLength(1);
    const nativeSessionId = first.sessionId;

    await login("new@example.com");
    await start(session, transports, "t3");
    await vi.waitFor(() => expect(transports[1]?.handler).toBeDefined());
    const second = required(transports[1]);
    expect(transports).toHaveLength(2);
    expect(first.isClosed).toBe(true);
    expect(second.openSession).toHaveBeenCalledWith({
      kind: "resume",
      sessionId: nativeSessionId,
      cwd: home,
    });
    second.result.resolve({ stopReason: "end_turn" });
    await completed(outputs, "t3");
  });
  it("routes a detached tool update after cancelling its successor Turn", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    transport.handler?.onEvent({
      type: "tool.call",
      toolCallId: "background-tool",
      name: "run_command",
      kind: "execute",
      args: { command: "sleep 1" },
      status: "in_progress",
    });
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs);
    expect(session.hasBackgroundWork?.()).toBe(true);

    transport.result = deferred();
    const nextTransport = await start(session, transports, "t2");
    await session.execute({ type: "turn.cancel", turnId: turnId("t2") });
    nextTransport.handler?.onEvent({
      type: "tool.update",
      toolCallId: "background-tool",
      status: "completed",
      rawOutput: "done",
    });
    await vi.waitFor(() => expect(session.hasBackgroundWork?.()).toBe(false));
    nextTransport.result.resolve({ stopReason: "cancelled" });
    await completed(outputs, "t2");
    expect(events(outputs)).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        turnId: "t1",
        snapshot: expect.objectContaining({ outcome: { status: "succeeded" } }),
      }),
    );
  });
  it("does not split an active agentMessage or reasoning on same-Turn in-place tool.update", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    transport.handler?.onEvent({
      type: "tool.call",
      toolCallId: "bg-cmd",
      name: "run_command",
      kind: "execute",
      args: { command: "sleep 1" },
      status: "pending",
    });
    transport.handler?.onEvent({ type: "agent.thought", text: "Checking " });
    transport.handler?.onEvent({
      type: "tool.update",
      toolCallId: "bg-cmd",
      status: "in_progress",
      rawOutput: "step 1\n",
    });
    transport.handler?.onEvent({ type: "agent.thought", text: "table." });
    transport.handler?.onEvent({
      type: "agent.text",
      text: "| Col A | Col B |\n| --- | --- |\n",
    });
    transport.handler?.onEvent({
      type: "tool.update",
      toolCallId: "bg-cmd",
      status: "completed",
      rawOutput: "step 1\ndone\n",
    });
    // A duplicate terminal update must not split the active reply either.
    transport.handler?.onEvent({
      type: "tool.update",
      toolCallId: "bg-cmd",
      status: "completed",
      rawOutput: "step 1\ndone\n",
    });
    transport.handler?.onEvent({ type: "agent.text", text: "| 1 | 2 |\n" });
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs);

    const completedItems = events(outputs)
      .filter((event) => event.type === "item.completed")
      .map((event) => event.snapshot);
    expect(
      completedItems.filter(({ item }) => item.type === "agentMessage").map(({ item }) => item),
    ).toMatchObject([
      { type: "agentMessage", text: "| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n" },
    ]);
    expect(
      completedItems.filter(({ item }) => item.type === "reasoning").map(({ item }) => item),
    ).toMatchObject([{ type: "reasoning", text: "Checking table." }]);
    expect(completedItems.filter(({ item }) => item.type === "commandExecution")).toMatchObject([
      {
        item: { type: "commandExecution", exitCode: 0, output: "step 1\ndone\n" },
        outcome: { status: "succeeded" },
      },
    ]);
  });
  it("still splits active agentMessage on a new tool.call, unknown tool.update, or first derived fileChange", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    transport.handler?.onEvent({
      type: "tool.call",
      toolCallId: "edit-1",
      name: "edit_file",
      status: "in_progress",
    });
    transport.handler?.onEvent({ type: "agent.text", text: "Before diff." });
    transport.handler?.onEvent({
      type: "tool.update",
      toolCallId: "edit-1",
      status: "in_progress",
      content: [{ type: "diff", path: "a.ts", oldText: "a\n", newText: "b\n" }],
    });
    transport.handler?.onEvent({ type: "agent.text", text: "After diff" });
    transport.handler?.onEvent({
      type: "tool.update",
      toolCallId: "edit-1",
      status: "completed",
      content: [{ type: "diff", path: "a.ts", oldText: "a\n", newText: "c\n" }],
    });
    transport.handler?.onEvent({ type: "agent.text", text: " intact." });
    transport.handler?.onEvent({
      type: "tool.update",
      toolCallId: "unknown-tool",
      name: "view_file",
      status: "completed",
      rawOutput: "ok",
    });
    transport.handler?.onEvent({ type: "agent.text", text: "After unknown." });
    transport.handler?.onEvent({
      type: "tool.call",
      toolCallId: "fresh-call",
      name: "view_file",
      status: "completed",
    });
    transport.handler?.onEvent({ type: "agent.text", text: "After new call." });
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs);

    const agentMessages = events(outputs)
      .filter(
        (event): event is Extract<typeof event, { type: "item.completed" }> =>
          event.type === "item.completed" && event.snapshot.item.type === "agentMessage",
      )
      .map((event) => (event.snapshot.item as { text: string }).text);
    expect(agentMessages).toEqual([
      "Before diff.",
      "After diff intact.",
      "After unknown.",
      "After new call.",
    ]);
  });
  it("does not complete a cancelled current Turn from a session-level tool update", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    transport.handler?.onEvent({
      type: "tool.call",
      toolCallId: "cancelled-tool",
      name: "run_command",
      kind: "execute",
      args: { command: "sleep 1" },
      status: "in_progress",
    });
    await session.execute({ type: "turn.cancel", turnId: turnId("t1") });
    transport.eventHandler?.({
      type: "tool.update",
      toolCallId: "cancelled-tool",
      status: "completed",
      rawOutput: "late success",
    });
    await vi.waitFor(() =>
      expect(
        events(outputs).some(
          (event) =>
            event.type === "item.completed" &&
            event.turnId === "t1" &&
            event.snapshot.item.type === "commandExecution" &&
            event.snapshot.outcome.status === "succeeded",
        ),
      ).toBe(false),
    );
    transport.result.resolve({ stopReason: "cancelled" });
    await completed(outputs);
    await vi.waitFor(() =>
      expect(
        events(outputs).some(
          (event) =>
            event.type === "item.completed" &&
            event.turnId === "t1" &&
            event.snapshot.outcome.status === "cancelled",
        ),
      ).toBe(true),
    );
  });
  it("waits for config confirmation before publishing the effective selection", async () => {
    const { adapter, transports } = fixture();
    const { session } = await sessionOf(await adapter.open({ kind: "create", cwd: process.cwd() }));
    const transport = await start(session, transports);
    const gate = deferred<AntigravityAcpConfigOption[]>();
    transport.setConfigOption.mockReturnValueOnce(gate.promise);
    const selected = session.execute({ type: "model.select", model: model("claude") });
    await vi.waitFor(() => expect(transport.setConfigOption).toHaveBeenCalled());
    expect(session.initialState.effectiveModel).toEqual(model("gemini"));
    gate.resolve(
      config().map((entry) =>
        entry.id === "model" ? { ...entry, currentValue: "claude" } : entry,
      ),
    );
    expect((await selected).ok).toBe(true);
    expect(session.initialState.effectiveModel).toEqual(model("claude"));
  });
  it("selects Model and Thinking during a Turn only after native confirmation", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    expect((await session.execute({ type: "model.select", model: model("claude") })).ok).toBe(true);
    expect(
      (await session.execute({ type: "thinking.select", thinkingOptionId: thinking("high") })).ok,
    ).toBe(true);
    expect(session.initialState).toMatchObject({
      effectiveModel: model("claude"),
      effectiveThinkingOptionId: "high",
    });
    transport.setConfigOption.mockRejectedValueOnce(
      new AntigravityTransportError("unavailable", "failed"),
    );
    expect((await session.execute({ type: "model.select", model: model("gemini") })).ok).toBe(
      false,
    );
    expect(session.initialState.effectiveModel).toEqual(model("claude"));
    expect(events(outputs).some((event) => event.type === "session.state.changed")).toBe(true);
  });
  it("switches away from a retired resume Model when opening a cold Session", async () => {
    const { adapter, transports } = fixture();
    const nativeRef = ref();
    const { session, outputs } = await sessionOf(
      await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef,
        model: model("gemini-4-carbon"),
        thinkingOptionId: thinking("xhigh"),
        permissionModeId: mode("dangerously-skip-permissions"),
      }),
    );
    expect(transports).toHaveLength(0);
    expect(
      await session.execute({ type: "model.select", model: model("still-retired") }),
    ).toMatchObject({
      ok: false,
      error: { code: "unsupported", message: expect.stringContaining("still-retired") },
    });
    expect(transports).toHaveLength(1);
    expect(transports[0]?.close).toHaveBeenCalledTimes(1);

    expect(await session.execute({ type: "model.select", model: model("claude") })).toEqual({
      ok: true,
      value: { completed: true },
    });
    expect(transports).toHaveLength(2);
    expect(transports[1]?.skipPermissions).toBe(true);
    expect(transports[1]?.setConfigOption.mock.calls).toEqual([["model", "claude"]]);
    expect(session.initialState).toMatchObject({
      effectiveModel: model("claude"),
      effectiveThinkingOptionId: "low",
      effectivePermissionModeId: "dangerously-skip-permissions",
    });
    expect(events(outputs).filter((event) => event.type === "session.state.changed")).toEqual([
      expect.objectContaining({
        type: "session.state.changed",
        state: expect.objectContaining({
          effectiveModel: model("claude"),
          effectiveThinkingOptionId: "low",
          effectivePermissionModeId: "dangerously-skip-permissions",
        }),
      }),
    ]);
  });
  it.each([
    {
      label: "omitted model configOption",
      kind: "create" as const,
      configOptions: [] as AntigravityAcpConfigOption[],
      availableModels: [] as AntigravityAcpAvailableModel[],
    },
    {
      label: "empty model options and availableModels",
      kind: "create" as const,
      configOptions: [
        { id: "model", category: "model", name: "Model", currentValue: "", options: [] },
      ] satisfies AntigravityAcpConfigOption[],
      availableModels: [] as AntigravityAcpAvailableModel[],
    },
    {
      label: "empty model options with non-empty availableModels",
      kind: "create" as const,
      configOptions: [
        { id: "model", category: "model", name: "Model", currentValue: "", options: [] },
      ] satisfies AntigravityAcpConfigOption[],
      availableModels: [
        { modelId: "claude", name: "Claude" },
      ] satisfies AntigravityAcpAvailableModel[],
    },
    {
      label: "resume (session/load) with omitted model configOption",
      kind: "resume" as const,
      configOptions: [] as AntigravityAcpConfigOption[],
      availableModels: [] as AntigravityAcpAvailableModel[],
    },
  ])(
    "retries cold open once when the first attempt has $label, then selects the target Model",
    async ({ kind, configOptions, availableModels }) => {
      const { adapter, transports } = fixture(
        { emptyModelCatalogRetryDelayMs: 0 },
        (transport, index) => {
          if (index === 0) {
            transport.config = configOptions;
            transport.availableModels = availableModels;
          }
        },
      );
      const nativeRef = kind === "resume" ? ref() : undefined;
      const { session, outputs } = await sessionOf(
        await adapter.open(
          nativeRef
            ? {
                kind: "resume",
                cwd: process.cwd(),
                nativeRef,
                model: model("claude"),
              }
            : {
                kind: "create",
                cwd: process.cwd(),
                model: model("claude"),
              },
        ),
      );
      const transport = await start(session, transports);
      expect(transports).toHaveLength(2);
      expect(transports[0]?.close).toHaveBeenCalledTimes(1);
      expect(transports[0]?.setConfigOption).not.toHaveBeenCalled();
      if (nativeRef) {
        expect(transports[0]?.openSession).toHaveBeenCalledWith(
          expect.objectContaining({ kind: "resume", sessionId: nativeRef.nativeSessionId }),
        );
        expect(transports[1]?.openSession).toHaveBeenCalledWith(
          expect.objectContaining({ kind: "resume", sessionId: nativeRef.nativeSessionId }),
        );
      }
      expect(transport).toBe(transports[1]);
      expect(transport.setConfigOption).toHaveBeenCalledWith("model", "claude");
      expect(session.initialState.effectiveModel).toEqual(model("claude"));
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);
    },
  );
  it.each([
    {
      label: "omitted model configOptions",
      configOptions: [] as AntigravityAcpConfigOption[],
      availableModels: [] as AntigravityAcpAvailableModel[],
    },
    {
      label: "empty model options with non-empty availableModels",
      configOptions: [
        { id: "model", category: "model", name: "Model", currentValue: "", options: [] },
      ] satisfies AntigravityAcpConfigOption[],
      availableModels: [
        { modelId: "claude", name: "Claude" },
      ] satisfies AntigravityAcpAvailableModel[],
    },
  ])(
    "reports retryable unavailable without corrupting session state when two cold starts return $label",
    async ({ configOptions, availableModels }) => {
      const { adapter, transports } = fixture(
        { emptyModelCatalogRetryDelayMs: 0 },
        (transport, index) => {
          if (index < 2) {
            transport.config = configOptions;
            transport.availableModels = availableModels;
          }
        },
      );
      const { session, outputs } = await sessionOf(
        await adapter.open({
          kind: "create",
          cwd: process.cwd(),
          model: model("claude"),
        }),
      );
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t1"),
          input: [{ type: "text", text: "hello" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t1" } });
      await completed(outputs, "t1");
      expect(transports).toHaveLength(2);
      expect(transports[0]?.close).toHaveBeenCalledTimes(1);
      expect(transports[1]?.close).toHaveBeenCalledTimes(1);
      const completedEvent = events(outputs).find(
        (event) => event.type === "turn.completed" && event.turnId === "t1",
      );
      expect(completedEvent).toMatchObject({
        type: "turn.completed",
        turnId: "t1",
        outcome: {
          status: "failed",
          error: {
            code: "unavailable",
            retryable: true,
          },
        },
      });
      if (completedEvent?.type === "turn.completed" && completedEvent.outcome.status === "failed") {
        expect(completedEvent.outcome.error.message).not.toContain("does not offer model=");
      }
      expect(session.initialState.nativeRef).toBeUndefined();
      expect(session.initialState.effectiveModel).toBeUndefined();
      expect((session as AntigravitySession).failedStartupReleased).toBe(true);

      // Subsequent send cold-starts cleanly without leaking the broken attempts.
      const recovered = await start(session, transports, "t2");
      expect(transports).toHaveLength(3);
      expect(recovered.setConfigOption).toHaveBeenCalledWith("model", "claude");
      recovered.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t2");
    },
  );
  it("retries and reports unavailable for default sessions without a requested Model when model configOption has empty options", async () => {
    const emptyModelOption: AntigravityAcpConfigOption[] = [
      { id: "model", category: "model", name: "Model", currentValue: "", options: [] },
    ];
    const { adapter: recoverAdapter, transports: recoverTransports } = fixture(
      { emptyModelCatalogRetryDelayMs: 0 },
      (transport, index) => {
        if (index === 0) {
          transport.config = emptyModelOption;
          transport.availableModels = [];
        }
      },
    );
    const { session: recoveredSession, outputs: recoveredOutputs } = await sessionOf(
      await recoverAdapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const recoveredTransport = await start(recoveredSession, recoverTransports);
    expect(recoverTransports).toHaveLength(2);
    expect(recoverTransports[0]?.close).toHaveBeenCalledTimes(1);
    expect(recoveredSession.initialState.effectiveModel).toEqual(model("gemini"));
    recoveredTransport.result.resolve({ stopReason: "end_turn" });
    await completed(recoveredOutputs);

    const { adapter: failAdapter, transports: failTransports } = fixture(
      { emptyModelCatalogRetryDelayMs: 0 },
      (transport, index) => {
        if (index < 2) {
          transport.config = emptyModelOption;
          transport.availableModels = [];
        }
      },
    );
    const { session: failedSession, outputs: failedOutputs } = await sessionOf(
      await failAdapter.open({ kind: "create", cwd: process.cwd() }),
    );
    await failedSession.execute({
      type: "turn.start",
      turnId: turnId("t1"),
      input: [{ type: "text", text: "hello" }],
    });
    await completed(failedOutputs, "t1");
    expect(failTransports).toHaveLength(2);
    expect(failTransports[0]?.close).toHaveBeenCalledTimes(1);
    expect(failTransports[1]?.close).toHaveBeenCalledTimes(1);
    expect(
      events(failedOutputs).find(
        (event) => event.type === "turn.completed" && event.turnId === "t1",
      ),
    ).toMatchObject({
      type: "turn.completed",
      turnId: "t1",
      outcome: {
        status: "failed",
        error: { code: "unavailable", retryable: true },
      },
    });
    expect(failedSession.initialState.nativeRef).toBeUndefined();
  });
  it("keeps throwing unsupported without retrying when a non-empty model catalog excludes the target Model", async () => {
    const { adapter, transports } = fixture({ emptyModelCatalogRetryDelayMs: 0 });
    const { session } = await sessionOf(
      await adapter.open({
        kind: "create",
        cwd: process.cwd(),
        model: model("unknown-model"),
      }),
    );
    expect(
      await session.execute({
        type: "model.select",
        model: model("unknown-model"),
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: "unsupported",
        retryable: false,
        message: "Antigravity does not offer model=unknown-model",
      },
    });
    expect(transports).toHaveLength(1);
    expect(transports[0]?.close).toHaveBeenCalledTimes(1);
  });
  it.each([
    {
      label: "omitted model configOption",
      initialAvailableModels: [] as AntigravityAcpAvailableModel[],
      runtimeConfig: [] as AntigravityAcpConfigOption[],
    },
    {
      label: "empty model options with non-empty availableModels",
      initialAvailableModels: [
        { modelId: "claude", name: "Claude" },
      ] satisfies AntigravityAcpAvailableModel[],
      runtimeConfig: [
        { id: "model", category: "model", name: "Model", currentValue: "gemini", options: [] },
      ] satisfies AntigravityAcpConfigOption[],
    },
  ])(
    "reports retryable unavailable instead of unsupported when runtime model.select sees $label",
    async ({ initialAvailableModels, runtimeConfig }) => {
      const { adapter, transports } = fixture({}, (transport) => {
        transport.availableModels = initialAvailableModels;
        if (runtimeConfig.length === 0) {
          transport.config = [];
        }
      });
      const { session } = await sessionOf(
        await adapter.open({
          kind: "create",
          cwd: process.cwd(),
        }),
      );
      const live = await start(session, transports);
      if (runtimeConfig.length > 0) {
        live.eventHandler?.({ type: "config.update", configOptions: runtimeConfig });
      }
      const result = await session.execute({
        type: "model.select",
        model: model("claude"),
      });
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: "unavailable",
          retryable: true,
        },
      });
      if (!result.ok) {
        expect(result.error.message).not.toContain("does not offer model=");
      }
      live.result.resolve({ stopReason: "end_turn" });
      await session.close();
    },
  );
  it("aborts cold-start retry backoff immediately on session.close() via turn.start without spawning a second transport or emitting failure", async () => {
    const firstClosed = deferred<void>();
    const { adapter, transports } = fixture(
      { emptyModelCatalogRetryDelayMs: 5_000 },
      (transport, index) => {
        transport.config = [];
        transport.availableModels = [];
        if (index === 0) {
          transport.close.mockImplementationOnce(async () => {
            transport.isClosed = true;
            transport.result.resolve({ stopReason: "cancelled" });
            firstClosed.resolve();
          });
        }
      },
    );
    const { session, outputs } = await sessionOf(
      await adapter.open({
        kind: "create",
        cwd: process.cwd(),
        model: model("claude"),
      }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t1"),
          input: [{ type: "text", text: "hello" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t1" } });
      await firstClosed.promise;
      let openingSettled = false;
      const opening = (session as AntigravitySession).initialize().then(() => {
        openingSettled = true;
      });
      await setImmediate();
      expect(openingSettled).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      await session.close();
      await setImmediate();
      expect(openingSettled).toBe(true);
      await opening;
      expect(vi.getTimerCount()).toBe(0);
      expect(transports).toHaveLength(1);
      const completedEvents = events(outputs).filter((event) => event.type === "turn.completed");
      expect(completedEvents).toHaveLength(1);
      expect(completedEvents[0]).toMatchObject({
        type: "turn.completed",
        turnId: "t1",
        outcome: { status: "cancelled" },
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not publish or submit a prompt on the old Model when selection overlaps a successful cold open", async () => {
    const opening = deferred<undefined>();
    const confirmed = deferred<AntigravityAcpConfigOption[]>();
    const { adapter, transports } = fixture({}, (transport) => {
      transport.initialize.mockImplementationOnce(async () => {
        await opening.promise;
        return { protocolVersion: 1, agentCapabilities: {} };
      });
      transport.queuedSessionEvents.push({ type: "config.update", configOptions: config() });
    });
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "resume", cwd: process.cwd(), nativeRef: ref() }),
    );
    expect(
      await session.execute({
        type: "turn.start",
        turnId: turnId("t1"),
        input: [{ type: "text", text: "hello" }],
      }),
    ).toMatchObject({ ok: true });
    const transport = required(transports[0]);
    transport.setConfigOption.mockImplementationOnce(async () => {
      transport.eventHandler?.({ type: "config.update", configOptions: config() });
      return confirmed.promise;
    });
    const selected = session.execute({ type: "model.select", model: model("claude") });
    const states = () => events(outputs).filter((event) => event.type === "session.state.changed");
    opening.resolve(undefined);
    await vi.waitFor(() => expect(transport.setConfigOption).toHaveBeenCalled());
    expect(states()).toEqual([]);
    expect(transport.prompt).not.toHaveBeenCalled();
    confirmed.resolve(
      config().map((entry) =>
        entry.id === "model" ? { ...entry, currentValue: "claude" } : entry,
      ),
    );
    expect(await selected).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalled());
    expect(states()).toMatchObject([{ state: { effectiveModel: model("claude") } }]);
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs);
  });
  it("recovers cold Model selection when an in-flight cold open fails on a retired Model", async () => {
    const gate = deferred<{
      opened: {
        sessionId: string;
        configOptions: AntigravityAcpConfigOption[];
        modes: { currentModeId: string; availableModes: [] };
      };
    }>();
    const { adapter, transports } = fixture();
    const originalCreate = required(adapter.options.createTransport);
    adapter.options.createTransport = (options) => {
      const transport = originalCreate(options) as FakeTransport;
      if (transports.length === 1) {
        transport.openSession.mockImplementationOnce(() => gate.promise);
      }
      return transport;
    };
    const nativeRef = ref();
    const { session } = await sessionOf(
      await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef,
        model: model("gemini-4-carbon"),
        thinkingOptionId: thinking("high"),
      }),
    );
    if (!(session instanceof AntigravitySession)) throw new Error("Expected AntigravitySession");
    const initPromise = session.initialize().catch((error: unknown) => error);
    await vi.waitFor(() => expect(transports[0]?.openSession).toHaveBeenCalledTimes(1));

    const selectPromise = session.execute({ type: "model.select", model: model("claude") });
    gate.resolve({
      opened: {
        sessionId: nativeRef.nativeSessionId,
        configOptions: config(),
        modes: { currentModeId: "default", availableModes: [] },
      },
    });

    expect(await initPromise).toBeInstanceOf(AntigravityTransportError);
    expect(await selectPromise).toEqual({ ok: true, value: { completed: true } });
    expect(transports).toHaveLength(2);
    expect(session.initialState.effectiveModel).toEqual(model("claude"));
  });
  it("ignores an unsupported saved Thinking option when resuming a cold Session", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: ref(),
        model: model("claude"),
        thinkingOptionId: thinking("xhigh"),
      }),
    );
    expect(
      await session.execute({
        type: "permissionMode.select",
        permissionModeId: mode("plan"),
      }),
    ).toEqual({ ok: true, value: { completed: true } });
    expect(transports[0]?.setConfigOption.mock.calls).toEqual([["model", "claude"]]);
    expect(transports[0]?.setMode).toHaveBeenCalledWith("plan");
    expect(session.initialState).toMatchObject({
      effectiveModel: model("claude"),
      effectiveThinkingOptionId: "low",
      effectivePermissionModeId: "plan",
    });
    expect(events(outputs).filter((event) => event.type === "session.state.changed")).toEqual([
      expect.objectContaining({
        type: "session.state.changed",
        state: expect.objectContaining({
          effectiveModel: model("claude"),
          effectiveThinkingOptionId: "low",
          effectivePermissionModeId: "plan",
        }),
      }),
    ]);
  });
  it("publishes final thinking state in a single change on effort-suffixed Model selection", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    await start(session, transports);
    const before = events(outputs).filter((event) => event.type === "session.state.changed").length;
    expect(await session.execute({ type: "model.select", model: model("gemini-high") })).toEqual({
      ok: true,
      value: { completed: true },
    });
    const stateEvents = events(outputs).filter((event) => event.type === "session.state.changed");
    expect(stateEvents).toHaveLength(before + 1);
    expect(stateEvents.at(-1)).toMatchObject({
      type: "session.state.changed",
      state: expect.objectContaining({
        effectiveModel: model("gemini"),
        effectiveThinkingOptionId: "high",
      }),
    });
  });
  it("selects a valid Thinking option on a cold Session with stale unsupported Thinking and serializes concurrent selections", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: ref(),
        model: model("claude"),
        thinkingOptionId: thinking("xhigh"),
      }),
    );
    const [first, second] = await Promise.all([
      session.execute({ type: "model.select", model: model("gemini") }),
      session.execute({ type: "thinking.select", thinkingOptionId: thinking("high") }),
    ]);
    expect(first).toEqual({ ok: true, value: { completed: true } });
    expect(second).toEqual({ ok: true, value: { completed: true } });
    expect(transports).toHaveLength(1);
    expect(session.initialState).toMatchObject({
      effectiveModel: model("gemini"),
      effectiveThinkingOptionId: "high",
    });
    expect(events(outputs).filter((event) => event.type === "session.state.changed")).toHaveLength(
      2,
    );
  });
  it("publishes the opened connected state when a cold Thinking selection rejects", async () => {
    const { adapter } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: ref(),
        model: model("claude"),
        thinkingOptionId: thinking("xhigh"),
      }),
    );
    expect(
      await session.execute({ type: "thinking.select", thinkingOptionId: thinking("xhigh") }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(session.initialState).toMatchObject({
      effectiveModel: model("claude"),
      effectiveThinkingOptionId: "low",
    });
    expect(events(outputs).filter((event) => event.type === "session.state.changed")).toHaveLength(
      1,
    );
  });
  it("defaults a fresh Session to Skip permissions without locking the mode", async () => {
    const { adapter, transports } = fixture();
    const { session } = await sessionOf(await adapter.open({ kind: "create", cwd: process.cwd() }));
    if (!(session instanceof AntigravitySession)) throw new Error("Expected AntigravitySession");
    await session.initialize();
    expect(transports[0]?.skipPermissions).toBe(true);
    expect(session.initialState).toMatchObject({
      effectivePermissionModeId: "dangerously-skip-permissions",
      nativeRef: { locator: { executionPolicy: "default" } },
    });
    const nativeSessionId = session.initialState.nativeRef?.nativeSessionId;

    expect(
      await session.execute({ type: "permissionMode.select", permissionModeId: mode("default") }),
    ).toEqual({ ok: true, value: { completed: true } });
    expect(transports.at(-1)?.skipPermissions).toBe(false);
    expect(session.initialState).toMatchObject({
      effectivePermissionModeId: "default",
      nativeRef: { nativeSessionId, locator: { permissionModeId: "default" } },
    });
  });
  it("creates a Session without skipping approvals for an explicit safe selection", async () => {
    const { adapter, transports } = fixture();
    const { session } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd(), permissionModeId: mode("default") }),
    );
    if (!(session instanceof AntigravitySession)) throw new Error("Expected AntigravitySession");
    await session.initialize();
    expect(transports[0]?.skipPermissions).toBe(false);
    expect(session.initialState.effectivePermissionModeId).toBe("default");
  });
  it.each([undefined, { permissionModeId: "default" }])(
    "resumes without skipping approvals for a legacy or low-permission locator (%j)",
    async (locator) => {
      const { adapter, transports } = fixture();
      const nativeRef = ref(undefined, locator);
      const { session } = await sessionOf(
        await adapter.open({ kind: "resume", cwd: process.cwd(), nativeRef }),
      );
      if (!(session instanceof AntigravitySession)) throw new Error("Expected AntigravitySession");
      await session.initialize();
      expect(transports[0]?.skipPermissions).toBe(false);
      expect(session.initialState.effectivePermissionModeId).toBe("default");
    },
  );
  it("restarts only across Skip permissions, keeps identity, and rejects a busy restart", async () => {
    const { adapter, transports } = fixture();
    const nativeRef = ref();
    const { session } = await sessionOf(
      await adapter.open({ kind: "resume", cwd: process.cwd(), nativeRef }),
    );
    expect(
      (await session.execute({ type: "permissionMode.select", permissionModeId: mode("plan") })).ok,
    ).toBe(true);
    expect(transports[0]?.setMode).toHaveBeenCalledWith("plan");
    expect(
      (
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: mode("dangerously-skip-permissions"),
        })
      ).ok,
    ).toBe(true);
    expect(transports[0]?.close).toHaveBeenCalledTimes(1);
    expect(transports[1]?.skipPermissions).toBe(true);
    expect(transports[1]?.openSession).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "resume", sessionId: nativeRef.nativeSessionId }),
    );
    expect(
      (await session.execute({ type: "permissionMode.select", permissionModeId: mode("default") }))
        .ok,
    ).toBe(true);
    expect(transports[2]?.skipPermissions).toBe(false);
    await start(session, transports);
    expect(
      await session.execute({
        type: "permissionMode.select",
        permissionModeId: mode("dangerously-skip-permissions"),
      }),
    ).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(transports).toHaveLength(3);
  });
  it("rejects a Skip permissions restart while background tools retain the old transport", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({
        kind: "create",
        cwd: process.cwd(),
        permissionModeId: mode("default"),
      }),
    );
    const transport = await start(session, transports);
    transport.handler?.onEvent({
      type: "tool.call",
      toolCallId: "background-tool",
      name: "run_command",
      kind: "execute",
      args: { command: "sleep 1" },
      status: "in_progress",
    });
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs);
    expect(session.hasBackgroundWork?.()).toBe(true);

    expect(
      await session.execute({
        type: "permissionMode.select",
        permissionModeId: mode("dangerously-skip-permissions"),
      }),
    ).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(transports).toHaveLength(1);
    expect(transport.close).not.toHaveBeenCalled();

    transport.eventHandler?.({
      type: "tool.update",
      toolCallId: "background-tool",
      status: "completed",
      rawOutput: "done",
    });
    await vi.waitFor(() => expect(session.hasBackgroundWork?.()).toBe(false));
    expect(
      (
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: mode("dangerously-skip-permissions"),
        })
      ).ok,
    ).toBe(true);
    expect(transport.close).toHaveBeenCalledTimes(1);
    expect(transports).toHaveLength(2);
  });
  it("restores the original connection after a failed Skip permissions restart", async () => {
    const transports: FakeTransport[] = [];
    const adapter = new AntigravityAdapter({
      authSlotsDir: ISOLATED_TEST_AUTH_SLOTS_DIR,
      authDependencies: ISOLATED_TEST_AUTH_DEPENDENCIES,
      createTransport: (options) => {
        const transport = new FakeTransport(options);
        transports.push(transport);
        if (transports.length === 2)
          transport.initialize.mockRejectedValueOnce(
            new AntigravityTransportError("unavailable", "cannot launch"),
          );
        return transport;
      },
    });
    adapters.push(adapter);
    const nativeRef = ref();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "resume", nativeRef, cwd: process.cwd() }),
    );
    if (!(session instanceof AntigravitySession)) throw new Error("Expected AntigravitySession");
    await session.initialize();
    expect(
      (
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: mode("dangerously-skip-permissions"),
        })
      ).ok,
    ).toBe(false);
    expect(transports).toHaveLength(3);
    expect(transports[2]?.skipPermissions).toBe(false);
    expect(session.initialState.nativeRef?.nativeSessionId).toBe(nativeRef.nativeSessionId);
    transports[0]?.options.onFault?.(
      new AntigravityTransportError("processExited", "old connection exited"),
    );
    expect(events(outputs).some((event) => event.type === "session.faulted")).toBe(false);
    await start(session, transports);
  });
  it("preserves unattended execution and rejects conflicting create/resume hints", async () => {
    const { adapter, transports } = fixture();
    expect(
      await adapter.open({
        kind: "create",
        cwd: process.cwd(),
        executionPolicy: "unattended-full-access",
        permissionModeId: mode("plan"),
      }),
    ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    const { session } = await sessionOf(
      await adapter.open({
        kind: "create",
        cwd: process.cwd(),
        executionPolicy: "unattended-full-access",
      }),
    );
    const transport = await start(session, transports);
    expect(transport.skipPermissions).toBe(true);
    expect(session.initialState.nativeRef?.locator).toMatchObject({
      executionPolicy: "unattended-full-access",
    });
    const nativeRef = required(session.initialState.nativeRef);
    transport.result.resolve({ stopReason: "end_turn" });
    await session.close();
    expect((await adapter.open({ kind: "resume", cwd: process.cwd(), nativeRef })).ok).toBe(true);
    expect(transports.at(-1)?.skipPermissions).toBe(true);
    expect(
      await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef,
        permissionModeId: mode("auto"),
      }),
    ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
  });
  it("propagates merged Session environment without appending a custom-agent system prompt", async () => {
    const { adapter, transports } = fixture({
      environment: {
        CODEXHOST_CLI_PATH: "private-cli",
        CODEXHOST_RUNTIME_ENDPOINT: "private-endpoint",
        CODEXHOST_RUNTIME_TOKEN: "secret-token",
        CODEXHOST_THREAD_ID: "base",
      },
    });
    const nativeRef = ref();
    const { session } = await sessionOf(
      await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef,
        environment: { CODEXHOST_THREAD_ID: "thread-override" },
      }),
    );
    if (!(session instanceof AntigravitySession)) throw new Error("Expected AntigravitySession");
    await session.initialize();
    const transport = required(transports[0]);
    expect(transport.options.environment).toMatchObject({
      CODEXHOST_CLI_PATH: "private-cli",
      CODEXHOST_RUNTIME_ENDPOINT: "private-endpoint",
      CODEXHOST_RUNTIME_TOKEN: "secret-token",
      CODEXHOST_THREAD_ID: "thread-override",
    });
    const openInput = required(transport.openSession.mock.calls[0]?.[0]);
    expect(openInput).toEqual({
      kind: "resume",
      sessionId: nativeRef.nativeSessionId,
      cwd: process.cwd(),
    });
  });
  it("reads cold SQLite history, then resumes with the saved configuration for writing", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-history-resume-"));
    directories.push(home);
    const { adapter, transports } = fixture({ environment: { HOME: home, USERPROFILE: home } });
    const nativeRef = ref(undefined, { permissionModeId: "dangerously-skip-permissions" });
    const db = await createNativeHistoryDatabase(home, nativeRef.nativeSessionId);
    try {
      userStep(db, 0, "old question");
      answerStep(db, 1, "old answer");
      const { session, outputs } = await sessionOf(
        await adapter.open({
          kind: "resume",
          cwd: home,
          nativeRef,
          model: model("claude"),
          thinkingOptionId: thinking("high"),
        }),
      );
      const snapshot = await session.readSnapshot();
      expect(snapshot).toMatchObject({
        ok: true,
        value: { turns: [{ nativeTurnRef: { nativeTurnKey: "turn-0" } }] },
      });
      expect(snapshot.ok && snapshot.value.state).toBeUndefined();
      expect(session.initialState).toEqual({ nativeRef });
      expect(transports).toHaveLength(0);
      const writer = await start(session, transports);
      expect(writer.skipPermissions).toBe(true);
      expect(writer.openSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: "resume", sessionId: nativeRef.nativeSessionId }),
      );
      expect(session.initialState).toMatchObject({
        effectiveModel: model("claude"),
        effectiveThinkingOptionId: "high",
      });
      userStep(db, 2, "hello");
      writer.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);
      expect(events(outputs)).toContainEqual(
        expect.objectContaining({
          type: "turn.completed",
          nativeTurnRef: expect.objectContaining({ nativeTurnKey: "turn-1" }),
        }),
      );
    } finally {
      db.close();
    }
  });
  it("closes an unopened restored Session without starting a process", async () => {
    const { adapter, transports } = fixture();
    const { session } = await sessionOf(
      await adapter.open({ kind: "resume", cwd: process.cwd(), nativeRef: ref() }),
    );
    await session.close();
    await session.close();
    expect(transports).toHaveLength(0);
  });

  it("applies resume configuration hints and rejects native identity mismatch", async () => {
    const { adapter, transports } = fixture();
    const { session } = await sessionOf(
      await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: ref(),
        model: model("claude"),
        thinkingOptionId: thinking("high"),
        permissionModeId: mode("auto"),
      }),
    );
    expect(session.initialState.effectiveModel).toBeUndefined();
    if (!(session instanceof AntigravitySession)) throw new Error("Expected AntigravitySession");
    await session.initialize();
    expect(session.initialState).toMatchObject({
      effectiveModel: model("claude"),
      effectiveThinkingOptionId: "high",
      effectivePermissionModeId: "auto",
    });
    expect(transports[0]?.setConfigOption.mock.calls).toEqual([
      ["model", "claude"],
      ["thought_level", "high"],
    ]);
    const broken = new AntigravityAdapter({
      authSlotsDir: ISOLATED_TEST_AUTH_SLOTS_DIR,
      authDependencies: ISOLATED_TEST_AUTH_DEPENDENCIES,
      createTransport: (input) => {
        const transport = new FakeTransport(input);
        transport.openSession.mockImplementation(async () => ({
          opened: {
            sessionId: randomUUID(),
            configOptions: config(),
            modes: { currentModeId: "default", availableModes: [] },
          },
        }));
        return transport;
      },
    });
    adapters.push(broken);
    const { session: brokenSession } = await sessionOf(
      await broken.open({ kind: "resume", cwd: process.cwd(), nativeRef: ref() }),
    );
    assert(brokenSession instanceof AntigravitySession);
    await expect(brokenSession.initialize()).rejects.toMatchObject({ kind: "protocolError" });
  });
  it("accepts slash commands and inline images through the same ACP prompt path", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    expect(
      (
        await required(session.commands).execute({
          turnId: turnId("command"),
          commandId: "antigravity.plan",
          arguments: { text: "work" },
        })
      ).ok,
    ).toBe(true);
    await vi.waitFor(() =>
      expect(transports[0]?.parts).toEqual([{ type: "text", text: "/plan work" }]),
    );
    const transport = required(transports[0]);
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs, "command");
    transport.result = deferred();
    await session.execute({
      type: "turn.start",
      turnId: turnId("image"),
      input: [{ type: "text", text: "data:image/png;base64,YWJj" }],
    });
    await vi.waitFor(() =>
      expect(transports[0]?.parts).toEqual([
        { type: "image", mimeType: "image/png", data: "YWJj" },
      ]),
    );
  });
  it("faults once, completes the active Turn and ignores stale events", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    required(transport.handler).onEvent({ type: "agent.text", text: "partial" });
    const fault = required(transport.options.onFault);
    fault(new AntigravityTransportError("processExited", "gone"));
    fault(new AntigravityTransportError("processExited", "again"));
    required(transport.handler).onEvent({ type: "agent.text", text: "late" });
    await completed(outputs);
    expect(events(outputs).filter((event) => event.type === "session.faulted")).toHaveLength(1);
    expect(events(outputs).findIndex((event) => event.type === "turn.completed")).toBeLessThan(
      events(outputs).findIndex((event) => event.type === "session.faulted"),
    );
    expect(
      await session.execute({ type: "thinking.select", thinkingOptionId: thinking("high") }),
    ).toMatchObject({ ok: false, error: { code: "invalidState" } });
  });
});

describe("ACP interaction round trips", () => {
  it.each(["approval", "question"] as const)(
    "validates and resolves %s exactly once",
    async (kind) => {
      const { adapter, transports } = fixture();
      const { session, outputs } = await sessionOf(
        await adapter.open({ kind: "create", cwd: process.cwd() }),
      );
      const transport = await start(session, transports);
      if (kind === "question") {
        required(transport.handler).onEvent({
          type: "tool.call",
          toolCallId: "question-tool",
          name: "ask_question",
          args: { questions: [{ question: "Which?" }] },
        });
      }
      const reply =
        kind === "approval"
          ? required(transport.handler).onPermission({
              sessionId: required(transport.sessionId),
              toolCall: { toolCallId: "tool", title: "Run" },
              options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
            })
          : required(transport.handler).onElicitation({
              mode: "form",
              sessionId: required(transport.sessionId),
              toolCallId: "question-tool",
              message: "Question",
              requestedSchema: {
                type: "object",
                required: ["q"],
                properties: {
                  q: {
                    type: "string",
                    oneOf: [{ const: "yes", title: "Yes" }],
                  },
                },
              },
            } as unknown as Parameters<AntigravityActivePromptHandler["onElicitation"]>[0]);
      await vi.waitFor(() =>
        expect(outputs.some((output) => output.kind === "interaction")).toBe(true),
      );
      const interaction = required(outputs.find((output) => output.kind === "interaction"));
      if (interaction.kind !== "interaction") throw new Error("Missing interaction");
      const invalid =
        kind === "approval"
          ? { type: "approval" as const, actionId: "evil" }
          : { type: "question" as const, answers: { q: ["evil"] } };
      expect(
        await session.execute({
          type: "interaction.respond",
          interactionId: interaction.interaction.interactionId,
          response: invalid,
        }),
      ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
      const valid =
        kind === "approval"
          ? { type: "approval" as const, actionId: "allow_once" }
          : { type: "question" as const, answers: { q: ["yes"] } };
      expect(
        (
          await session.execute({
            type: "interaction.respond",
            interactionId: interaction.interaction.interactionId,
            response: valid,
          })
        ).ok,
      ).toBe(true);
      if (kind === "question") {
        expect(interaction.interaction).toMatchObject({
          type: "question",
          itemId: expect.stringMatching(/^tool-/u),
          questions: [expect.objectContaining({ id: "q", prompt: "Which?" })],
        });
      }
      expect(await reply).toEqual(
        kind === "approval"
          ? { outcome: { outcome: "selected", optionId: "allow_once" } }
          : { action: "accept", content: { q: "yes" } },
      );
      expect(
        (
          await session.execute({
            type: "interaction.respond",
            interactionId: interaction.interaction.interactionId,
            response: valid,
          })
        ).ok,
      ).toBe(false);
      expect(events(outputs).filter((event) => event.type === "interaction.closed")).toHaveLength(
        1,
      );
    },
  );
  it("cancellation releases native waiters and rejects late responses", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    const permission = required(transport.handler).onPermission({
      sessionId: required(transport.sessionId),
      toolCall: { toolCallId: "tool" },
      options: [],
    });
    const question = required(transport.handler).onElicitation({
      mode: "form",
      sessionId: required(transport.sessionId),
      message: "Question",
      requestedSchema: { type: "object", properties: {} },
    });
    await session.execute({ type: "turn.cancel", turnId: turnId("t1") });
    expect(await permission).toEqual({ outcome: { outcome: "cancelled" } });
    expect(await question).toEqual({ action: "cancel" });
    expect(events(outputs).filter((event) => event.type === "interaction.closed")).toHaveLength(2);
    expect(
      await session.execute({
        type: "interaction.respond",
        interactionId: hostInteractionIdSchema.parse("late"),
        response: { type: "approval", actionId: "allow" },
      }),
    ).toMatchObject({ ok: false });
  });

  it("cancels only the pending interaction of a failed tool", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    for (const toolCallId of ["failing-tool", "other-tool"]) {
      transport.handler?.onEvent({
        type: "tool.call",
        toolCallId,
        name: "ask_question",
        args: { questions: [{ question: "Continue?" }] },
        status: "in_progress",
      });
    }
    const questionSchema = {
      type: "object",
      required: ["answer"],
      properties: {
        answer: { type: "string", oneOf: [{ const: "yes", title: "Yes" }] },
      },
    } as const;
    const failingReply = required(transport.handler).onElicitation({
      mode: "form",
      sessionId: required(transport.sessionId),
      toolCallId: "failing-tool",
      message: "Failing?",
      requestedSchema: questionSchema,
    });
    const otherReply = required(transport.handler).onElicitation({
      mode: "form",
      sessionId: required(transport.sessionId),
      toolCallId: "other-tool",
      message: "Other?",
      requestedSchema: questionSchema,
    });
    await vi.waitFor(() =>
      expect(outputs.filter((output) => output.kind === "interaction")).toHaveLength(2),
    );
    const interactions = outputs
      .filter((output) => output.kind === "interaction")
      .flatMap((output) =>
        output.kind === "interaction" ? [output.interaction.interactionId] : [],
      );
    const failingInteraction = required(interactions[0]);
    const otherInteraction = required(interactions[1]);

    transport.handler?.onEvent({
      type: "tool.update",
      toolCallId: "failing-tool",
      status: "failed",
      rawOutput: "failed",
    });
    await vi.waitFor(() =>
      expect(events(outputs).some((event) => event.type === "item.completed")).toBe(true),
    );
    const closedIndex = events(outputs).findIndex(
      (event) => event.type === "interaction.closed" && event.interactionId === failingInteraction,
    );
    const completedIndex = events(outputs).findIndex((event) => event.type === "item.completed");
    expect(closedIndex).toBeGreaterThanOrEqual(0);
    expect(closedIndex).toBeLessThan(completedIndex);
    expect(
      await session.execute({
        type: "interaction.respond",
        interactionId: failingInteraction,
        response: { type: "question", answers: { answer: ["yes"] } },
      }),
    ).toMatchObject({ ok: false });
    await expect(failingReply).resolves.toEqual({ action: "cancel" });
    expect(events(outputs)).toContainEqual({
      type: "interaction.closed",
      interactionId: failingInteraction,
      turnId: "t1",
      reason: "cancelled",
    });

    expect(
      await session.execute({
        type: "interaction.respond",
        interactionId: otherInteraction,
        response: { type: "question", answers: { answer: ["yes"] } },
      }),
    ).toMatchObject({ ok: true });
    await expect(otherReply).resolves.toEqual({ action: "accept", content: { answer: "yes" } });
  });

  it("cancels a pending interaction when its tool completes", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    transport.handler?.onEvent({
      type: "tool.call",
      toolCallId: "completed-tool",
      name: "ask_question",
      status: "in_progress",
    });
    const reply = required(transport.handler).onElicitation({
      mode: "form",
      sessionId: required(transport.sessionId),
      toolCallId: "completed-tool",
      message: "Complete?",
      requestedSchema: { type: "object", properties: {} },
    });
    await vi.waitFor(() =>
      expect(outputs.some((output) => output.kind === "interaction")).toBe(true),
    );
    transport.handler?.onEvent({
      type: "tool.update",
      toolCallId: "completed-tool",
      status: "completed",
    });
    await expect(reply).resolves.toEqual({ action: "cancel" });
    expect(events(outputs)).toContainEqual(
      expect.objectContaining({ type: "interaction.closed", reason: "cancelled" }),
    );
  });

  it("cancels a permission callback that arrives after its Turn completes", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    transport.handler?.onEvent({
      type: "tool.call",
      toolCallId: "background-tool",
      name: "run_command",
      kind: "execute",
      args: { command: "sleep 10" },
      status: "in_progress",
    });
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs);
    expect(events(outputs)).toContainEqual(
      expect.objectContaining({ type: "item.detached", turnId: "t1" }),
    );

    const reply = transport.interactionHandler?.onPermission({
      sessionId: required(transport.sessionId),
      toolCall: { toolCallId: "background-tool", name: "run_command", kind: "execute" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    await expect(reply).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    expect(outputs.some((output) => output.kind === "interaction")).toBe(false);
  });

  it("projects a detached command update and releases its known tool owner", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    transport.handler?.onEvent({
      type: "tool.call",
      toolCallId: "background-command",
      name: "run_command",
      kind: "execute",
      args: { command: "sleep 1" },
      status: "in_progress",
    });
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs);
    expect(session.hasBackgroundWork?.()).toBe(true);

    transport.eventHandler?.({
      type: "tool.update",
      toolCallId: "background-command",
      status: "completed",
      rawOutput: "done",
    });
    await vi.waitFor(() =>
      expect(events(outputs)).toContainEqual(
        expect.objectContaining({
          type: "item.completed",
          turnId: "t1",
          snapshot: expect.objectContaining({
            item: expect.objectContaining({ type: "commandExecution" }),
          }),
        }),
      ),
    );
    expect(session.hasBackgroundWork?.()).toBe(false);
  });

  it("expires silent detached tool calls after 60 minutes while refreshing TTL on incremental updates", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    transport.handler?.onEvent({
      type: "tool.call",
      toolCallId: "stalled-command",
      name: "run_command",
      kind: "execute",
      args: { command: "tail -f app.log" },
      status: "in_progress",
    });
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs);
    expect(session.hasBackgroundWork?.()).toBe(true);

    // 6 minutes of silence (< 10 min TTL) still blocks idle release.
    now += 6 * 60_000;
    expect(session.hasBackgroundWork?.()).toBe(true);

    // Incremental tool update refreshes lastUpdatedAtMs so another 6 minutes (12 min total) stays active.
    transport.eventHandler?.({
      type: "tool.update",
      toolCallId: "stalled-command",
      status: "in_progress",
      rawOutput: "still streaming\n",
    });
    now += 6 * 60_000;
    expect(session.hasBackgroundWork?.()).toBe(true);

    // Full idle TTL without any update expires background-work protection so idle close can
    // reclaim the Session, without fabricating a fake cancellation while the Session stays alive.
    now += DETACHED_TOOL_CALL_IDLE_TTL_MS - 6 * 60_000;
    expect(session.hasBackgroundWork?.()).toBe(false);
    expect(
      events(outputs).some(
        (event) =>
          event.type === "item.completed" && event.snapshot.item.type === "commandExecution",
      ),
    ).toBe(false);

    await session.close();
    expect(events(outputs)).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        turnId: "t1",
        snapshot: expect.objectContaining({
          item: expect.objectContaining({ type: "commandExecution" }),
          outcome: { status: "cancelled", reason: "Session closed" },
        }),
      }),
    );
  });

  it("keeps expired detached tools owned by Turn 1 across real timers and routes late updates away from Turn 2", async () => {
    const { adapter, transports } = fixture({ detachedToolCallIdleTtlMs: 400 });
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports, "t1");
    transport.handler?.onEvent({
      type: "tool.call",
      toolCallId: "detached-1",
      name: "run_command",
      kind: "execute",
      args: { command: "sleep 1" },
      status: "in_progress",
    });
    transport.result.resolve({ stopReason: "end_turn" });
    await vi.waitFor(
      () =>
        expect(
          events(outputs).filter(
            (event) => event.type === "turn.completed" && event.turnId === "t1",
          ),
        ).toHaveLength(1),
      { interval: 5 },
    );
    expect(session.hasBackgroundWork?.()).toBe(true);

    // Wait past the real-timer TTL: idle-release guard drops, but NO fake cancellation is emitted.
    await vi.waitFor(() => expect(session.hasBackgroundWork?.()).toBe(false), {
      timeout: 3_000,
      interval: 10,
    });
    expect(
      events(outputs).filter(
        (event) =>
          event.type === "item.completed" && event.snapshot.item.type === "commandExecution",
      ),
    ).toHaveLength(0);

    // Start foreground Turn 2 while Turn 1's detached tool is still alive past TTL.
    transport.result = deferred<AntigravityPromptResult>();
    expect(
      await session.execute({
        type: "turn.start",
        turnId: turnId("t2"),
        input: [{ type: "text", text: "second turn" }],
      }),
    ).toEqual({ ok: true, value: { turnId: "t2" } });
    await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));

    // Late updates for detached-1 arriving on BOTH foreground onEvent and background eventHandler
    // must route back to Turn 1 and never bleed into Turn 2.
    transport.handler?.onEvent({
      type: "tool.update",
      toolCallId: "detached-1",
      status: "in_progress",
      rawOutput: "from-foreground-cb\n",
    });
    transport.eventHandler?.({
      type: "tool.update",
      toolCallId: "detached-1",
      status: "completed",
      rawOutput: "from-background-cb\n",
    });
    // A further stale update after completion must also be ignored instead of bleeding into Turn 2.
    transport.handler?.onEvent({
      type: "tool.update",
      toolCallId: "detached-1",
      status: "in_progress",
      rawOutput: "stale-after-settle\n",
    });
    transport.handler?.onEvent({ type: "agent.text", text: "turn 2 answer" });
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs, "t2");

    const commandCompletions = events(outputs).filter(
      (event) => event.type === "item.completed" && event.snapshot.item.type === "commandExecution",
    );
    expect(commandCompletions).toHaveLength(1);
    expect(commandCompletions[0]).toMatchObject({
      turnId: "t1",
      snapshot: {
        outcome: { status: "succeeded" },
      },
    });
    expect(
      events(outputs).some(
        (event) =>
          event.type === "item.started" &&
          event.turnId === "t2" &&
          event.item.type === "commandExecution",
      ),
    ).toBe(false);
    await session.close();
  });

  it("refreshes detached tool TTL when the user responds to an interaction past the idle TTL", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports, "t1");
    transport.handler?.onEvent({
      type: "tool.call",
      toolCallId: "detached-question",
      name: "ask_question",
      args: { questions: [{ question: "Proceed?" }] },
      status: "in_progress",
    });
    const questionReply = required(transport.handler).onElicitation({
      mode: "form",
      sessionId: required(transport.sessionId),
      toolCallId: "detached-question",
      message: "Proceed?",
      requestedSchema: {
        type: "object",
        required: ["answer"],
        properties: {
          answer: { type: "string", oneOf: [{ const: "yes", title: "Yes" }] },
        },
      },
    });
    await vi.waitFor(() =>
      expect(outputs.filter((output) => output.kind === "interaction")).toHaveLength(1),
    );
    const interactionId = required(
      outputs.find((output) => output.kind === "interaction")?.interaction.interactionId,
    );
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs, "t1");

    // User waits longer than the 60-minute idle TTL before answering.
    now += DETACHED_TOOL_CALL_IDLE_TTL_MS + 30 * 60_000;
    expect(session.isActive).toBe(true);
    expect(session.hasBackgroundWork?.()).toBe(true);

    // Responding refreshes lastUpdatedAtMs so the resumed tool stays protected immediately.
    expect(
      await session.execute({
        type: "interaction.respond",
        interactionId,
        response: { type: "question", answers: { answer: ["yes"] } },
      }),
    ).toEqual({ ok: true, value: { accepted: true } });
    await expect(questionReply).resolves.toEqual({
      action: "accept",
      content: { answer: "yes" },
    });
    expect(session.isActive).toBe(true);
    expect(session.hasBackgroundWork?.()).toBe(true);

    // Still protected for < 10 min after responding, then expires after a full 10 min of silence.
    now += 6 * 60_000;
    expect(session.hasBackgroundWork?.()).toBe(true);
    now += DETACHED_TOOL_CALL_IDLE_TTL_MS - 6 * 60_000;
    expect(session.hasBackgroundWork?.()).toBe(false);

    await session.close();
  });

  it("keeps a prior Turn's detached question open and answerable when steering a later Turn", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports, "t1");
    transport.handler?.onEvent({
      type: "tool.call",
      toolCallId: "detached-question",
      name: "ask_question",
      args: { questions: [{ question: "Proceed?" }] },
      status: "in_progress",
    });
    const questionReply = required(transport.handler).onElicitation({
      mode: "form",
      sessionId: required(transport.sessionId),
      toolCallId: "detached-question",
      message: "Proceed?",
      requestedSchema: {
        type: "object",
        required: ["answer"],
        properties: {
          answer: { type: "string", oneOf: [{ const: "yes", title: "Yes" }] },
        },
      },
    });
    await vi.waitFor(() =>
      expect(outputs.filter((output) => output.kind === "interaction")).toHaveLength(1),
    );
    const questionInteractionId = required(
      outputs.find((output) => output.kind === "interaction")?.interaction.interactionId,
    );
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs, "t1");
    expect(events(outputs)).toContainEqual(
      expect.objectContaining({ type: "item.detached", turnId: "t1" }),
    );
    expect(events(outputs)).not.toContainEqual(
      expect.objectContaining({ type: "interaction.closed", interactionId: questionInteractionId }),
    );

    transport.result = deferred();
    await start(session, transports, "t2");
    await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
    const t2Permission = required(transport.handler).onPermission({
      sessionId: required(transport.sessionId),
      toolCall: { toolCallId: "t2-perm", title: "Run command" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    await vi.waitFor(() =>
      expect(outputs.filter((output) => output.kind === "interaction")).toHaveLength(2),
    );

    expect(
      await session.execute({
        type: "turn.steer",
        turnId: turnId("t2"),
        input: [{ type: "text", text: "steer turn 2" }],
      }),
    ).toEqual({ ok: true, value: { accepted: true } });
    await expect(t2Permission).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    expect(events(outputs)).not.toContainEqual(
      expect.objectContaining({ type: "interaction.closed", interactionId: questionInteractionId }),
    );

    expect(
      await session.execute({
        type: "interaction.respond",
        interactionId: questionInteractionId,
        response: { type: "question", answers: { answer: ["yes"] } },
      }),
    ).toEqual({ ok: true, value: { accepted: true } });
    await expect(questionReply).resolves.toEqual({
      action: "accept",
      content: { answer: "yes" },
    });

    transport.result.resolve({ stopReason: "end_turn" });
    required(transport.steerResults[0]).resolve({ stopReason: "end_turn" });
    await completed(outputs, "t2");
  });
});

describe("inspection and errors", () => {
  it.skipIf(process.platform === "win32").each([
    ["authentication failure", "Authentication required"],
    ["CLI without the usage subcommand", "Unknown subcommand: usage"],
  ])("does not start interactive login when quota is unavailable: %s", async (_, diagnostic) => {
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-quota-auth-"));
    directories.push(home);
    const command = path.join(home, "agy");
    const browserOpened = path.join(home, "browser-opened");
    await writeFile(
      command,
      [
        "#!/bin/sh",
        `if [ "$1" = '--print=/usage' ]; then touch '${browserOpened}'; fi`,
        `printf '%s\\n' '${diagnostic}' >&2`,
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const { adapter, transports } = fixture({ command });
    try {
      expect(await adapter.inspectAccount()).toBeNull();
      expect(fs.existsSync(browserOpened)).toBe(false);
      expect(transports).toHaveLength(0);
    } finally {
      await adapter.close();
    }
  });
  it.skipIf(process.platform === "win32")(
    "reads and refreshes native quota without a user Session or leaking fetchedAt",
    async () => {
      const home = await mkdtemp(path.join(os.tmpdir(), "agy-quota-"));
      directories.push(home);
      const command = path.join(home, "agy");
      const quota = {
        event: "command_result",
        command: {
          name: "usage",
          data: {
            groups: [
              { name: "Gemini Models", buckets: [{ window: "5h", remaining_fraction: 0.75 }] },
              {
                name: "Claude and GPT Models",
                buckets: [{ window: "5h", remaining_fraction: 1 }],
              },
            ],
          },
        },
      };
      const callsFile = path.join(home, "quota-calls");
      const writeQuota = async (script: string) => {
        await writeFile(command, script);
        await chmod(command, 0o755);
      };
      const quotaScript = (remaining = 0.75) =>
        `#!/bin/sh\n[ "$1" = 'usage' ] || exit 2\nprintf 'call\\n' >> '${callsFile}'\necho 'diagnostic'\nprintf '%s\\n' '${JSON.stringify(
          {
            ...quota,
            command: {
              ...quota.command,
              data: {
                groups: [
                  {
                    name: "Gemini Models",
                    buckets: [{ window: "5h", remaining_fraction: remaining }],
                  },
                  {
                    name: "Claude and GPT Models",
                    buckets: [{ window: "5h", remaining_fraction: 1 }],
                  },
                ],
              },
            },
          },
        )}'\n`;
      const callCount = async () =>
        (await readFile(callsFile, "utf8")).trim().split("\n").filter(Boolean).length;
      await writeQuota(quotaScript(0.75));
      let now = 100_000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      const { adapter, transports } = fixture({ command }, (transport) => {
        transport.config[0]?.options.push({
          value: "claude-opus-4-6",
          name: "Claude Opus 4.6",
        });
      });
      try {
        expect(adapter.credits()).toBeNull();
        // Cold-start normal inspectAccount fetches once.
        const account = await adapter.inspectAccount();
        expect(account?.credits).toMatchObject({ usedPercent: 25, periodType: "five_hour" });
        expect(account?.credits).not.toHaveProperty("fetchedAt");
        expect(await callCount()).toBe(1);
        const { session, outputs } = await sessionOf(
          await adapter.open({ kind: "create", cwd: home, model: model("claude-opus-4-6") }),
        );
        await writeQuota(quotaScript(0.5));
        // Within the 5-minute cooldown, passive reads and normal inspectAccount reuse cache.
        now = 399_999;
        expect(await session.readAccountCredits?.()).toMatchObject({
          scope: { id: "Claude and GPT Models" },
          usedPercent: 0,
          productUsage: [{ scope: { id: "Gemini Models" }, usagePercent: 25 }],
        });
        expect(await adapter.refreshCredits()).toMatchObject({
          usedPercent: 25,
          periodType: "five_hour",
        });
        expect(await adapter.inspectAccount()).toMatchObject({ credits: { usedPercent: 25 } });
        expect(await callCount()).toBe(1);
        expect(transports).toHaveLength(0);

        // Once past the 5-minute cooldown, idle passive inspectAccount refreshes again.
        now = 400_000;
        expect(await adapter.inspectAccount()).toMatchObject({ credits: { usedPercent: 50 } });
        expect(await callCount()).toBe(2);

        // During an active Turn, passive reads and normal inspectAccount keep returning cached
        // quota even past cooldown, while explicit refresh still forces a CLI read.
        const transport = await start(session, transports);
        await writeQuota(quotaScript(0.6));
        now = 1_000_000;
        expect(await session.readAccountCredits?.()).toMatchObject({
          scope: { id: "Claude and GPT Models" },
          usedPercent: 0,
          productUsage: [{ scope: { id: "Gemini Models" }, usagePercent: 50 }],
        });
        expect(await adapter.refreshCredits()).toMatchObject({
          usedPercent: 50,
          periodType: "five_hour",
        });
        expect(await adapter.inspectAccount()).toMatchObject({ credits: { usedPercent: 50 } });
        expect(await callCount()).toBe(2);
        expect(await adapter.inspectAccount({ refresh: true })).toMatchObject({
          credits: { usedPercent: 40 },
        });
        expect(await callCount()).toBe(3);

        // Once the Turn finishes and the 5-minute cooldown expires, passive readAccountCredits refreshes again.
        transport.result.resolve({ stopReason: "end_turn" });
        await completed(outputs);
        now = 1_300_000;
        expect(await session.readAccountCredits?.()).toMatchObject({
          scope: { id: "Claude and GPT Models" },
          usedPercent: 0,
        });
        await vi.waitFor(async () => expect(await callCount()).toBe(4));
      } finally {
        clock.mockRestore();
        await adapter.close();
      }
    },
  );
  it.skipIf(process.platform === "win32")(
    "preserves cached quota on passive failure, clears it on explicit refresh failure, and applies backoff",
    async () => {
      const home = await mkdtemp(path.join(os.tmpdir(), "agy-quota-backoff-"));
      directories.push(home);
      const command = path.join(home, "agy");
      const callsFile = path.join(home, "quota-calls");
      const writeQuota = async (script: string) => {
        await writeFile(command, script);
        await chmod(command, 0o755);
      };
      const quotaScript = (remaining: number) =>
        `#!/bin/sh\nprintf 'call\\n' >> '${callsFile}'\nprintf '%s\\n' '${JSON.stringify({
          event: "command_result",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [{ window: "5h", remaining_fraction: remaining }],
                },
              ],
            },
          },
        })}'\n`;
      const failingScript = (stderr = "") =>
        `#!/bin/sh\nprintf 'fail\\n' >> '${callsFile}'\n${stderr ? `printf '%s\\n' '${stderr}' >&2\n` : ""}exit 1\n`;
      const callCount = async () =>
        (await readFile(callsFile, "utf8")).trim().split("\n").filter(Boolean).length;

      await writeQuota(quotaScript(0.75));
      let now = 100_000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      const { adapter } = fixture({ command });
      try {
        // Seed initial quota.
        expect(await adapter.inspectAccount()).toMatchObject({ credits: { usedPercent: 25 } });
        expect(await callCount()).toBe(1);

        // Passive failure #1 (generic): preserves previous snapshot and backs off to 10m (600_000ms).
        await writeQuota(failingScript());
        now = 400_000;
        expect(await adapter.inspectAccount()).toMatchObject({
          credits: { usedPercent: 25 },
        });
        expect(adapter.credits()).toMatchObject({ usedPercent: 25 });
        expect(await callCount()).toBe(2);

        // +5m is suppressed by 10m backoff; +10m triggers passive failure #2 (backoff -> 20m).
        now = 400_000 + 300_000;
        expect(await adapter.inspectAccount()).toMatchObject({ credits: { usedPercent: 25 } });
        expect(await callCount()).toBe(2);
        now = 400_000 + 600_000;
        expect(await adapter.refreshCredits()).toMatchObject({ usedPercent: 25 });
        expect(await callCount()).toBe(3);

        // +10m is suppressed by 20m backoff; +20m triggers passive failure #3 (backoff -> 40m).
        now += 600_000;
        expect(await adapter.inspectAccount()).toMatchObject({ credits: { usedPercent: 25 } });
        expect(await callCount()).toBe(3);
        now += 600_000;
        expect(await adapter.refreshCredits()).toMatchObject({ usedPercent: 25 });
        expect(await callCount()).toBe(4);

        // +40m triggers passive failure #4 (backoff capped at 60m = 3_600_000ms).
        now += 2_400_000;
        expect(await adapter.refreshCredits()).toMatchObject({ usedPercent: 25 });
        expect(await callCount()).toBe(5);

        // +59m is still suppressed by the 60m cap; +60m recovers and resets backoff to 5m.
        await writeQuota(quotaScript(0.6));
        now += 3_540_000;
        expect(await adapter.inspectAccount()).toMatchObject({ credits: { usedPercent: 25 } });
        expect(await callCount()).toBe(5);
        now += 60_000;
        expect(await adapter.inspectAccount()).toMatchObject({ credits: { usedPercent: 40 } });
        expect(await callCount()).toBe(6);

        // After recovery, cooldown is back to 5m (300_000ms).
        now += 299_999;
        expect(await adapter.refreshCredits()).toMatchObject({ usedPercent: 40 });
        expect(await callCount()).toBe(6);
        now += 1;
        expect(await adapter.refreshCredits()).toMatchObject({ usedPercent: 40 });
        expect(await callCount()).toBe(7);

        // Passive failure with severe stderr (429 / RESOURCE_EXHAUSTED) preserves cache and jumps to 20m backoff.
        await writeQuota(failingScript("HTTP 429 RESOURCE_EXHAUSTED"));
        now += 300_000;
        expect(await adapter.inspectAccount()).toMatchObject({ credits: { usedPercent: 40 } });
        expect(adapter.credits()).toMatchObject({ usedPercent: 40 });
        expect(await callCount()).toBe(8);
        now += 600_000;
        expect(await adapter.inspectAccount()).toMatchObject({ credits: { usedPercent: 40 } });
        expect(await callCount()).toBe(8);
        now += 600_000;
        expect(await adapter.inspectAccount()).toMatchObject({ credits: { usedPercent: 40 } });
        expect(await callCount()).toBe(9);

        // Recover via explicit refresh, then verify explicit refresh failure clears cached quota and still backs off.
        await writeQuota(quotaScript(0.6));
        expect(await adapter.inspectAccount({ refresh: true })).toMatchObject({
          credits: { usedPercent: 40 },
        });
        expect(await callCount()).toBe(10);

        await writeQuota(failingScript("HTTP 403 PERMISSION_DENIED"));
        now += 10_000;
        expect(await adapter.inspectAccount({ refresh: true })).toBeNull();
        expect(adapter.credits()).toBeNull();
        expect(await callCount()).toBe(11);
        // Passive polling respects the 20m severe-stderr backoff accumulated by the explicit failure.
        now += 600_000;
        expect(await adapter.inspectAccount()).toBeNull();
        expect(await callCount()).toBe(11);

        // Concurrent explicit refresh joining an in-flight passive failure must not receive stale quota.
        await writeQuota(quotaScript(0.6));
        expect(await adapter.inspectAccount({ refresh: true })).toMatchObject({
          credits: { usedPercent: 40 },
        });
        expect(await callCount()).toBe(12);
        const gateFile = path.join(home, "release-fail");
        await writeQuota(
          `#!/bin/sh\nprintf 'gated-fail\\n' >> '${callsFile}'\nwhile [ ! -f '${gateFile}' ]; do sleep 0.01; done\nexit 1\n`,
        );
        now += 300_000;
        const passiveFlight = adapter.refreshCredits();
        await vi.waitFor(async () => expect(await callCount()).toBe(13));
        const explicitFlight = adapter.inspectAccount({ refresh: true });
        await writeFile(gateFile, "go");
        expect(await explicitFlight).toBeNull();
        expect(await passiveFlight).toBeNull();
        expect(adapter.credits()).toBeNull();
        expect(await callCount()).toBe(13);

        // close() clears any cached snapshot.
        await writeQuota(quotaScript(0.75));
        expect(await adapter.inspectAccount({ refresh: true })).toMatchObject({
          credits: { usedPercent: 25 },
        });
        await adapter.close();
        expect(adapter.credits()).toBeNull();
      } finally {
        clock.mockRestore();
        await adapter.close();
      }
    },
  );
  it("normalizes native faults and redacts diagnostics", () => {
    expect(
      normalizeAntigravityError(
        new AntigravityTransportError("authenticationRequired", "Login required"),
      ),
    ).toMatchObject({ code: "authenticationRequired" });
    expect(
      normalizeAntigravityError(new AntigravityTransportError("processExited", "Exited")),
    ).toMatchObject({ code: "processExited", retryable: true });
    expect(normalizeAntigravityError(new Error("please login"))).toMatchObject({
      code: "authenticationRequired",
    });
    const killedTimeout = Object.assign(new Error("Command failed: agy models"), {
      killed: true,
      code: null,
      signal: "SIGKILL",
    });
    expect(normalizeAntigravityError(killedTimeout)).toMatchObject({
      code: "unavailable",
      retryable: true,
    });
    const etimedout = Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
    expect(normalizeAntigravityError(etimedout)).toMatchObject({
      code: "unavailable",
      retryable: true,
    });
  });

  it("retires the ACP transport after authenticationRequired and resumes the same nativeSessionId on the next Turn", async () => {
    let firstTurnDone = false;
    const { adapter, transports } = fixture({}, (transport, index) => {
      transport.prompt = vi.fn(
        (parts: readonly AntigravityPromptInputPart[], handler: AntigravityActivePromptHandler) => {
          transport.parts = parts;
          transport.handler = handler;
          if (index === 0) {
            if (!firstTurnDone) {
              firstTurnDone = true;
              return Promise.resolve({ stopReason: "end_turn" });
            }
            return Promise.reject(
              new AntigravityTransportError("authenticationRequired", "OAuth token expired"),
            );
          }
          handler.onEvent({ type: "agent.text", text: "recovered" });
          return Promise.resolve({ stopReason: "end_turn" });
        },
      );
    });
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    try {
      const firstTransport = await start(session, transports, "t1");
      await completed(outputs, "t1");
      const nativeSessionId = required(session.nativeRef?.nativeSessionId);
      expect(firstTransport.close).not.toHaveBeenCalled();

      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t2"),
          input: [{ type: "text", text: "after wake" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t2" } });
      await completed(outputs, "t2");
      expect(
        events(outputs).find((event) => event.type === "turn.completed" && event.turnId === "t2"),
      ).toMatchObject({
        outcome: { status: "failed", error: { code: "authenticationRequired" } },
      });
      expect(firstTransport.close).toHaveBeenCalledTimes(1);
      expect(firstTransport.isClosed).toBe(true);
      expect(events(outputs).some((event) => event.type === "session.faulted")).toBe(false);

      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t3"),
          input: [{ type: "text", text: "retry" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t3" } });
      await completed(outputs, "t3");
      expect(transports).toHaveLength(2);
      expect(transports[1]!.openSession).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "resume", sessionId: nativeSessionId }),
      );
      expect(
        events(outputs).find((event) => event.type === "turn.completed" && event.turnId === "t3"),
      ).toMatchObject({ outcome: { status: "succeeded" } });
    } finally {
      await session.close();
    }
  });

  it("defers recycling after authenticationRequired while background work is active and recycles once idle", async () => {
    let parked = true;
    const { adapter, transports } = fixture({}, (transport, index) => {
      if (index === 0) {
        transport.hasParkedPrompt = vi.fn(() => parked);
      }
      transport.prompt = vi.fn(
        (parts: readonly AntigravityPromptInputPart[], handler: AntigravityActivePromptHandler) => {
          transport.parts = parts;
          transport.handler = handler;
          if (index === 0) {
            return Promise.reject(
              new AntigravityTransportError("authenticationRequired", "OAuth token expired"),
            );
          }
          return Promise.resolve({ stopReason: "end_turn" });
        },
      );
    });
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    try {
      const firstTransport = await start(session, transports, "t1");
      await completed(outputs, "t1");
      const nativeSessionId = required(session.nativeRef?.nativeSessionId);
      // Background work is active, so the stale transport must not be closed yet.
      expect(firstTransport.close).not.toHaveBeenCalled();

      // Still busy on t2: stays on transport 0.
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t2"),
          input: [{ type: "text", text: "still busy" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t2" } });
      await completed(outputs, "t2");
      expect(firstTransport.close).not.toHaveBeenCalled();
      expect(transports).toHaveLength(1);

      // Once background work finishes, the next Turn recycles the transport and resumes cleanly.
      parked = false;
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t3"),
          input: [{ type: "text", text: "now idle" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t3" } });
      await completed(outputs, "t3");
      expect(firstTransport.close).toHaveBeenCalledTimes(1);
      expect(transports).toHaveLength(2);
      expect(transports[1]!.openSession).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "resume", sessionId: nativeSessionId }),
      );
      expect(
        events(outputs).find((event) => event.type === "turn.completed" && event.turnId === "t3"),
      ).toMatchObject({ outcome: { status: "succeeded" } });
    } finally {
      await session.close();
    }
  });
  it.skipIf(process.platform === "win32")(
    "checks version without a Session, shares cache across cwd, and refreshes explicitly",
    async () => {
      const home = await mkdtemp(path.join(os.tmpdir(), "agy-inspect-"));
      directories.push(home);
      const command = path.join(home, "agy");
      const calls = path.join(home, "calls");
      await writeFile(
        command,
        `#!/bin/sh\nprintf '%s\\n' "$1" >> '${calls}'\nif [ "$1" = '--version' ]; then echo 'agy 1.5.8'; else printf 'gemini-high\\tGemini High\\n'; fi\n`,
      );
      await chmod(command, 0o755);
      const { adapter, transports } = fixture({ command });
      expect((await adapter.inspect({ cwd: home, purpose: "availability" })).status).toBe("ready");
      expect(await readFile(calls, "utf8")).toBe("--version\n");
      expect((await adapter.inspect({ cwd: home })).status).toBe("ready");
      await adapter.inspect({ cwd: home });
      expect((await readFile(calls, "utf8")).split("\n").filter(Boolean)).toEqual([
        "--version",
        "--version",
        "models",
      ]);
      await adapter.inspect({ cwd: home, refresh: true });
      await adapter.inspect({ cwd: process.cwd() });
      expect((await readFile(calls, "utf8")).split("models")).toHaveLength(3);
      expect(transports).toHaveLength(0);
      await writeFile(command, "#!/bin/sh\necho 'agy 1.5.7'\n");
      expect(await adapter.inspect({ cwd: home, refresh: true })).toMatchObject({
        status: "unavailable",
        error: { message: expect.stringContaining("1.5.8") },
      });
    },
  );
  it.skipIf(process.platform === "win32")(
    "validates cold selections against the cached catalog without spawning ACP and strictly verifies them on first initialize()",
    async () => {
      const home = await mkdtemp(path.join(os.tmpdir(), "agy-cold-catalog-"));
      directories.push(home);
      const command = path.join(home, "agy");
      await writeFile(
        command,
        `#!/bin/sh\nif [ "$1" = '--version' ]; then echo 'agy 1.5.8'; else printf 'claude-low\\tClaude Low\\nclaude-high\\tClaude High\\ngemini-low\\tGemini Low\\n'; fi\n`,
      );
      await chmod(command, 0o755);
      const { adapter, transports } = fixture({ command }, (transport) => {
        // Live ACP drifts from cached CLI catalog and only supports `low` thinking.
        transport.config = [
          {
            id: "model",
            category: "model",
            name: "Model",
            currentValue: "gemini",
            options: [
              { value: "gemini", name: "Gemini" },
              { value: "claude", name: "Claude" },
            ],
          },
          {
            id: "thought_level",
            name: "Thinking",
            currentValue: "low",
            options: [{ value: "low", name: "Low" }],
          },
        ];
      });
      expect((await adapter.inspect({ cwd: home })).status).toBe("ready");
      expect(transports).toHaveLength(0);

      const { session } = await sessionOf(await adapter.open({ kind: "create", cwd: home }));
      // Unsupported model/thinking are rejected immediately without spawning ACP or mutating state.
      expect(
        await session.execute({ type: "model.select", model: model("nonexistent-model") }),
      ).toMatchObject({
        ok: false,
        error: {
          code: "unsupported",
          message: "Antigravity does not offer model=nonexistent-model",
        },
      });
      expect(session.initialState.effectiveModel).toBeUndefined();
      expect(transports).toHaveLength(0);

      // Valid cached-catalog selections stay lazy (0 transports) until initialize() / Turn 1.
      expect(await session.execute({ type: "model.select", model: model("claude") })).toEqual({
        ok: true,
        value: { completed: true },
      });
      expect(
        await session.execute({ type: "thinking.select", thinkingOptionId: thinking("xhigh") }),
      ).toMatchObject({
        ok: false,
        error: { code: "unsupported", message: "Antigravity does not offer thinking=xhigh" },
      });
      expect(
        await session.execute({ type: "thinking.select", thinkingOptionId: thinking("high") }),
      ).toEqual({ ok: true, value: { completed: true } });
      expect(
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: mode("plan"),
        }),
      ).toEqual({ ok: true, value: { completed: true } });
      expect(transports).toHaveLength(0);

      // First initialize() strictly enforces the explicitly chosen Thinking option instead of
      // silently skipping it when the live ACP catalog no longer offers `high`.
      if (!(session instanceof AntigravitySession)) throw new Error("Expected AntigravitySession");
      await expect(session.initialize()).rejects.toMatchObject({
        kind: "unsupported",
        message: "Antigravity does not offer thinking=high",
      });
      expect(transports).toHaveLength(1);
      expect(transports[0]?.close).toHaveBeenCalledTimes(1);

      // Switching to a live-supported Thinking option succeeds on initialize().
      expect(
        await session.execute({ type: "thinking.select", thinkingOptionId: thinking("low") }),
      ).toEqual({ ok: true, value: { completed: true } });
      await session.initialize();
      expect(transports).toHaveLength(2);
      expect(transports[1]?.setConfigOption).toHaveBeenCalledWith("model", "claude");
      expect(transports[1]?.setConfigOption).toHaveBeenCalledWith("thought_level", "low");
      expect(transports[1]?.setMode).toHaveBeenCalledWith("plan");
      await session.close();
    },
  );
  it.skipIf(process.platform === "win32")(
    "refreshing project availability invalidates the cached model catalog",
    async () => {
      const project = await mkdtemp(path.join(os.tmpdir(), "agy-catalog-"));
      directories.push(project);
      const command = path.join(project, "agy");
      const writeModels = (model: string) =>
        writeFile(
          command,
          `#!/bin/sh\nif [ "$1" = '--version' ]; then echo 'agy 1.5.8'; else printf '${model}\\t%s\\n' "$PWD"; fi\n`,
          { mode: 0o755 },
        );
      const { adapter } = fixture({ command });
      await writeModels("old-model");
      expect(await adapter.inspect()).toMatchObject({
        catalog: { models: [{ ref: { id: "old-model" } }] },
      });
      await adapter.inspect({ cwd: project });
      await writeModels("new-model");
      await adapter.inspect({ cwd: project, purpose: "availability", refresh: true });
      const defaultCatalog = await adapter.inspect();
      expect(defaultCatalog).toMatchObject({
        catalog: { models: [{ ref: { id: "new-model" }, label: await realpath(process.cwd()) }] },
      });
      expect(await adapter.inspect({ cwd: project })).toBe(defaultCatalog);
    },
  );
  it.skipIf(process.platform === "win32")(
    "shares the inspect catalog cache across working directories and re-probes on refresh",
    async () => {
      const dirA = await mkdtemp(path.join(os.tmpdir(), "agy-inspect-a-"));
      const dirB = await mkdtemp(path.join(os.tmpdir(), "agy-inspect-b-"));
      directories.push(dirA, dirB);
      const command = path.join(dirA, "agy");
      const calls = path.join(dirA, "calls");
      await writeFile(
        command,
        `#!/bin/sh\nprintf '%s\\n' "$1" >> '${calls}'\nif [ "$1" = '--version' ]; then echo 'agy 1.5.8'; else printf 'gemini-high\\tGemini High\\n'; fi\n`,
      );
      await chmod(command, 0o755);
      const { adapter } = fixture({ command });
      const first = await adapter.inspect({ cwd: dirA });
      const second = await adapter.inspect({ cwd: dirB });
      expect(first.status).toBe("ready");
      expect(second).toBe(first);
      expect((await readFile(calls, "utf8")).split("\n").filter(Boolean)).toEqual([
        "--version",
        "models",
      ]);
      const refreshed = await adapter.inspect({ cwd: dirB, refresh: true });
      expect(refreshed.status).toBe("ready");
      expect((await readFile(calls, "utf8")).split("\n").filter(Boolean)).toEqual([
        "--version",
        "models",
        "--version",
        "models",
      ]);
    },
  );
  it.skipIf(process.platform === "win32")(
    "resolves inspectAccount on the usage command_result line before CLI teardown",
    async () => {
      const home = await mkdtemp(path.join(os.tmpdir(), "agy-quota-"));
      directories.push(home);
      const command = path.join(home, "agy");
      await writeFile(
        command,
        [
          "#!/bin/sh",
          'printf \'%s\\n\' \'{"event":"command_result","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.75,"reset_time":"2026-11-14T20:16:50Z"}]}]}}}\'',
          "sleep 3",
          "",
        ].join("\n"),
      );
      await chmod(command, 0o755);
      const { adapter } = fixture({ command, inspectTimeoutMs: 5_000 });
      const started = Date.now();
      const account = await adapter.inspectAccount();
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(account).toMatchObject({
        credits: { usedPercent: 25, periodType: "five_hour" },
      });
      expect(adapter.credits()?.usedPercent).toBe(25);
      await adapter.close();
    },
  );
});

describe("Antigravity foreground native commits", () => {
  async function setup() {
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-turn-commit-"));
    directories.push(home);
    const nativeRef = ref();
    const db = await createNativeHistoryDatabase(home, nativeRef.nativeSessionId);
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
      ALTER TABLE steps ADD COLUMN metadata BLOB;
      CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);`);
    db.prepare("INSERT INTO trajectory_meta VALUES (?, ?)").run(
      randomUUID(),
      nativeRef.nativeSessionId,
    );
    const { adapter, transports } = fixture({ environment: { HOME: home, USERPROFILE: home } });
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "resume", nativeRef, cwd: home }),
    );
    const transport = await start(session, transports);
    return { adapter, home, nativeRef, session, outputs, transport, db };
  }

  function nextRead() {
    const get = StatementSync.prototype.get;
    const firstRead = deferred<number>();
    const spy = vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
      this: StatementSync,
      ...params: Parameters<StatementSync["get"]>
    ) {
      const row = get.apply(this, params);
      if (this.sourceSQL.includes("count(*) AS n FROM steps WHERE step_type = 14")) {
        spy.mockRestore();
        firstRead.resolve(Number(row?.n));
      }
      return row;
    });
    return firstRead.promise;
  }

  const terminal = (outputs: HarnessOutput[], id = "t1") => {
    const event = events(outputs).find(
      (event) => event.type === "turn.completed" && event.turnId === id,
    );
    assert(event?.type === "turn.completed");
    return event;
  };

  it("publishes a durable Turn when the WAL commits at 200ms", async () => {
    const { session, outputs, transport, db } = await setup();
    const firstRead = nextRead();
    try {
      db.exec("BEGIN IMMEDIATE");
      userStep(db, 0, "hello", "prompt");
      answerStep(db, 1, "hello there", "prompt");
      required(transport.handler).onEvent({ type: "agent.text", text: "hello there" });
      transport.result.resolve({ stopReason: "end_turn" });
      expect(await firstRead).toBe(0);
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
      db.exec("COMMIT");
      await completed(outputs);
      expect(terminal(outputs)).toMatchObject({
        nativeTurnRef: { nativeTurnKey: "turn-0" },
        outcome: { status: "succeeded", checkpoint: { checkpointId: "turn-0" } },
      });
      expect(await session.readSnapshot()).toMatchObject({
        ok: true,
        value: { turns: [{ nativeTurnRef: { nativeTurnKey: "turn-0" } }] },
      });
    } finally {
      db.close();
    }
  });

  it.each(["no write", "unreadable", "context-only reply"])(
    "does not fabricate an identity or drop substantive output as ephemeral for success with %s",
    async (mode) => {
      const { outputs, transport, db } = await setup();
      try {
        if (mode === "unreadable") db.exec("ALTER TABLE steps RENAME TO unavailable_steps");
        required(transport.handler).onEvent({
          type: "agent.text",
          text:
            mode === "context-only reply"
              ? "CHARACTER_LIMIT_HINT\nuser\n<USER_REQUEST>\ntask\n</USER_REQUEST>"
              : "output is not a boundary",
        });
        transport.result.resolve({ stopReason: "end_turn" });
        await completed(outputs);
        expect(terminal(outputs)).toEqual({
          type: "turn.completed",
          turnId: "t1",
          identityPending: true,
          outcome: { status: "succeeded" },
        });
      } finally {
        db.close();
      }
    },
  );

  it.each([
    ["help", "catalog"],
    ["compact", "catalog"],
    ["help", "turn.start"],
    ["compact", "turn.start"],
  ] as const)(
    "keeps /%s from %s ephemeral when it does not write a native user Turn",
    async (commandName, entry) => {
      const { session, outputs, transport, db } = await setup();
      try {
        userStep(db, 0, "hello", "prompt");
        stampStep(db, 0, Date.now());
        transport.result.resolve({ stopReason: "end_turn" });
        await completed(outputs, "t1");

        transport.result = deferred();
        const executed =
          entry === "catalog"
            ? await session.commands.execute({
                turnId: turnId("t-local"),
                commandId: `antigravity.${commandName}`,
              })
            : await session.execute({
                type: "turn.start",
                turnId: turnId("t-local"),
                input: [{ type: "text", text: `/${commandName}` }],
              });
        expect(executed).toEqual({ ok: true, value: { turnId: "t-local" } });
        await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
        expect(session.capabilities.steer).toBe(false);
        expect((await session.readCapabilities()).steer).toBe(false);
        await expect(
          session.execute({
            type: "turn.steer",
            turnId: turnId("t-local"),
            input: [{ type: "text", text: "follow-up during local command" }],
          }),
        ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
        expect(transport.steer).not.toHaveBeenCalled();
        required(transport.handler).onEvent({ type: "agent.text", text: "Local command output" });
        transport.result.resolve({ stopReason: "end_turn" });
        await completed(outputs, "t-local");
        expect(terminal(outputs, "t-local")).toEqual({
          type: "turn.completed",
          turnId: "t-local",
          ephemeral: true,
          outcome: { status: "succeeded" },
        });
      } finally {
        db.close();
      }
    },
  );

  it("preserves identityPending for conversational catalog commands when native commit lags", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      userStep(db, 0, "hello", "prompt");
      stampStep(db, 0, Date.now());
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t1");

      transport.result = deferred();
      const executed = await session.commands.execute({
        turnId: turnId("t-plan"),
        commandId: "antigravity.plan",
        arguments: { text: "outline" },
      });
      expect(executed).toEqual({ ok: true, value: { turnId: "t-plan" } });
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
      expect(session.capabilities.steer).toBe(false);
      required(transport.handler).onEvent({ type: "agent.text", text: "Planned outline" });
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t-plan");
      expect(terminal(outputs, "t-plan")).toEqual({
        type: "turn.completed",
        turnId: "t-plan",
        identityPending: true,
        outcome: { status: "succeeded" },
      });
    } finally {
      db.close();
    }
  });

  it.each(["cancel", "close", "fault"])(
    "settles only once on %s during the commit wait",
    async (action) => {
      const { session, outputs, transport, db } = await setup();
      const firstRead = nextRead();
      try {
        required(transport.handler).onResponse?.();
        transport.result.resolve({ stopReason: "end_turn" });
        expect(await firstRead).toBe(0);
        if (action === "cancel") {
          expect(await session.execute({ type: "turn.cancel", turnId: turnId("t1") })).toEqual({
            ok: true,
            value: { cancellationRequested: true },
          });
          expect(transport.cancel).not.toHaveBeenCalled();
        } else if (action === "close") await session.close();
        else
          transport.options.onFault?.(new AntigravityTransportError("processExited", "ACP exited"));
        userStep(db, 0, "hello", "prompt");
        await completed(outputs);
        expect(terminal(outputs)).toMatchObject({
          outcome: { status: action === "fault" ? "failed" : "cancelled" },
        });
        expect(terminal(outputs)).not.toHaveProperty("nativeTurnRef");
        expect(terminal(outputs)).not.toHaveProperty("ephemeral");
        if (action !== "fault") expect(transport.cancel).not.toHaveBeenCalled();
      } finally {
        db.close();
      }
    },
  );

  it("settles a cancellation during usage collection without dropping the committed identity", async () => {
    const { session, outputs, transport, db } = await setup();
    const gate =
      deferred<
        Awaited<ReturnType<AntigravitySessionUsageTracker["collectNewTranscriptRequests"]>>
      >();
    const collect = vi
      .spyOn(AntigravitySessionUsageTracker.prototype, "collectNewTranscriptRequests")
      .mockReturnValueOnce(gate.promise);
    try {
      userStep(db, 0, "hello", "prompt");
      transport.result.resolve({ stopReason: "end_turn" });
      await vi.waitFor(() => expect(collect).toHaveBeenCalled());
      expect(await session.execute({ type: "turn.cancel", turnId: turnId("t1") })).toMatchObject({
        ok: true,
      });
      gate.resolve({ requests: [], timings: [], complete: true, usage: null });
      await completed(outputs);
      expect(terminal(outputs)).toMatchObject({
        nativeTurnRef: { nativeTurnKey: "turn-0" },
        outcome: { status: "cancelled", checkpoint: { checkpointId: "turn-0" } },
      });
      expect(transport.cancel).not.toHaveBeenCalled();
    } finally {
      gate.resolve({ requests: [], timings: [], complete: true, usage: null });
      db.close();
    }
  });

  it.each(["refusal", "cancelled"])(
    "preserves the native identity of a committed %s",
    async (stopReason) => {
      const { session, outputs, transport, db } = await setup();
      try {
        userStep(db, 0, "hello", "prompt");
        if (stopReason === "cancelled")
          await session.execute({ type: "turn.cancel", turnId: turnId("t1") });
        transport.result.resolve({ stopReason });
        await completed(outputs);
        expect(terminal(outputs)).toMatchObject({
          nativeTurnRef: { nativeTurnKey: "turn-0" },
          outcome: { status: stopReason === "refusal" ? "failed" : "cancelled" },
        });
      } finally {
        db.close();
      }
    },
  );

  it.each([false, true])(
    "does not claim the prior Turn's late commit (successor commits: %s)",
    async (commits) => {
      const { session, outputs, transport, db } = await setup();
      const firstCreatedAt = Date.now();
      try {
        transport.result.resolve({ stopReason: "end_turn" });
        await completed(outputs);
        expect(terminal(outputs)).toMatchObject({ ephemeral: true });
        transport.result = deferred();
        await start(session, [transport], "t2");
        await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
        // Native creation must be strictly after submission at millisecond precision.
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        // Both prompts have the same input; text equality alone cannot prove ownership.
        userStep(db, 0, "hello", "first");
        stampStep(db, 0, firstCreatedAt);
        answerStep(db, 1, "first answer", "first");
        const secondCreatedAt = Date.now();
        const firstRead = nextRead();
        transport.result.resolve({ stopReason: "end_turn" });
        expect(await firstRead).toBe(1);
        if (commits) {
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
          userStep(db, 2, "hello", "second");
          stampStep(db, 2, secondCreatedAt);
          answerStep(db, 3, "second answer", "second");
        }
        await completed(outputs, "t2");
        if (commits) {
          expect(terminal(outputs, "t2")).toMatchObject({
            nativeTurnRef: { nativeTurnKey: "turn-1" },
          });
        } else {
          expect(terminal(outputs, "t2")).not.toHaveProperty("nativeTurnRef");
        }
        const snapshot = await session.readSnapshot();
        assert(snapshot.ok);
        expect(snapshot.value.turns[0]).toMatchObject({
          nativeTurnRef: { nativeTurnKey: "turn-0" },
          items: [{ item: { text: "first answer" } }],
        });
      } finally {
        db.close();
      }
    },
  );

  it("does not claim a prior Turn's second late input when count advances by one", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      const firstInputAt = Date.now();
      userStep(db, 0, "first-a", "first");
      stampStep(db, 0, firstInputAt);
      const secondLateInputAt = Date.now();
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t1");
      expect(terminal(outputs, "t1")).toMatchObject({
        nativeTurnRef: { nativeTurnKey: "turn-0" },
      });

      transport.result = deferred();
      await start(session, [transport], "t2");
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      // Turn A's second native input commits late during Turn B while Turn B has not written yet.
      userStep(db, 1, "first-b", "first");
      stampStep(db, 1, secondLateInputAt);
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t2");
      expect(terminal(outputs, "t2")).not.toHaveProperty("nativeTurnRef");
      expect(terminal(outputs, "t2").outcome).not.toHaveProperty("checkpoint");
    } finally {
      db.close();
    }
  });

  it.each(["quick Stop", "tool-only output"])(
    "recovers live identity and Fork after %s without a committed input",
    async (previous) => {
      const { adapter, home, nativeRef, session, outputs, transport, db } = await setup();
      try {
        if (previous === "quick Stop") {
          await session.execute({ type: "turn.cancel", turnId: turnId("t1") });
          transport.result.resolve({ stopReason: "cancelled" });
        } else {
          required(transport.handler).onEvent({
            type: "tool.call",
            toolCallId: "call",
            name: "Tool",
          });
          required(transport.handler).onEvent({
            type: "tool.update",
            toolCallId: "call",
            status: "completed",
          });
          transport.result.resolve({ stopReason: "end_turn" });
        }
        await completed(outputs);
        expect(terminal(outputs)).not.toHaveProperty("nativeTurnRef");
        transport.result = deferred();
        await start(session, [transport], "t2");
        await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        userStep(db, 0, "hello", "second");
        stampStep(db, 0, Date.now());
        // Commit a generic tool without a planner reply.
        const tool = bytes(4, Buffer.concat([textField(1, "next"), textField(2, "Tool")]));
        db.prepare(
          "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (1, 132, 3, ?)",
        ).run(Buffer.concat([bytes(5, tool), bytes(140, bytes(2, textField(1, "result")))]));
        required(transport.handler).onEvent({
          type: "tool.call",
          toolCallId: "next",
          name: "Tool",
        });
        required(transport.handler).onEvent({
          type: "tool.update",
          toolCallId: "next",
          status: "completed",
        });
        transport.result.resolve({ stopReason: "end_turn" });
        await completed(outputs, "t2");
        const end = terminal(outputs, "t2");
        expect(end).toMatchObject({ nativeTurnRef: { nativeTurnKey: "turn-0" } });
        expect(await session.readSnapshot()).toMatchObject({
          ok: true,
          value: {
            turns: [{ nativeTurnRef: { nativeTurnKey: "turn-0" }, items: [expect.anything()] }],
          },
        });
        transport.result = deferred();
        await start(session, [transport], "t3");
        await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(3));
        userStep(db, 2, "hello", "third");
        expect(
          await adapter.open({
            kind: "fork",
            cwd: home,
            sourceRef: nativeRef,
            checkpoint: required(end.outcome.checkpoint),
          }),
        ).toMatchObject({ ok: true });
      } finally {
        db.close();
      }
    },
  );

  it("uses the last native input for a merged Turn and publishes a committed wake after it", async () => {
    const { session, outputs, transport, db } = await setup();
    const firstRead = nextRead();
    try {
      const createdAtMs = Date.now();
      required(transport.handler).onResponse?.();
      transport.result.resolve({ stopReason: "end_turn" });
      expect(await firstRead).toBe(0);
      db.exec("BEGIN IMMEDIATE");
      userStep(db, 0, "hel", "prompt");
      userStep(db, 1, "lo", "prompt");
      stampStep(db, 1, createdAtMs);
      answerStep(db, 2, "hello there", "prompt");
      systemStep(db, 3, "wake");
      answerStep(db, 4, "wake answer", "wake");
      transport.eventHandler?.({ type: "agent.text", text: "wake answer" });
      db.exec("COMMIT");
      await completed(outputs);
      expect(terminal(outputs)).toMatchObject({
        nativeTurnRef: { nativeTurnKey: "turn-1" },
        outcome: { checkpoint: { checkpointId: "turn-1" } },
      });
      await vi.waitFor(() => {
        expect(
          events(outputs).filter(
            ({ type }) => type === "turn.completed" || type === "turn.autonomous.completed",
          ),
        ).toMatchObject([
          { type: "turn.completed", turnId: "t1" },
          {
            type: "turn.autonomous.completed",
            snapshot: { nativeTurnRef: { nativeTurnKey: "wake-3" }, input: [] },
          },
        ]);
      });
      const snapshot = await session.readSnapshot();
      assert(snapshot.ok);
      expect(
        snapshot.value.turns.map(({ nativeTurnRef, input }) => [
          nativeTurnRef.nativeTurnKey,
          input,
        ]),
      ).toEqual([
        ["turn-1", [{ type: "text", text: "hello" }]],
        ["wake-3", []],
      ]);
    } finally {
      db.close();
    }
  });
});

describe("Antigravity idle wake Turns", () => {
  const wakes = (outputs: HarnessOutput[]) =>
    events(outputs).filter((event) => event.type === "turn.autonomous.completed");
  /** Lets the wall clock advance between native creation times and Adapter clock readings. */
  const moment = () => new Promise((resolve) => setTimeout(resolve, 10));

  async function setup(adapterOptions?: Partial<AntigravityAdapterOptions>) {
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-wake-"));
    directories.push(home);
    const { adapter, transports } = fixture({
      environment: { HOME: home, USERPROFILE: home },
      ...adapterOptions,
    });
    const { session, outputs } = await sessionOf(await adapter.open({ kind: "create", cwd: home }));
    const transport = await start(session, transports);
    const db = await createNativeHistoryDatabase(home, required(transport.sessionId));
    userStep(db, 0, "hello", "prompt");
    answerStep(db, 1, "hello there", "prompt");
    return { home, adapter, transports, session, outputs, transport, db };
  }

  it("proactively promotes a committed text-only reply to final_answer while a background command keeps the prompt open", async () => {
    const { session, outputs, transport, db } = await setup({
      replyBoundarySyncDelaysMs: [15, 30, 60],
    });
    try {
      db.prepare("DELETE FROM steps WHERE idx = 1").run();
      const handler = required(transport.handler);
      nativeToolCall(
        db,
        2,
        "Launching build...",
        "cmd-bg-1",
        "run_command",
        { command: "sleep 60" },
        "prompt",
      );
      handler.onEvent({ type: "agent.text", text: "Launching build..." });
      handler.onEvent({
        type: "tool.call",
        toolCallId: "cmd-bg-1",
        name: "run_command",
        kind: "execute",
        args: { command: "sleep 60" },
        status: "pending",
      });
      handler.onEvent({
        type: "tool.update",
        toolCallId: "cmd-bg-1",
        status: "completed",
        rawOutput: "Tool is running as a background task with task id: sess/task-1",
      });
      // Model posts a complete text-only reply while the background command holds session/prompt open.
      handler.onEvent({ type: "agent.text", text: "Block 1 complete, handoff to @Reviewer" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      answerStep(db, 4, "Block 1 complete, handoff to @Reviewer", "prompt");

      await vi.waitFor(() => {
        expect(
          events(outputs).some(
            (event) =>
              event.type === "item.completed" &&
              event.snapshot.item.type === "agentMessage" &&
              event.snapshot.item.text === "Block 1 complete, handoff to @Reviewer" &&
              event.snapshot.item.phase === "final_answer",
          ),
        ).toBe(true);
      });
      // Turn is still open waiting for the background command, yet reply #1 is already completed as final_answer.
      expect(events(outputs).some((event) => event.type === "turn.completed")).toBe(false);

      // Later the background task finishes, the model posts a second reply, and the prompt finally ends.
      answerStep(db, 6, "Block 2 complete", "prompt");
      handler.onEvent({ type: "agent.text", text: "Block 2 complete" });
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);

      const finalReplies = events(outputs)
        .filter(
          (event) =>
            event.type === "item.completed" &&
            event.snapshot.item.type === "agentMessage" &&
            event.snapshot.item.phase === "final_answer",
        )
        .map((event) => (event.type === "item.completed" ? event.snapshot.item.text : ""));
      expect(finalReplies).toEqual(["Block 1 complete, handoff to @Reviewer", "Block 2 complete"]);
      expectOneTerminalPerItem(outputs);
      await session.close();
    } finally {
      db.close();
    }
  });

  it("splits a completed planner reply before its late system wake commit", async () => {
    const { home, adapter, session, outputs, transport, db } = await setup();
    try {
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      const handler = required(transport.handler);
      const nativeRef = required(session.initialState.nativeRef);
      const inPromptAtMs = Date.now();
      handler.onEvent({ type: "agent.text", text: "hello there" });
      // The wake planner response is committed before its SYSTEM step.
      answerStep(db, 3, "WAKE_REPLY", "late-wake");
      stampStep(db, 3, inPromptAtMs);
      handler.onEvent({ type: "agent.text", text: "WAKE_REPLY" });
      systemStep(db, 2, "late-wake", "task_notification");
      stampStep(db, 2, inPromptAtMs);
      handler.onResponse?.();
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);

      const live = await session.readSnapshot();
      assert(live.ok);
      expect(live.value.turns[0]?.items).toMatchObject([
        { item: { text: "hello there", phase: "final_answer" } },
        { item: { text: "WAKE_REPLY", phase: "final_answer" } },
      ]);
      await session.close();
      const reopened = await adapter.open({ kind: "resume", cwd: home, nativeRef });
      assert(reopened.ok);
      const cold = await reopened.value.readSnapshot();
      assert(cold.ok);
      expect(cold.value.turns).toEqual(live.value.turns);
    } finally {
      db.close();
    }
  });

  it("keeps echoed Antigravity context out of streamed and reopened planner replies", async () => {
    const { home, adapter, session, outputs, transport, db } = await setup();
    try {
      const handler = required(transport.handler);
      const nativeRef = required(session.initialState.nativeRef);
      const header = "\nCHARACTER_LIMIT_HINT\nuser\n";
      const request =
        "<USER_REQUEST>\n[watch] done\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>";
      const system =
        "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nnotice\n</SYSTEM_MESSAGE>";
      const example = "Example:\n```text" + header + request + "\n```\nCHARACTER_LIMIT_HINT";
      const expected = ["hello there", "First.", "Second.", example];
      handler.onEvent({ type: "agent.text", text: "hello there" });
      // SQLite may already contain the entire response before ACP delivers the first chunk.
      const chunks = [
        "First.\nCHAR",
        "ACTER_LIMIT_HINT\nuser\n",
        request.slice(0, 6),
        request.slice(6),
        "\n" + request,
      ];
      answerStep(db, 2, chunks.join(""), "prompt");
      for (const text of chunks) {
        handler.onEvent({ type: "agent.text", text });
      }
      const second = ("Second." + header + system).replaceAll("\n", "\r\n");
      handler.onEvent({ type: "agent.text", text: second });
      answerStep(db, 3, second, "prompt");
      answerStep(db, 4, example, "prompt");
      handler.onEvent({ type: "agent.text", text: example });
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);

      const deltas = events(outputs).flatMap((event) =>
        event.type === "item.updated" && event.update.type === "text.append"
          ? [event.update.text]
          : [],
      );
      expect.soft(deltas.join("")).toEqual(expected.join(""));
      const replies = events(outputs).flatMap((event) =>
        event.type === "item.completed" && event.snapshot.item.type === "agentMessage"
          ? [event.snapshot.item]
          : [],
      );
      expect.soft(replies).toMatchObject(expected.map((text) => ({ text, phase: "final_answer" })));
      expectOneTerminalPerItem(outputs);
      await session.close();
      const reopened = await adapter.open({ kind: "resume", cwd: home, nativeRef });
      assert(reopened.ok);
      const cold = await reopened.value.readSnapshot();
      assert(cold.ok);
      expect(cold.value.turns[0]?.items).toMatchObject(
        expected.map((text) => ({ item: { text, phase: "final_answer" } })),
      );
    } finally {
      db.close();
    }
  });

  it.each(["immediate", "after reasoning", "first line", "first line CRLF"])(
    "keeps replies separate after a context-only response (%s)",
    async (scenario) => {
      const { outputs, transport, db } = await setup();
      try {
        const handler = required(transport.handler);
        handler.onEvent({ type: "agent.text", text: "hello there" });
        const prefix = scenario.startsWith("first line") ? "" : "\n";
        const echo = (
          prefix + "CHARACTER_LIMIT_HINT\nuser\n<USER_REQUEST>\ntask\n</USER_REQUEST>"
        ).replaceAll("\n", scenario.endsWith("CRLF") ? "\r\n" : "\n");
        for (const text of [echo.slice(0, 4), echo.slice(4)]) {
          handler.onEvent({ type: "agent.text", text });
        }
        if (scenario === "after reasoning") {
          handler.onEvent({ type: "agent.thought", text: "moving on" });
        }
        answerStep(db, 2, echo, "prompt");
        answerStep(db, 3, "Second.", "prompt");
        handler.onEvent({ type: "agent.text", text: "Second." });
        answerStep(db, 4, "Third.", "prompt");
        handler.onEvent({ type: "agent.text", text: "Third." });
        transport.result.resolve({ stopReason: "end_turn" });
        await completed(outputs);
        expectOneTerminalPerItem(outputs);
        const replies = events(outputs).flatMap((event) =>
          event.type === "item.completed" && event.snapshot.item.type === "agentMessage"
            ? [[event.snapshot.item.text, event.snapshot.item.phase]]
            : [],
        );
        expect(replies).toEqual([
          ["hello there", "final_answer"],
          ["", undefined],
          ["Second.", "final_answer"],
          ["Third.", "final_answer"],
        ]);
      } finally {
        db.close();
      }
    },
  );

  it("steps past a closed whitespace planner reply instead of merging later replies", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      db.prepare("DELETE FROM steps WHERE idx = 1").run();
      const handler = required(transport.handler);
      // A whitespace-only planner response before a tool. The live path still opens an
      // agentMessage Item for it, and the tool boundary completes that Item.
      nativeToolCall(db, 2, " ", "tool-1", "run_command", { command: "ls" }, "prompt");
      handler.onEvent({ type: "agent.text", text: " " });
      handler.onEvent({
        type: "tool.call",
        toolCallId: "tool-1",
        name: "run_command",
        kind: "execute",
        args: { command: "ls" },
        status: "pending",
      });
      handler.onEvent({
        type: "tool.update",
        toolCallId: "tool-1",
        status: "completed",
        rawOutput: "ok",
      });
      // Neither reply is separated by a tool, steer, or reasoning boundary, so only the
      // boundary cursors can keep FIRST and SECOND apart.
      answerStep(db, 4, "FIRST", "prompt");
      handler.onEvent({ type: "agent.text", text: "FIRST" });
      answerStep(db, 6, "SECOND", "prompt");
      handler.onEvent({ type: "agent.text", text: "SECOND" });
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);

      const replies = events(outputs)
        .filter(
          (event) => event.type === "item.completed" && event.snapshot.item.type === "agentMessage",
        )
        .map((event) => (event.type === "item.completed" ? event.snapshot.item.text : ""));
      expect(replies).toEqual([" ", "FIRST", "SECOND"]);
      expectOneTerminalPerItem(outputs);

      const live = await session.readSnapshot();
      assert(live.ok);
      const liveReplies = live.value.turns.flatMap(({ items }) =>
        items.flatMap(({ item }) =>
          item.type === "agentMessage"
            ? [{ text: item.text, ...(item.phase ? { phase: item.phase } : {}) }]
            : [],
        ),
      );
      expect(liveReplies).toEqual([
        { text: " " },
        { text: "FIRST", phase: "final_answer" },
        { text: "SECOND", phase: "final_answer" },
      ]);
    } finally {
      db.close();
    }
  });

  it("does not promote a transition sentence before a native tool call", async () => {
    const { home, adapter, session, outputs, transport, db } = await setup();
    try {
      db.prepare("DELETE FROM steps WHERE idx = 1").run();
      nativeToolCall(db, 2, "Checking code.", "tool-1", "run_command", { command: "ls" }, "prompt");
      answerStep(db, 4, "FINAL_REPLY", "prompt");
      const handler = required(transport.handler);
      handler.onEvent({ type: "agent.text", text: "Checking code." });
      handler.onEvent({
        type: "tool.call",
        toolCallId: "tool-1",
        name: "run_command",
        kind: "execute",
        args: { command: "ls" },
        status: "pending",
      });
      handler.onEvent({
        type: "tool.update",
        toolCallId: "tool-1",
        status: "completed",
        rawOutput: "ok",
      });
      handler.onEvent({ type: "agent.text", text: "FINAL_REPLY" });
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);

      const completedItems = events(outputs)
        .filter(
          (event) => event.type === "item.completed" && event.snapshot.item.type === "agentMessage",
        )
        .map((event) => (event.type === "item.completed" ? event.snapshot.item : undefined));
      expect(completedItems).toMatchObject([
        { text: "Checking code." },
        { text: "FINAL_REPLY", phase: "final_answer" },
      ]);
      expect(completedItems[0]).not.toHaveProperty("phase");
      expectOneTerminalPerItem(outputs);
      expect(events(outputs).filter((event) => event.type === "turn.completed")).toHaveLength(1);

      const liveSnapshot = await session.readSnapshot();
      assert(liveSnapshot.ok);
      const liveReplies = liveSnapshot.value.turns.flatMap(({ items }) =>
        items.flatMap(({ item }) =>
          item.type === "agentMessage"
            ? [{ text: item.text, ...(item.phase ? { phase: item.phase } : {}) }]
            : [],
        ),
      );
      expect(liveReplies).toEqual([
        { text: "Checking code." },
        { text: "FINAL_REPLY", phase: "final_answer" },
      ]);
      const nativeRef = required(session.initialState.nativeRef);
      await session.close();
      const reopened = await adapter.open({ kind: "resume", cwd: home, nativeRef });
      assert(reopened.ok);
      const coldSnapshot = await reopened.value.readSnapshot();
      assert(coldSnapshot.ok);
      const coldReplies = coldSnapshot.value.turns.flatMap(({ items }) =>
        items.flatMap(({ item }) =>
          item.type === "agentMessage"
            ? [{ text: item.text, ...(item.phase ? { phase: item.phase } : {}) }]
            : [],
        ),
      );
      expect(coldReplies).toEqual(liveReplies);
    } finally {
      db.close();
    }
  });

  it("completes a reply once across reasoning and steer", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      db.prepare("DELETE FROM steps WHERE idx = 1").run();
      const handler = required(transport.handler);
      handler.onEvent({ type: "agent.text", text: "FIRST" });
      handler.onEvent({ type: "agent.thought", text: "thinking" });
      answerStep(db, 2, "FIRST", "prompt");
      expect(
        await session.execute({
          type: "turn.steer",
          turnId: turnId("t1"),
          input: [{ type: "text", text: "steer" }],
        }),
      ).toEqual({ ok: true, value: { accepted: true } });
      handler.onEvent({ type: "agent.text", text: "SECOND" });
      answerStep(db, 3, "SECOND", "prompt");
      handler.onResponse?.();
      transport.result.resolve({ stopReason: "end_turn" });
      required(transport.steerResults[0]).resolve({ stopReason: "end_turn" });
      await completed(outputs);

      const completedItems = events(outputs)
        .filter(
          (event) => event.type === "item.completed" && event.snapshot.item.type === "agentMessage",
        )
        .map((event) => (event.type === "item.completed" ? event.snapshot.item : undefined));
      expect(completedItems).toMatchObject([
        { text: "FIRST", phase: "final_answer" },
        { text: "SECOND", phase: "final_answer" },
      ]);
      expectOneTerminalPerItem(outputs);
      expect(events(outputs).filter((event) => event.type === "turn.completed")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("completes a reply once when native confirmation arrives after reasoning", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      db.prepare("DELETE FROM steps WHERE idx = 1").run();
      const handler = required(transport.handler);
      handler.onEvent({ type: "agent.text", text: "FIRST" });
      handler.onEvent({ type: "agent.thought", text: "thinking" });
      answerStep(db, 2, "FIRST", "prompt");
      handler.onEvent({ type: "agent.text", text: "SECOND" });
      answerStep(db, 3, "SECOND", "prompt");
      handler.onResponse?.();
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);

      const completedItems = events(outputs)
        .filter(
          (event) => event.type === "item.completed" && event.snapshot.item.type === "agentMessage",
        )
        .map((event) => (event.type === "item.completed" ? event.snapshot.item : undefined));
      expect(completedItems).toMatchObject([
        { text: "FIRST", phase: "final_answer" },
        { text: "SECOND", phase: "final_answer" },
      ]);
      expectOneTerminalPerItem(outputs);
      expect(events(outputs).filter((event) => event.type === "turn.completed")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("keeps pre-submit idle output as separate final replies on the preceding native Turn", async () => {
    const { home, adapter, session, outputs, transport, db } = await setup();
    try {
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);
      const usageGate =
        deferred<
          Awaited<ReturnType<AntigravitySessionUsageTracker["collectNewTranscriptRequests"]>>
        >();
      const collect = vi
        .spyOn(AntigravitySessionUsageTracker.prototype, "collectNewTranscriptRequests")
        .mockReturnValueOnce(usageGate.promise);
      const refresh = session.refreshUsage?.();
      await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
      transport.result = deferred();
      await start(session, [transport], "t2");
      // Same run ID as the first prompt, not a new autonomous wake.
      systemStep(db, 2, "prompt");
      answerStep(db, 3, "late reply", "prompt");
      transport.eventHandler?.({ type: "agent.text", text: "late reply" });
      usageGate.resolve({ requests: [], timings: [], complete: true, usage: null });
      await refresh;
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t2");
      expect(wakes(outputs)).toEqual([]);
      expect(events(outputs).some(({ type }) => type === "item.background.started")).toBe(false);
      const snapshot = await session.readSnapshot();
      expect(snapshot).toMatchObject({
        ok: true,
        value: {
          turns: [
            {
              input: [{ text: "hello" }],
              items: [
                { item: { text: "hello there", phase: "final_answer" } },
                { item: { text: "late reply", phase: "final_answer" } },
              ],
            },
          ],
        },
      });
      const nativeRef = required(session.initialState.nativeRef);
      await session.close();
      const reopened = await adapter.open({ kind: "resume", cwd: home, nativeRef });
      assert(reopened.ok);
      const cold = await reopened.value.readSnapshot();
      assert(snapshot.ok && cold.ok);
      expect(cold.value.turns).toEqual(snapshot.value.turns);
    } finally {
      db.close();
    }
  });

  it("does not assign orphan idle output to a cancelled pre-submit successor or its predecessor", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);
      const usageGate =
        deferred<
          Awaited<ReturnType<AntigravitySessionUsageTracker["collectNewTranscriptRequests"]>>
        >();
      const collect = vi
        .spyOn(AntigravitySessionUsageTracker.prototype, "collectNewTranscriptRequests")
        .mockReturnValueOnce(usageGate.promise);
      const refresh = session.refreshUsage?.();
      await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce());
      await start(session, [transport], "cancel-before-submit");
      expect(
        await session.execute({ type: "turn.cancel", turnId: turnId("cancel-before-submit") }),
      ).toEqual({ ok: true, value: { cancellationRequested: true } });
      usageGate.resolve({ requests: [], timings: [], complete: true, usage: null });
      await refresh;
      await completed(outputs, "cancel-before-submit");
      transport.eventHandler?.({ type: "agent.text", text: "orphan" });
      await setImmediate();
      expect(wakes(outputs)).toEqual([]);
      expect(events(outputs).some(({ type }) => type === "item.background.started")).toBe(false);
    } finally {
      await session.close();
      db.close();
    }
  });

  it("publishes committed idle output once, with the same identity and items as cold history", async () => {
    const { home, adapter, session, outputs, transport, db } = await setup();
    try {
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);
      systemStep(db, 2, "wake");
      systemStep(db, 3, "wake");
      transport.eventHandler?.({ type: "agent.thought", text: "wake in progress" });
      expect(wakes(outputs)).toEqual([]);
      answerStep(db, 4, "wake answer", "wake");
      // No ACP stop response is sent for a wake, and no new user prompt is needed.
      await vi.waitFor(() => expect(wakes(outputs)).toHaveLength(1));
      expect(wakes(outputs)[0]?.snapshot).toMatchObject({
        input: [],
        nativeTurnRef: { nativeTurnKey: "wake-2" },
        items: [{ item: { type: "agentMessage", text: "wake answer" } }],
      });
      expect(events(outputs).some(({ type }) => type === "item.background.started")).toBe(false);
      transport.eventHandler?.({ type: "agent.text", text: "wake answer" });
      transport.result = deferred();
      await start(session, [transport], "t2");
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
      userStep(db, 5, "next", "next");
      answerStep(db, 6, "next answer", "next");
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t2");
      expect(events(outputs)).toContainEqual(
        expect.objectContaining({
          type: "turn.completed",
          turnId: "t2",
          nativeTurnRef: expect.objectContaining({ nativeTurnKey: "turn-1" }),
        }),
      );
      const nativeRef = required(session.initialState.nativeRef);
      await session.close();
      const reopened = await adapter.open({ kind: "resume", cwd: home, nativeRef });
      assert(reopened.ok);
      const snapshot = await reopened.value.readSnapshot();
      assert(snapshot.ok);
      expect(snapshot.value.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual([
        "turn-0",
        "wake-2",
        "turn-1",
      ]);
      expect(snapshot.value.turns[0]?.items.map(({ item }) => item)).toMatchObject([
        { text: "hello there" },
      ]);
      expect(wakes(outputs).map((event) => event.snapshot)).toEqual([snapshot.value.turns[1]]);
    } finally {
      db.close();
    }
  });

  it("does not republish a wake that streamed inside the active prompt", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);
      transport.result = deferred();
      await start(session, [transport], "t2");
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
      const handler = required(transport.handler);
      // agy keeps the prompt open across a scheduled wake, whose output streams into t2.
      handler.onEvent({ type: "agent.text", text: "first report" });
      const firstAtMs = Date.now();
      systemStep(db, 2, "first-wake");
      answerStep(db, 3, "first report", "first-wake");
      stampStep(db, 2, firstAtMs);
      const lateAtMs = Date.now();
      handler.onResponse?.();
      // A wake that starts only after the wire response is idle output, not part of t2.
      const idleAtMs = Date.now() + 1;
      await moment();
      userStep(db, 4, "next", "next");
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t2");
      expect(
        events(outputs).filter((event) => event.type === "item.completed" && event.turnId === "t2"),
      ).toMatchObject([{ snapshot: { item: { type: "agentMessage", text: "first report" } } }]);
      expect(wakes(outputs)).toEqual([]);
      // The second wake also started before the response; its commit lands after t2 completed.
      systemStep(db, 5, "late-wake");
      answerStep(db, 6, "late report", "late-wake");
      stampStep(db, 5, lateAtMs);
      systemStep(db, 7, "idle-wake");
      answerStep(db, 8, "idle report", "idle-wake");
      stampStep(db, 7, idleAtMs);
      transport.eventHandler?.({ type: "agent.text", text: "idle report" });
      await vi.waitFor(() => expect(wakes(outputs)).toHaveLength(1));
      expect(wakes(outputs).map(({ snapshot }) => snapshot.nativeTurnRef.nativeTurnKey)).toEqual([
        "wake-7",
      ]);
    } finally {
      await session.close();
      db.close();
    }
  });

  it("publishes only the idle wake when commits land while a later prompt is in flight", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);
      // The idle wake starts after that response; its notification begins the commit poll.
      await moment();
      const idleAtMs = Date.now();
      transport.eventHandler?.({ type: "agent.text", text: "idle report" });
      transport.result = deferred();
      await moment();
      await start(session, [transport], "t2");
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
      const inPromptAtMs = Date.now();
      // Both wakes reach SQLite while t2's prompt still awaits its response.
      systemStep(db, 2, "idle-wake");
      stampStep(db, 2, idleAtMs);
      answerStep(db, 3, "idle report", "idle-wake");
      userStep(db, 4, "next", "next");
      systemStep(db, 5, "in-prompt");
      stampStep(db, 5, inPromptAtMs);
      answerStep(db, 6, "in-prompt report", "in-prompt");
      required(transport.handler).onEvent({ type: "agent.text", text: "in-prompt report" });
      await vi.waitFor(() => expect(wakes(outputs)).toHaveLength(1));
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t2");
      expect(wakes(outputs).map(({ snapshot }) => snapshot.nativeTurnRef.nativeTurnKey)).toEqual([
        "wake-2",
      ]);
    } finally {
      db.close();
    }
  });

  it("publishes an idle wake that started between prompts even when committed after the later prompt responds", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);
      // An idle wake starts between t1's response and t2's submission, then commits only after t2 responds.
      await moment();
      const idleAtMs = Date.now();
      await moment();
      transport.result = deferred();
      await start(session, [transport], "t2");
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
      const inPromptAtMs = Date.now();
      required(transport.handler).onEvent({ type: "agent.text", text: "in-prompt report" });
      required(transport.handler).onResponse?.();
      await moment();
      userStep(db, 2, "next", "next");
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t2");
      expect(wakes(outputs)).toEqual([]);
      // Both wakes reach SQLite after t2 has already responded and completed.
      systemStep(db, 3, "idle-wake");
      stampStep(db, 3, idleAtMs);
      answerStep(db, 4, "idle report", "idle-wake");
      systemStep(db, 5, "in-prompt");
      stampStep(db, 5, inPromptAtMs);
      answerStep(db, 6, "in-prompt report", "in-prompt");
      transport.eventHandler?.({ type: "agent.text", text: "idle report" });
      await vi.waitFor(() => expect(wakes(outputs)).toHaveLength(1));
      expect(wakes(outputs).map(({ snapshot }) => snapshot.nativeTurnRef.nativeTurnKey)).toEqual([
        "wake-3",
      ]);
      const snapshot = await session.readSnapshot();
      assert(snapshot.ok);
      expect(
        snapshot.value.turns.map(({ nativeTurnRef, items }) => ({
          key: nativeTurnRef.nativeTurnKey,
          texts: items.map(({ item }) => (item.type === "agentMessage" ? item.text : item.type)),
        })),
      ).toEqual([
        { key: "turn-0", texts: ["hello there"] },
        { key: "turn-1", texts: ["in-prompt report"] },
        { key: "wake-3", texts: ["idle report"] },
      ]);
    } finally {
      await session.close();
      db.close();
    }
  });

  it("keeps polling after a notification whose wake has not reached SQLite", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);
      systemStep(db, 2, "first-wake");
      answerStep(db, 3, "first answer", "first-wake");
      // At the first poll only A exists; B's sole notification precedes even its system step.
      transport.eventHandler?.({ type: "agent.text", text: "second answer" });
      await vi.waitFor(() => expect(wakes(outputs)).toHaveLength(1));
      expect(wakes(outputs)[0]?.snapshot.nativeTurnRef.nativeTurnKey).toBe("wake-2");
      systemStep(db, 4, "second-wake");
      answerStep(db, 5, "second answer", "second-wake");
      await vi.waitFor(() =>
        expect(wakes(outputs).map(({ snapshot }) => snapshot.nativeTurnRef.nativeTurnKey)).toEqual([
          "wake-2",
          "wake-4",
        ]),
      );
    } finally {
      await session.close();
      db.close();
    }
  });

  it("accepts a new prompt while an idle tool wake is not ready to publish", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);
      systemStep(db, 2, "wake");
      transport.eventHandler?.({ type: "tool.call", toolCallId: "shell", name: "run_command" });
      transport.result = deferred();
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t2"),
          input: [{ type: "text", text: "next" }],
        }),
      ).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
      expect(wakes(outputs)).toEqual([]);
      userStep(db, 4, "next", "next");
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t2");
      expect(wakes(outputs)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("publishes only the independent wake after the wire response, not a Plan continuation", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      const handler = required(transport.handler);
      planModeSwitch(db, 2, "prompt", "execute");
      answerStep(db, 5, "Execution reply", "execute");
      handler.onEvent({ type: "tool.call", toolCallId: "plan-2", name: "exit_plan_mode" });
      handler.onEvent({ type: "tool.update", toolCallId: "plan-2", status: "completed" });
      handler.onEvent({ type: "agent.text", text: "Execution reply" });
      handler.onResponse?.();
      systemStep(db, 6, "wake", "task_notification");
      answerStep(db, 7, "Wake reply", "wake");
      transport.eventHandler?.({ type: "agent.text", text: "Wake reply" });
      expect(wakes(outputs)).toEqual([]);
      transport.result.resolve({ stopReason: "end_turn" });
      await vi.waitFor(() =>
        expect(wakes(outputs).map(({ snapshot }) => snapshot.nativeTurnRef.nativeTurnKey)).toEqual([
          "wake-6",
        ]),
      );
      const all = events(outputs);
      expect(
        all.filter(({ type }) => type === "turn.completed" || type === "turn.autonomous.completed"),
      ).toMatchObject([
        { type: "turn.completed", turnId: "t1", nativeTurnRef: { nativeTurnKey: "turn-0" } },
        {
          type: "turn.autonomous.completed",
          snapshot: { nativeTurnRef: { nativeTurnKey: "wake-6" } },
        },
      ]);
      expect(all).toContainEqual(
        expect.objectContaining({
          type: "item.completed",
          turnId: "t1",
          snapshot: expect.objectContaining({
            item: expect.objectContaining({ text: "Execution reply" }),
          }),
        }),
      );
      const snapshot = await session.readSnapshot();
      assert(snapshot.ok);
      expect(snapshot.value.turns.map(({ nativeTurnRef }) => nativeTurnRef.nativeTurnKey)).toEqual([
        "turn-0",
        "wake-6",
      ]);
      expect(wakes(outputs)[0]?.snapshot).toEqual(snapshot.value.turns[1]);
      await session.close();
    } finally {
      db.close();
    }
  });

  it("emits committed passive compaction checkpoints during a live turn and deduplicates at turn end", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      // Unrelated wake checkpoint committed before or with another run_id must not leak
      systemStep(db, 2, "wake-other");
      checkpointStep(db, 3, { status: 3, run: "wake-other" });
      // Foreground turn starts with user input and commits a passive checkpoint mid-turn
      userStep(db, 4, "hello", "fg-run");
      checkpointStep(db, 5, { status: 3, run: "fg-run", summary: "Compacted" });
      transport.eventHandler?.({ type: "usage.context", used: 12_000, size: 200_000 });
      await vi.waitFor(() =>
        expect(
          events(outputs).filter(
            (event) =>
              event.type === "item.completed" && event.snapshot.item.type === "contextCompaction",
          ),
        ).toHaveLength(1),
      );
      // Only the foreground Plan continuation's checkpoint belongs to this ACP prompt.
      planModeSwitch(db, 6, "fg-run", "execute");
      checkpointStep(db, 9, { status: 7, run: "execute", error: "Compaction failed" });
      systemStep(db, 10, "wake", "agent_message");
      planModeSwitch(db, 11, "wake", "wake-execute");
      checkpointStep(db, 14, { status: 3, run: "wake-execute" });
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t1");
      const all = events(outputs);
      const started = all.filter(
        (event) => event.type === "item.started" && event.item.type === "contextCompaction",
      );
      const done = all.filter(
        (event) =>
          event.type === "item.completed" && event.snapshot.item.type === "contextCompaction",
      );
      expect(started).toHaveLength(2);
      expect(done).toMatchObject([
        {
          type: "item.completed",
          turnId: "t1",
          snapshot: {
            item: { type: "contextCompaction", itemId: "checkpoint-5" },
            outcome: { status: "succeeded" },
          },
        },
        {
          type: "item.completed",
          turnId: "t1",
          snapshot: {
            item: { type: "contextCompaction", itemId: "checkpoint-9" },
            outcome: {
              status: "failed",
              error: { code: "nativeFailure", message: "Compaction failed", retryable: false },
            },
          },
        },
      ]);
      const turnDoneIndex = all.findIndex(
        (event) => event.type === "turn.completed" && event.turnId === "t1",
      );
      const lastCompactionIndex = all.findLastIndex(
        (event) =>
          event.type === "item.completed" && event.snapshot.item.type === "contextCompaction",
      );
      expect(lastCompactionIndex).toBeLessThan(turnDoneIndex);
      await session.close();
    } finally {
      db.close();
    }
  });

  it("clears stale context usage after succeeded compaction until a later planner response reports new usage", async () => {
    const { home, session, outputs, transport, db } = await setup();
    const latestUsage = () =>
      events(outputs)
        .filter((event) => event.type === "session.usage.changed")
        .at(-1)?.usage;
    try {
      const sessionId = required(transport.sessionId);
      const log = path.join(
        home,
        ".gemini/antigravity-cli/brain",
        sessionId,
        ".system_generated/logs/transcript.jsonl",
      );
      await mkdir(path.dirname(log), { recursive: true });
      await writeFile(
        log,
        `${JSON.stringify({
          type: "PLANNER_RESPONSE",
          status: "DONE",
          step_index: 1,
          model: "gemini-4-neon-xhigh",
          input_tokens: 2_382,
          cache_read_tokens: 338_741,
          output_tokens: 890,
        })}\n`,
      );
      // Turn 1 settles with pre-compaction context usage.
      transport.eventHandler?.({ type: "usage.context", used: 342_013, size: 512_000 });
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t1");
      expect(latestUsage()).toMatchObject({
        totalTokens: 342_013,
        contextUsedTokens: 342_013,
        contextWindowTokens: 512_000,
      });

      // Turn 2: failed compaction must NOT clear existing context usage.
      transport.result = deferred();
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t2"),
          input: [{ type: "text", text: "/compact" }],
        }),
      ).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
      userStep(db, 2, "/compact", "compact-fail");
      checkpointStep(db, 3, { status: 7, run: "compact-fail", error: "Compaction failed" });
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t2");
      expect(
        events(outputs).some(
          (event) =>
            event.type === "item.completed" &&
            event.turnId === "t2" &&
            event.snapshot.item.type === "contextCompaction" &&
            event.snapshot.outcome.status === "failed",
        ),
      ).toBe(true);
      expect(latestUsage()).toMatchObject({
        contextUsedTokens: 342_013,
        contextWindowTokens: 512_000,
      });

      // Turn 3: succeeded /compact clears stale context usage (even when CHECKPOINT itself emits usage_update)
      // while keeping cumulative session token totals.
      transport.result = deferred();
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t3"),
          input: [{ type: "text", text: "/compact" }],
        }),
      ).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(3));
      userStep(db, 4, "/compact", "compact-ok");
      checkpointStep(db, 5, { status: 3, run: "compact-ok", summary: "Compacted" });
      transport.eventHandler?.({ type: "usage.context", used: 346_954, size: 512_000 });
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t3");
      expect(
        events(outputs).some(
          (event) =>
            event.type === "item.completed" &&
            event.turnId === "t3" &&
            event.snapshot.item.type === "contextCompaction" &&
            event.snapshot.outcome.status === "succeeded",
        ),
      ).toBe(true);
      const afterCompact = latestUsage();
      expect(afterCompact).toMatchObject({ totalTokens: 342_013 });
      expect(afterCompact?.contextUsedTokens).toBeUndefined();
      expect(afterCompact?.contextWindowTokens).toBeUndefined();
      expect(afterCompact?.contextUsagePercent).toBeUndefined();

      // Turn 4: passive compaction followed by a DONE planner response in the same turn keeps the new post-compaction usage.
      transport.result = deferred();
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t4"),
          input: [{ type: "text", text: "continue" }],
        }),
      ).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(4));
      userStep(db, 6, "continue", "passive-ok");
      checkpointStep(db, 7, { status: 3, run: "passive-ok", summary: "Auto compacted" });
      answerStep(db, 8, "Resumed after compaction", "passive-ok");
      transport.eventHandler?.({ type: "usage.context", used: 20_115, size: 512_000 });
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t4");
      expect(
        events(outputs).some(
          (event) =>
            event.type === "item.completed" &&
            event.turnId === "t4" &&
            event.snapshot.item.type === "contextCompaction" &&
            event.snapshot.outcome.status === "succeeded",
        ),
      ).toBe(true);
      expect(latestUsage()).toMatchObject({
        contextUsedTokens: 20_115,
        contextWindowTokens: 512_000,
      });

      await session.close();
    } finally {
      db.close();
    }
  });

  it("requires a fresh native user step for a confirmed steer, even for repeated text", async () => {
    const { session, transport, outputs, db } = await setup();
    try {
      // Legacy Hosts read the cached property or query without requesting a receipt.
      expect(session.capabilities.confirmedSteer).toBeUndefined();
      expect((await session.readCapabilities?.())?.confirmedSteer).toBeUndefined();
      await expect(
        session.readCapabilities?.({ requireConfirmation: true }),
      ).resolves.toMatchObject({
        steer: true,
        confirmedSteer: "text",
      });
      expect((await session.readCapabilities?.())?.confirmedSteer).toBeUndefined();
      const steer = session.execute({
        type: "turn.steer",
        turnId: turnId("t1"),
        requireConfirmation: true,
        input: [{ type: "text", text: "hello" }],
      });
      transport.result.resolve({ stopReason: "end_turn" });
      // Neither the pre-existing "hello" nor the end of the superseded prompt is a receipt.
      expect(await Promise.race([steer, setImmediate("pending")])).toBe("pending");
      userStep(db, 2, "hello", "steered");
      await expect(steer).resolves.toEqual({ ok: true, value: { accepted: true } });
      required(transport.steerResults[0]).resolve({ stopReason: "end_turn" });
      await completed(outputs);
    } finally {
      await session.close();
      db.close();
    }
  });

  it("refuses a confirmed steer without a readable boundary before submitting it", async () => {
    const { session, transport, db } = await setup();
    try {
      // An unrelated step is visible but the first prompt has not committed its input yet.
      db.exec("DELETE FROM steps WHERE step_type = 14");
      const result = session.execute({
        type: "turn.steer",
        turnId: turnId("t1"),
        requireConfirmation: true,
        input: [{ type: "text", text: "hello" }],
      });
      // The original prompt with identical text finally arrives. This is not a steer receipt.
      userStep(db, 2, "hello", "original");
      await expect(result).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
      expect(transport.steer).not.toHaveBeenCalled();
    } finally {
      await session.close();
      db.close();
    }
  });

  it("leaves a failed prompt unconfirmed after submission instead of enabling a replay", async () => {
    const { session, transport, outputs, db } = await setup();
    try {
      const steer = session.execute({
        type: "turn.steer",
        turnId: turnId("t1"),
        requireConfirmation: true,
        input: [{ type: "text", text: "correction" }],
      });
      transport.result.resolve({ stopReason: "end_turn" });
      userStep(db, 2, "unrelated input", "other");
      required(transport.steerResults[0]).reject(new Error("late failure"));
      await expect(steer).rejects.toThrow(/confirm/i);
      await completed(outputs);
    } finally {
      await session.close();
      db.close();
    }
  });

  it("steers an active prompt via concurrent session/prompt without cancelling background work", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      expect(session.capabilities.steer).toBe(true);
      const handler = required(transport.handler);
      handler.onEvent({ type: "agent.text", text: "waiting on timer" });
      // A pending approval from the superseded prompt closes cleanly when steer is accepted.
      const stalePermission = handler.onPermission({
        sessionId: required(transport.sessionId),
        toolCall: { toolCallId: "perm-1", title: "Run command" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      });
      await vi.waitFor(() =>
        expect(outputs.some((output) => output.kind === "interaction")).toBe(true),
      );
      const steered = await session.execute({
        type: "turn.steer",
        turnId: turnId("t1"),
        input: [{ type: "text", text: "follow-up B" }],
      });
      expect(steered).toEqual({ ok: true, value: { accepted: true } });
      expect(await stalePermission).toEqual({ outcome: { outcome: "cancelled" } });
      expect(events(outputs)).toContainEqual(
        expect.objectContaining({ type: "interaction.closed", reason: "cancelled" }),
      );
      expect(transport.cancel).not.toHaveBeenCalled();
      expect(transport.steer).toHaveBeenCalledWith([{ type: "text", text: "follow-up B" }]);
      // The superseded initial prompt settles immediately; the Host Turn must remain open.
      transport.result.resolve({
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 5, cachedWriteTokens: 2, totalTokens: 15 },
      });
      await setImmediate();
      expect(session.capabilities.steer).toBe(true);
      expect(events(outputs).some((event) => event.type === "turn.completed")).toBe(false);
      handler.onEvent({ type: "agent.text", text: "reply B" });
      userStep(db, 2, "follow-up B", "run-b");
      handler.onResponse?.();
      expect(session.capabilities.steer).toBe(false);
      // Late steer after the wire response is refused so Host can start a fresh Turn.
      expect(
        await session.execute({
          type: "turn.steer",
          turnId: turnId("t1"),
          input: [{ type: "text", text: "too late" }],
        }),
      ).toMatchObject({ ok: false, error: { code: "invalidState" } });
      // Omitting cachedWriteTokens on the second prompt keeps merged cacheWriteInputTokens unknown.
      required(transport.steerResults[0]).resolve({
        stopReason: "end_turn",
        usage: { inputTokens: 20, outputTokens: 7, totalTokens: 27 },
      });
      await completed(outputs, "t1");
      expect(session.capabilities.steer).toBe(false);
      const done = events(outputs).find(
        (event) => event.type === "turn.completed" && event.turnId === "t1",
      );
      expect(done).toMatchObject({
        type: "turn.completed",
        turnId: "t1",
        outcome: { status: "succeeded" },
        nativeTurnRef: { nativeTurnKey: "turn-1" },
      });
      const finalUsage = events(outputs).findLast(
        (event) => event.type === "session.usage.changed" && event.observedForTurnId === "t1",
      );
      expect(finalUsage).toMatchObject({
        usage: { inputTokens: 30, outputTokens: 12, totalTokens: 42 },
      });
      expect(
        finalUsage && finalUsage.type === "session.usage.changed" && finalUsage.usage
          ? finalUsage.usage.cacheWriteInputTokens
          : "missing",
      ).toBeUndefined();
      expect(
        events(outputs).filter(
          (event) => event.type === "item.completed" && event.snapshot.item.type === "agentMessage",
        ),
      ).toMatchObject([
        { snapshot: { item: { text: "waiting on timer" } } },
        { snapshot: { item: { text: "reply B" } } },
      ]);
      // Idle session refuses turn.steer.
      expect(
        await session.execute({
          type: "turn.steer",
          turnId: turnId("t1"),
          input: [{ type: "text", text: "idle" }],
        }),
      ).toMatchObject({ ok: false, error: { code: "invalidState" } });
      await session.close();
    } finally {
      db.close();
    }
  });

  it("waits for a delayed steered WAL commit and keeps prior foreground compaction checkpoints", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      stampStep(db, 0, Date.now());
      await moment();
      expect(
        await session.execute({
          type: "turn.steer",
          turnId: turnId("t1"),
          input: [{ type: "text", text: "delayed steer" }],
        }),
      ).toEqual({ ok: true, value: { accepted: true } });
      const steerCreatedAtMs = Date.now();
      transport.result.resolve({ stopReason: "end_turn" });
      required(transport.handler).onResponse?.();
      required(transport.steerResults[0]).resolve({ stopReason: "end_turn" });
      // Commit steer's USER_INPUT after observeNativeTurnCount's initial 0ms read,
      // along with a late compaction checkpoint belonging to the initial prompt's run.
      setTimeout(() => {
        userStep(db, 2, "delayed steer", "run-b");
        stampStep(db, 2, steerCreatedAtMs);
        checkpointStep(db, 3, { status: 3, run: "prompt", summary: "Late initial compaction" });
      }, 40);
      await completed(outputs, "t1");
      expect(
        events(outputs).find((event) => event.type === "turn.completed" && event.turnId === "t1"),
      ).toMatchObject({
        nativeTurnRef: { nativeTurnKey: "turn-1" },
        outcome: { status: "succeeded", checkpoint: { checkpointId: "turn-1" } },
      });
      expect(
        events(outputs).filter(
          (event) =>
            event.type === "item.completed" && event.snapshot.item.type === "contextCompaction",
        ),
      ).toMatchObject([
        {
          snapshot: {
            item: { type: "contextCompaction", itemId: "checkpoint-3" },
            outcome: { status: "succeeded" },
          },
        },
      ]);
      await session.close();
    } finally {
      db.close();
    }
  });

  it("exposes dynamic steer capability across cancel and fails when a steered prompt rejects", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      expect(session.capabilities.steer).toBe(true);
      expect(
        await session.execute({
          type: "turn.steer",
          turnId: turnId("t1"),
          input: [{ type: "text", text: "will fail" }],
        }),
      ).toEqual({ ok: true, value: { accepted: true } });
      transport.result.resolve({ stopReason: "end_turn" });
      required(transport.steerResults[0]).reject(
        new AntigravityTransportError("unavailable", "steer prompt failed"),
      );
      await completed(outputs, "t1");
      expect(session.capabilities.steer).toBe(false);
      expect(
        events(outputs).find((event) => event.type === "turn.completed" && event.turnId === "t1"),
      ).toMatchObject({
        outcome: { status: "failed", error: { message: "steer prompt failed" } },
      });

      // Second turn: cancel flips capabilities.steer to false immediately and preserves prompt #0's checkpoint.
      transport.result = deferred();
      transport.steerResults = [];
      await start(session, [transport], "t2");
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
      expect(session.capabilities.steer).toBe(true);
      userStep(db, 2, "second prompt", "run-2");
      expect(
        await session.execute({
          type: "turn.steer",
          turnId: turnId("t2"),
          input: [{ type: "text", text: "cancelled steer" }],
        }),
      ).toEqual({ ok: true, value: { accepted: true } });
      expect(await session.execute({ type: "turn.cancel", turnId: turnId("t2") })).toEqual({
        ok: true,
        value: { cancellationRequested: true },
      });
      expect(session.capabilities.steer).toBe(false);
      transport.result.resolve({ stopReason: "end_turn" });
      required(transport.steerResults[0]).resolve({ stopReason: "cancelled" });
      await completed(outputs, "t2");
      expect(
        events(outputs).find((event) => event.type === "turn.completed" && event.turnId === "t2"),
      ).toMatchObject({
        outcome: { status: "cancelled" },
      });
      await session.close();
    } finally {
      db.close();
    }
  });

  it("emits compaction checkpoints committed inside an in-prompt wake run", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      const beforePromptMs = Date.now() - 5_000;
      systemStep(db, 2, "earlier-wake");
      stampStep(db, 2, beforePromptMs);
      checkpointStep(db, 3, { status: 3, run: "earlier-wake" });
      userStep(db, 4, "hello", "fg-run");
      const inPromptAtMs = Date.now();
      systemStep(db, 5, "in-prompt-wake", "task_notification");
      stampStep(db, 5, inPromptAtMs);
      checkpointStep(db, 6, { status: 3, run: "in-prompt-wake", summary: "Wake compacted" });
      transport.eventHandler?.({ type: "usage.context", used: 15_000, size: 200_000 });
      await vi.waitFor(() =>
        expect(
          events(outputs).filter(
            (event) =>
              event.type === "item.completed" && event.snapshot.item.type === "contextCompaction",
          ),
        ).toHaveLength(1),
      );
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t1");
      const done = events(outputs).filter(
        (event) =>
          event.type === "item.completed" && event.snapshot.item.type === "contextCompaction",
      );
      expect(done).toMatchObject([
        {
          type: "item.completed",
          turnId: "t1",
          snapshot: {
            item: { type: "contextCompaction", itemId: "checkpoint-6" },
            outcome: { status: "succeeded" },
          },
        },
      ]);
      await session.close();
    } finally {
      db.close();
    }
  });

  it("keeps in-prompt wakes merged across refresh, cold reopen, Fork, Rollback, and live compaction", async () => {
    const { home, adapter, session, outputs, transport, db } = await setup();
    try {
      db.exec(`
        ALTER TABLE steps ADD COLUMN metadata BLOB;
        CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT);
        CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
      `);
      const handler = required(transport.handler);
      const nativeRef = required(session.initialState.nativeRef);
      db.prepare("INSERT INTO trajectory_meta VALUES (?, ?)").run(
        "trajectory-1",
        nativeRef.nativeSessionId,
      );
      const inPromptWakeAtMs = Date.now();
      stampStep(db, 0, inPromptWakeAtMs);
      systemStep(db, 2, "in-prompt-wake", "task_notification");
      stampStep(db, 2, inPromptWakeAtMs);
      checkpointStep(db, 3, { status: 3, run: "in-prompt-wake", summary: "Compacted" });
      answerStep(db, 4, "WAKE_RESULT: AGY_WAKE_DONE", "in-prompt-wake");
      stampStep(db, 4, inPromptWakeAtMs);
      handler.onEvent({ type: "agent.text", text: "hello there" });
      handler.onEvent({ type: "usage.context", used: 12_000, size: 200_000 });
      await vi.waitFor(() =>
        expect(
          events(outputs).filter(
            (event) =>
              event.type === "item.completed" && event.snapshot.item.type === "contextCompaction",
          ),
        ).toHaveLength(1),
      );
      handler.onEvent({ type: "agent.text", text: "\n\nWAKE_RESULT: AGY_WAKE_DONE" });
      handler.onResponse?.();
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);

      const liveSnapshot = await session.readSnapshot();
      assert(liveSnapshot.ok);
      expect(liveSnapshot.value.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual([
        "turn-0",
      ]);
      expect(liveSnapshot.value.turns[0]?.items).toMatchObject([
        { item: { type: "agentMessage", text: "hello there" } },
        { item: { type: "contextCompaction", itemId: "checkpoint-3" } },
        { item: { type: "agentMessage", text: "WAKE_RESULT: AGY_WAKE_DONE" } },
      ]);

      // Simulate a Host restart with a fresh Adapter instance reading only persisted state.
      await session.close();
      const restarted = fixture({ environment: { HOME: home, USERPROFILE: home } }).adapter;
      try {
        const reopened = await restarted.open({ kind: "resume", cwd: home, nativeRef });
        assert(reopened.ok);
        const coldSnapshot = await reopened.value.readSnapshot();
        assert(coldSnapshot.ok);
        expect(coldSnapshot.value.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual([
          "turn-0",
        ]);
        expect(coldSnapshot.value.turns[0]?.items).toMatchObject([
          { item: { type: "agentMessage", text: "hello there" } },
          { item: { type: "contextCompaction", itemId: "checkpoint-3" } },
          { item: { type: "agentMessage", text: "WAKE_RESULT: AGY_WAKE_DONE" } },
        ]);

        const forked = await restarted.open({
          kind: "fork",
          cwd: home,
          sourceRef: nativeRef,
          checkpoint: required(coldSnapshot.value.turns[0]?.checkpoint),
        });
        assert(forked.ok);
        const forkedSnapshot = await forked.value.readSnapshot();
        assert(forkedSnapshot.ok);
        expect(forkedSnapshot.value.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual([
          "turn-0",
        ]);
        expect(forkedSnapshot.value.turns[0]?.items).toMatchObject([
          { item: { type: "agentMessage", text: "hello there" } },
          { item: { type: "contextCompaction", itemId: "checkpoint-3" } },
          { item: { type: "agentMessage", text: "WAKE_RESULT: AGY_WAKE_DONE" } },
        ]);

        const rolledBack = await restarted.open({
          kind: "rollbackLastTurn",
          cwd: home,
          sourceRef: nativeRef,
        });
        assert(rolledBack.ok);
        const rolledBackSnapshot = await rolledBack.value.readSnapshot();
        assert(rolledBackSnapshot.ok);
        expect(rolledBackSnapshot.value.turns).toEqual([]);
      } finally {
        await restarted.close();
      }
      await adapter.close();
    } finally {
      db.close();
    }
  });

  it("skips redundant SQLite reads when unchanged, backs off wake polling, and catches same-ms in-page writes", async () => {
    expect(WAKE_COMMIT_POLL_DELAYS_MS).toEqual([150, 250, 400, 600, 1000]);
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-wake-fp-"));
    directories.push(home);
    const sessionId = "wake-fp-session";
    const db = await createNativeHistoryDatabase(home, sessionId);
    const dbPath = nativeBoundaries.nativeConversationDbPath(sessionId, home);
    try {
      userStep(db, 0, "hello", "fg");
      answerStep(db, 1, "done", "fg");

      // Same-millisecond in-page write in DELETE mode keeps file size identical but changes the
      // SQLite file change counter at bytes 24..27.
      const beforeSize = fs.statSync(dbPath).size;
      const beforeFp = await readNativeDbFingerprint(dbPath);
      systemStep(db, 2, "wake-1");
      answerStep(db, 3, "first wake", "wake-1");
      const afterSize = fs.statSync(dbPath).size;
      const afterFp = await readNativeDbFingerprint(dbPath);
      expect(afterSize).toBe(beforeSize);
      expect(beforeFp).not.toBeNull();
      expect(afterFp).not.toBe(beforeFp);

      // WAL mode commits also mutate the fingerprint even across consecutive writes.
      db.exec("PRAGMA journal_mode = WAL");
      const walFp1 = await readNativeDbFingerprint(dbPath);
      systemStep(db, 4, "wake-2");
      answerStep(db, 5, "second wake", "wake-2");
      const walFp2 = await readNativeDbFingerprint(dbPath);
      expect(walFp2).not.toBe(walFp1);

      // WakeObserver skips readHistory on unchanged polls and uses the configured backoff sequence.
      const published: string[] = [];
      const readHistory = vi.fn(readNativeHistory);
      const recordedDelays: number[] = [];
      const realSetTimeout = globalThis.setTimeout;
      const timerSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        fn: (...args: unknown[]) => void,
        delay?: number,
        ...args: unknown[]
      ) => {
        if (typeof delay === "number") recordedDelays.push(delay);
        return realSetTimeout(fn, delay, ...args);
      }) as typeof setTimeout);
      const observer = new AntigravityWakeObserver({
        nativeSessionId: sessionId,
        cwd: home,
        home,
        cursor: 5,
        outputLimit: undefined,
        canPublish: () => true,
        streamedIntoPrompt: () => false,
        publish: (snapshot) => published.push(snapshot.nativeTurnRef.nativeTurnKey),
        readHistory,
        pollDelaysMs: [15, 25, 40],
      });
      try {
        observer.observe();
        await vi.waitFor(() => expect(recordedDelays.length).toBeGreaterThanOrEqual(3));
        // Only the initial read opened SQLite; all subsequent unchanged polls were skipped.
        expect(readHistory).toHaveBeenCalledTimes(1);
        expect(recordedDelays.slice(0, 3)).toEqual([15, 25, 40]);

        // A new observe() resets the backoff delay back to the first step.
        observer.observe();
        await vi.waitFor(() => expect(recordedDelays.slice(3)).toContain(15));
        expect(readHistory).toHaveBeenCalledTimes(1);

        // Writing a new wake triggers a single SQLite read and publishes wake-6.
        systemStep(db, 6, "wake-3");
        answerStep(db, 7, "third wake", "wake-3");
        await vi.waitFor(() => expect(published).toEqual(["wake-6"]));
        expect(readHistory).toHaveBeenCalledTimes(2);
      } finally {
        observer.close();
        timerSpy.mockRestore();
      }
    } finally {
      db.close();
    }
  });

  it("coalesces burst usage.context events without re-reading unchanged transcript or emitting duplicate usage", async () => {
    const { session, outputs, transport, db } = await setup();
    try {
      const readStreamMock = vi.mocked(fs.createReadStream);
      userStep(db, 2, "hello", "fg-burst");
      // First usage.context runs initial usage & compaction check.
      transport.eventHandler?.({ type: "usage.context", used: 10_000, size: 200_000 });
      await session.refreshUsage();
      readStreamMock.mockClear();
      const usageCountAfterFirst = events(outputs).filter(
        (event) => event.type === "session.usage.changed",
      ).length;

      // Repeated refreshUsage calls with unchanged transcript/DB skip re-reading and duplicate emits.
      await session.refreshUsage();
      await session.refreshUsage();
      expect(readStreamMock).not.toHaveBeenCalled();
      expect(
        events(outputs).filter((event) => event.type === "session.usage.changed"),
      ).toHaveLength(usageCountAfterFirst);

      // Same-ms in-page compaction write is still picked up on the next usage.context / turn end.
      checkpointStep(db, 3, { status: 3, run: "fg-burst", summary: "Compacted" });
      transport.eventHandler?.({ type: "usage.context", used: 8_000, size: 200_000 });
      await vi.waitFor(() =>
        expect(
          events(outputs).filter(
            (event) =>
              event.type === "item.completed" && event.snapshot.item.type === "contextCompaction",
          ),
        ).toHaveLength(1),
      );
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t1");
      await session.close();
    } finally {
      db.close();
    }
  });

  it.each(["close", "fault"])("does not publish an incomplete wake after %s", async (end) => {
    const { session, outputs, transport, db } = await setup();
    try {
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);
      systemStep(db, 2, "wake");
      transport.eventHandler?.({ type: "agent.thought", text: "partial" });
      if (end === "close") await session.close();
      else
        transport.options.onFault?.(new AntigravityTransportError("processExited", "ACP exited"));
      answerStep(db, 3, "too late", "wake");
      await setImmediate();
      expect(wakes(outputs)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("rechecks cancellation before finishing native turn accounting", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    const countGate = deferred<number>();
    const readCount = vi
      .spyOn(nativeBoundaries, "observeNativeTurnCount")
      .mockReturnValue(countGate.promise);
    transport.handler?.onEvent({
      type: "tool.call",
      toolCallId: "unfinished-tool",
      name: "run_command",
      kind: "execute",
      args: { command: "sleep 1" },
      status: "in_progress",
    });
    transport.result.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(readCount).toHaveBeenCalledOnce());

    expect(await session.execute({ type: "turn.cancel", turnId: turnId("t1") })).toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    countGate.resolve(1);
    await completed(outputs);
    expect(events(outputs)).not.toContainEqual(
      expect.objectContaining({ type: "item.detached", turnId: "t1" }),
    );
    expect(events(outputs)).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        turnId: "t1",
        snapshot: {
          item: expect.objectContaining({ type: "commandExecution" }),
          outcome: expect.objectContaining({ status: "cancelled" }),
        },
      }),
    );
    expect(events(outputs).find((event) => event.type === "turn.completed")).toMatchObject({
      outcome: { status: "cancelled", checkpoint: { checkpointId: "turn-0" } },
      nativeTurnRef: { nativeTurnKey: "turn-0" },
    });
  });

  it("reads native SQLite history cold via adapter.readSnapshot without creating a transport", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-cold-read-"));
    directories.push(home);
    const nativeRef = ref();
    const db = await createNativeHistoryDatabase(home, nativeRef.nativeSessionId);
    try {
      userStep(db, 0, "cold agy prompt", "run-1");
      answerStep(db, 1, "cold agy answer", "run-1");
    } finally {
      db.close();
    }
    const { adapter, transports } = fixture({ environment: { HOME: home, USERPROFILE: home } });
    const result = await adapter.readSnapshot({
      nativeRef,
      cwd: home,
      environment: { HOME: undefined, USERPROFILE: undefined },
    });
    expect(result).toMatchObject({
      ok: true,
      value: {
        turns: [{ nativeTurnRef: { nativeTurnKey: "turn-0" } }],
      },
    });
    expect(JSON.stringify(result)).toContain("cold agy answer");
    expect(transports).toHaveLength(0);
  });

  it.each(["next-prompt", "close"] as const)(
    "retries failed prompt-window persistence on %s and keeps in-prompt wakes merged after cold reopen",
    async (trigger) => {
      const { home, adapter, session, outputs, transport, db } = await setup();
      try {
        db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
        const env = { HOME: home, USERPROFILE: home };
        const blockingPath = promptWindowsDirectory(env);
        await mkdir(path.dirname(blockingPath), { recursive: true });
        await writeFile(blockingPath, "block-save");

        const handler = required(transport.handler);
        const nativeRef = required(session.initialState.nativeRef);
        const inPromptAtMs = Date.now();
        stampStep(db, 0, inPromptAtMs);
        systemStep(db, 2, "in-prompt-wake", "task_notification");
        stampStep(db, 2, inPromptAtMs);
        answerStep(db, 3, "WAKE_RESULT", "in-prompt-wake");
        stampStep(db, 3, inPromptAtMs);
        handler.onResponse?.();
        transport.result.resolve({ stopReason: "end_turn" });
        await completed(outputs);

        // Initial persistence failed; nothing is on disk yet.
        expect(await readPromptWindows(nativeRef.nativeSessionId, env)).toEqual([]);

        await rm(blockingPath);
        if (trigger === "next-prompt") {
          transport.result = deferred();
          await start(session, [transport], "t2");
          await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
          userStep(db, 4, "follow up", "p2");
          answerStep(db, 5, "done", "p2");
          transport.handler?.onResponse?.();
          transport.result.resolve({ stopReason: "end_turn" });
          await completed(outputs, "t2");
        }
        await session.close();

        expect(await readPromptWindows(nativeRef.nativeSessionId, env)).toHaveLength(
          trigger === "next-prompt" ? 2 : 1,
        );

        const restarted = fixture({ environment: env }).adapter;
        const reopened = await restarted.open({ kind: "resume", cwd: home, nativeRef });
        assert(reopened.ok);
        const coldSnapshot = await reopened.value.readSnapshot();
        assert(coldSnapshot.ok);
        expect(coldSnapshot.value.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual(
          trigger === "next-prompt" ? ["turn-0", "turn-1"] : ["turn-0"],
        );
        expect(coldSnapshot.value.turns[0]?.items).toMatchObject([
          { item: { type: "agentMessage", text: "hello there", phase: "final_answer" } },
          { item: { type: "agentMessage", text: "WAKE_RESULT", phase: "final_answer" } },
        ]);
        await adapter.close();
      } finally {
        db.close();
      }
    },
  );

  it("evaluates active prompt windows after opening the SQLite snapshot in readSnapshot", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { session, outputs, transport, db } = await setup();
    try {
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      stampStep(db, 0, 1_000);
      stampStep(db, 1, 1_050);
      const handler = required(transport.handler);

      const actualExec = DatabaseSync.prototype.exec;
      let injected = false;
      vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
        this: DatabaseSync,
        sql: string,
      ) {
        if (!injected && sql === "BEGIN") {
          injected = true;
          now = 2_000;
          handler.onResponse?.();
          transport.result.resolve({ stopReason: "end_turn" });
          now = 3_000;
          systemStep(db, 2, "idle-wake", "task_notification");
          stampStep(db, 2, 3_000);
          answerStep(db, 3, "IDLE_WAKE_DONE", "idle-wake");
          stampStep(db, 3, 3_100);
        }
        return actualExec.call(this, sql);
      });

      const snapshot = await session.readSnapshot();
      assert(snapshot.ok);
      expect(snapshot.value.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual([
        "turn-0",
        "wake-2",
      ]);
      expect(snapshot.value.turns[1]?.items).toMatchObject([
        { item: { type: "agentMessage", text: "IDLE_WAKE_DONE" } },
      ]);
      await completed(outputs);
    } finally {
      db.close();
    }
  });

  it("evaluates active prompt windows after opening SQLite in AntigravityWakeObserver", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { session, outputs, transport, db } = await setup();
    try {
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      stampStep(db, 0, 1_000);
      stampStep(db, 1, 1_050);
      const handler = required(transport.handler);

      // End Turn 1 and start wake observation while idle so its poll timer overlaps Turn 2.
      now = 2_000;
      handler.onResponse?.();
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t1");
      transport.eventHandler?.({ type: "agent.text", text: "wake ping" });

      // Start Turn 2; while Turn 2 is submitted, an active wake-observer poll runs and Turn 2
      // responds right before the observer opens its SQLite snapshot.
      let turn2Submitted = false;
      const actualExec = DatabaseSync.prototype.exec;
      let injected = false;
      vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
        this: DatabaseSync,
        sql: string,
      ) {
        if (turn2Submitted && !injected && sql === "BEGIN") {
          injected = true;
          now = 4_000;
          required(transport.handler).onResponse?.();
          transport.result.resolve({ stopReason: "end_turn" });
          now = 5_000;
          systemStep(db, 4, "post-turn2-idle", "task_notification");
          stampStep(db, 4, 5_000);
          answerStep(db, 5, "POST_TURN2_WAKE", "post-turn2-idle");
          stampStep(db, 5, 5_100);
        }
        return actualExec.call(this, sql);
      });

      now = 3_000;
      transport.result = deferred();
      await start(session, [transport], "t2");
      await vi.waitFor(() => expect(transport.prompt).toHaveBeenCalledTimes(2));
      userStep(db, 2, "second", "p2");
      stampStep(db, 2, 3_000);
      answerStep(db, 3, "second reply", "p2");
      stampStep(db, 3, 3_050);
      turn2Submitted = true;

      await completed(outputs, "t2", 5_000);
      await vi.waitFor(() => expect(wakes(outputs)).toHaveLength(1), { timeout: 5_000 });
      expect(wakes(outputs)[0]?.snapshot.nativeTurnRef.nativeTurnKey).toBe("wake-4");
      expect(wakes(outputs)[0]?.snapshot.items).toMatchObject([
        { item: { type: "agentMessage", text: "POST_TURN2_WAKE" } },
      ]);
      await session.close();
    } finally {
      db.close();
    }
  });

  it("persists a prompt-chain window spanning turn.steer so an in-prompt wake after steer stays merged on cold reopen", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { home, adapter, session, outputs, transport, db } = await setup();
    try {
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      const handler = required(transport.handler);
      const nativeRef = required(session.initialState.nativeRef);
      stampStep(db, 0, 1_000);
      stampStep(db, 1, 1_050);
      handler.onEvent({ type: "agent.text", text: "hello there" });

      now = 2_000;
      expect(
        await session.execute({
          type: "turn.steer",
          turnId: turnId("t1"),
          input: [{ type: "text", text: "steered follow-up" }],
        }),
      ).toEqual({ ok: true, value: { accepted: true } });
      // Initial prompt settles early; the prompt chain stays open while the steered prompt runs.
      now = 2_100;
      transport.result.resolve({ stopReason: "end_turn" });
      await setImmediate();

      userStep(db, 2, "steered follow-up", "run-b");
      stampStep(db, 2, 2_050);
      answerStep(db, 3, "steered reply", "run-b");
      stampStep(db, 3, 2_200);
      handler.onEvent({ type: "agent.text", text: "steered reply" });
      // In-prompt wake begins after the initial prompt returned, while the steered prompt is still open.
      systemStep(db, 4, "in-prompt-after-steer", "task_notification");
      stampStep(db, 4, 2_500);
      answerStep(db, 5, "TIMER_DONE_AFTER_STEER", "in-prompt-after-steer");
      stampStep(db, 5, 2_600);
      handler.onEvent({ type: "agent.text", text: "TIMER_DONE_AFTER_STEER" });

      now = 3_000;
      handler.onResponse?.();
      required(transport.steerResults[0]).resolve({ stopReason: "end_turn" });
      await completed(outputs, "t1");
      const liveFinalReplies = events(outputs)
        .filter(
          (event) => event.type === "item.completed" && event.snapshot.item.type === "agentMessage",
        )
        .map((event) =>
          event.type === "item.completed"
            ? {
                turnId: event.turnId,
                text: event.snapshot.item.text,
                phase: event.snapshot.item.phase,
              }
            : undefined,
        );
      expect(liveFinalReplies).toEqual([
        { turnId: "t1", text: "hello there", phase: "final_answer" },
        { turnId: "t1", text: "steered reply", phase: "final_answer" },
        { turnId: "t1", text: "TIMER_DONE_AFTER_STEER", phase: "final_answer" },
      ]);
      expect(
        events(outputs).filter((event) => event.type === "turn.completed" && event.turnId === "t1"),
      ).toHaveLength(1);
      const liveSnapshot = await session.readSnapshot();
      assert(liveSnapshot.ok);
      expect(
        liveSnapshot.value.turns.map(({ nativeTurnRef, items }) => ({
          key: nativeTurnRef.nativeTurnKey,
          texts: items.map(({ item }) => (item.type === "agentMessage" ? item.text : item.type)),
        })),
      ).toEqual([
        { key: "turn-0", texts: ["hello there"] },
        { key: "turn-1", texts: ["steered reply", "TIMER_DONE_AFTER_STEER"] },
      ]);
      const liveReplies = liveSnapshot.value.turns.flatMap(({ items }) =>
        items.flatMap(({ item }) =>
          item.type === "agentMessage"
            ? [{ text: item.text, ...(item.phase ? { phase: item.phase } : {}) }]
            : [],
        ),
      );
      expect(liveReplies).toEqual([
        { text: "hello there", phase: "final_answer" },
        { text: "steered reply", phase: "final_answer" },
        { text: "TIMER_DONE_AFTER_STEER", phase: "final_answer" },
      ]);
      await session.close();

      const env = { HOME: home, USERPROFILE: home };
      expect(await readPromptWindows(nativeRef.nativeSessionId, env)).toEqual([
        { submittedAtMs: 1_000, returnedAtMs: 3_000 },
      ]);

      const restarted = fixture({ environment: env }).adapter;
      try {
        const reopened = await restarted.open({ kind: "resume", cwd: home, nativeRef });
        assert(reopened.ok);
        const coldSnapshot = await reopened.value.readSnapshot();
        assert(coldSnapshot.ok);
        expect(
          coldSnapshot.value.turns.map(({ nativeTurnRef, items }) => ({
            key: nativeTurnRef.nativeTurnKey,
            texts: items.map(({ item }) => (item.type === "agentMessage" ? item.text : item.type)),
          })),
        ).toEqual([
          { key: "turn-0", texts: ["hello there"] },
          { key: "turn-1", texts: ["steered reply", "TIMER_DONE_AFTER_STEER"] },
        ]);
        const coldReplies = coldSnapshot.value.turns.flatMap(({ items }) =>
          items.flatMap(({ item }) =>
            item.type === "agentMessage"
              ? [{ text: item.text, ...(item.phase ? { phase: item.phase } : {}) }]
              : [],
          ),
        );
        expect(coldReplies).toEqual(liveReplies);
      } finally {
        await restarted.close();
      }
      await adapter.close();
    } finally {
      db.close();
    }
  });

  it("confirms steered Turn identity after the native writer recycles WAL -shm mid-Turn", async () => {
    const { spawn } = await import("node:child_process");
    const { home, adapter, session, outputs, transport, db } = await setup();
    const dbPath = nativeBoundaries.nativeConversationDbPath(required(transport.sessionId), home);
    let dbClosed = false;
    let writer: ReturnType<typeof spawn> | undefined;
    let writerClose: Promise<void> | undefined;
    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      stampStep(db, 0, Date.now() - 500);
      stampStep(db, 1, Date.now() - 400);
      const handler = required(transport.handler);
      // Trigger AntigravityReplyBoundaries.read() before the native writer closes its idle WAL.
      handler.onEvent({ type: "agent.text", text: "hello there" });

      // Simulate agy's idle SQLite close recycling -wal and -shm before steer arrives.
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      db.close();
      dbClosed = true;
      for (const suffix of ["-wal", "-shm"]) {
        try {
          fs.unlinkSync(`${dbPath}${suffix}`);
        } catch {
          // Ignore if SQLite already removed the sidecar on close.
        }
      }

      await moment();
      expect(
        await session.execute({
          type: "turn.steer",
          turnId: turnId("t1"),
          input: [{ type: "text", text: "steered after idle recycle" }],
        }),
      ).toEqual({ ok: true, value: { accepted: true } });
      const steerCreatedAtMs = Date.now();
      const userPayload = Buffer.concat([
        runField("run-after-recycle"),
        bytes(19, bytes(3, textField(1, "steered after idle recycle"))),
      ]);
      const answerPayload = Buffer.concat([
        runField("run-after-recycle"),
        bytes(20, textField(1, "steered reply")),
      ]);
      const steerMetadata = bytes(1, nanoseconds(BigInt(steerCreatedAtMs) * 1_000_000n));

      // Write the steered steps from a separate process so a fresh -wal/-shm inode stays live.
      writer = spawn(
        process.execPath,
        [
          "-e",
          `
            const { DatabaseSync } = require("node:sqlite");
            const db = new DatabaseSync(process.argv[1]);
            const ins = db.prepare("INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (?, ?, 3, ?, ?)");
            ins.run(2, 14, Buffer.from(process.argv[2], "base64"), Buffer.from(process.argv[4], "base64"));
            ins.run(3, 15, Buffer.from(process.argv[3], "base64"), Buffer.from(process.argv[4], "base64"));
            process.stdout.write("READY\\n");
            process.stdin.resume();
            process.stdin.once("end", () => db.close());
          `,
          dbPath,
          userPayload.toString("base64"),
          answerPayload.toString("base64"),
          steerMetadata.toString("base64"),
        ],
        { stdio: ["pipe", "pipe", "inherit"] },
      );
      writerClose = new Promise<void>((resolve) => {
        writer?.once("close", () => resolve());
        writer?.once("error", () => resolve());
      });
      await new Promise<void>((resolve, reject) => {
        writer?.once("error", reject);
        writer?.once("exit", (code) =>
          reject(new Error(`WAL writer exited before READY (code ${code})`)),
        );
        writer?.stdout?.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("READY")) resolve();
        });
      });

      handler.onEvent({ type: "agent.text", text: "steered reply" });
      handler.onResponse?.();
      transport.result.resolve({ stopReason: "end_turn" });
      required(transport.steerResults[0]).resolve({ stopReason: "end_turn" });
      await completed(outputs, "t1");

      const done = events(outputs).find(
        (event) => event.type === "turn.completed" && event.turnId === "t1",
      );
      expect(done).toMatchObject({
        nativeTurnRef: { nativeTurnKey: "turn-1" },
        outcome: { status: "succeeded", checkpoint: { checkpointId: "turn-1" } },
      });
      expect(done).not.toHaveProperty("ephemeral");
      await session.close();
      await adapter.close();
    } finally {
      if (writer) {
        writer.stdin?.end();
        const killTimer = setTimeout(() => writer?.kill(), 2_000);
        killTimer.unref();
        try {
          await writerClose;
        } finally {
          clearTimeout(killTimer);
        }
      }
      if (!dbClosed) db.close();
    }
  });

  it("flushes unsaved prompt windows on transport fault during post-response turn settlement", async () => {
    const { home, adapter, session, outputs, transport, db } = await setup();
    try {
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      const env = { HOME: home, USERPROFILE: home };
      const blockingPath = promptWindowsDirectory(env);
      await mkdir(path.dirname(blockingPath), { recursive: true });
      await writeFile(blockingPath, "block-save");

      const nativeRef = required(session.initialState.nativeRef);
      const countGate = deferred<number>();
      const observeSpy = vi
        .spyOn(nativeBoundaries, "observeNativeTurnCount")
        .mockReturnValue(countGate.promise);

      required(transport.handler).onResponse?.();
      transport.result.resolve({ stopReason: "end_turn" });
      await vi.waitFor(() => expect(observeSpy).toHaveBeenCalledOnce());
      // Initial save failed while turn accounting is still pending (promptPhase === "returned").
      expect(await readPromptWindows(nativeRef.nativeSessionId, env)).toEqual([]);

      await rm(blockingPath);
      transport.options.onFault?.(new AntigravityTransportError("processExited", "ACP exited"));
      await vi.waitFor(() =>
        expect(events(outputs).some((event) => event.type === "session.faulted")).toBe(true),
      );

      // Fault path must flush the unsaved window without waiting for an explicit close().
      await vi.waitFor(async () =>
        expect(await readPromptWindows(nativeRef.nativeSessionId, env)).toHaveLength(1),
      );
      countGate.resolve(1);
      await adapter.close();
    } finally {
      db.close();
    }
  });

  it("surfaces final close persistence failure without forgetting unsaved windows, then persists on retry", async () => {
    const { home, adapter, session, outputs, transport, db } = await setup();
    try {
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      const env = { HOME: home, USERPROFILE: home };
      const blockingPath = promptWindowsDirectory(env);
      await mkdir(path.dirname(blockingPath), { recursive: true });
      await writeFile(blockingPath, "block-save");

      const handler = required(transport.handler);
      const nativeRef = required(session.initialState.nativeRef);
      const inPromptAtMs = Date.now();
      stampStep(db, 0, inPromptAtMs);
      systemStep(db, 2, "in-prompt-wake", "task_notification");
      stampStep(db, 2, inPromptAtMs);
      answerStep(db, 3, "WAKE_RESULT", "in-prompt-wake");
      stampStep(db, 3, inPromptAtMs);
      handler.onResponse?.();
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);

      // Keep storage blocked across close(): close must reject instead of silently dropping windows.
      await expect(session.close()).rejects.toThrow();

      // Once storage recovers, retrying close() persists the window and keeps cold reopen merged.
      await rm(blockingPath);
      await session.close();
      expect(await readPromptWindows(nativeRef.nativeSessionId, env)).toHaveLength(1);

      const restarted = fixture({ environment: env }).adapter;
      try {
        const reopened = await restarted.open({ kind: "resume", cwd: home, nativeRef });
        assert(reopened.ok);
        const coldSnapshot = await reopened.value.readSnapshot();
        assert(coldSnapshot.ok);
        expect(coldSnapshot.value.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual([
          "turn-0",
        ]);
        expect(coldSnapshot.value.turns[0]?.items).toMatchObject([
          { item: { type: "agentMessage", text: "hello there", phase: "final_answer" } },
          { item: { type: "agentMessage", text: "WAKE_RESULT", phase: "final_answer" } },
        ]);
      } finally {
        await restarted.close();
      }
      await adapter.close();
    } finally {
      db.close();
    }
  });

  it("degrades gracefully on resume and readSnapshot when persisted prompt windows file is unreadable", async () => {
    const { home, adapter, session, outputs, transport, db } = await setup();
    try {
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      const env = { HOME: home, USERPROFILE: home };
      const handler = required(transport.handler);
      const nativeRef = required(session.initialState.nativeRef);
      const inPromptAtMs = Date.now();
      stampStep(db, 0, inPromptAtMs);
      systemStep(db, 2, "in-prompt-wake", "task_notification");
      stampStep(db, 2, inPromptAtMs);
      answerStep(db, 3, "WAKE_RESULT", "in-prompt-wake");
      stampStep(db, 3, inPromptAtMs);
      handler.onResponse?.();
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);
      await session.close();
      await adapter.close();

      // Replace the persisted prompt-windows file with a directory so readFile fails with EISDIR.
      const windowsFile = promptWindowsPath(nativeRef.nativeSessionId, env);
      await rm(windowsFile, { recursive: true, force: true });
      await mkdir(windowsFile, { recursive: true });

      const restarted = fixture({ environment: env });
      try {
        const reopened = await restarted.adapter.open({ kind: "resume", cwd: home, nativeRef });
        assert(reopened.ok);
        const coldSnapshot = await reopened.value.readSnapshot();
        assert(coldSnapshot.ok);
        expect(coldSnapshot.value.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual([
          "turn-0",
          "wake-2",
        ]);

        // Materializing the live transport (#open) must also degrade instead of failing session init.
        const nextTurn = hostTurnIdSchema.parse("11111111-1111-4111-8111-111111111199");
        const started = await reopened.value.execute({
          type: "turn.start",
          turnId: nextTurn,
          input: [{ type: "text", text: "follow-up" }],
        });
        expect(started.ok).toBe(true);
        await vi.waitFor(() => expect(restarted.transports[0]?.prompt).toHaveBeenCalled());
        // Restore the path so the final prompt-window save during close can succeed.
        await rm(windowsFile, { recursive: true, force: true });
        restarted.transports[0]?.result.resolve({ stopReason: "end_turn" });
        await reopened.value.close();
      } finally {
        await restarted.adapter.close();
      }
    } finally {
      db.close();
    }
  });

  it("uses persisted prompt windows in AntigravityAdapter.readSnapshot() and degrades when unreadable", async () => {
    const { home, adapter, session, outputs, transport, db } = await setup();
    try {
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      const env = { HOME: home, USERPROFILE: home };
      const handler = required(transport.handler);
      const nativeRef = required(session.initialState.nativeRef);
      const inPromptAtMs = Date.now();
      stampStep(db, 0, inPromptAtMs);
      systemStep(db, 2, "in-prompt-wake", "task_notification");
      stampStep(db, 2, inPromptAtMs);
      answerStep(db, 3, "WAKE_RESULT", "in-prompt-wake");
      stampStep(db, 3, inPromptAtMs);
      handler.onResponse?.();
      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);
      await session.close();
      await adapter.close();

      const coldAdapter = fixture({ environment: env }).adapter;
      try {
        const merged = await coldAdapter.readSnapshot({ cwd: home, nativeRef });
        assert(merged.ok);
        expect(merged.value.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual([
          "turn-0",
        ]);
        expect(merged.value.turns[0]?.items).toMatchObject([
          { item: { type: "agentMessage", text: "hello there", phase: "final_answer" } },
          { item: { type: "agentMessage", text: "WAKE_RESULT", phase: "final_answer" } },
        ]);

        const windowsFile = promptWindowsPath(nativeRef.nativeSessionId, env);
        await rm(windowsFile, { recursive: true, force: true });
        await mkdir(windowsFile, { recursive: true });

        const degraded = await coldAdapter.readSnapshot({ cwd: home, nativeRef });
        assert(degraded.ok);
        expect(degraded.value.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual([
          "turn-0",
          "wake-2",
        ]);
      } finally {
        await coldAdapter.close();
      }
    } finally {
      db.close();
    }
  });

  it("closes the active prompt window and disables steering before awaiting persistence on prompt error", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { home, adapter, session, outputs, transport, db } = await setup();
    try {
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      stampStep(db, 0, 1_000);
      stampStep(db, 1, 1_050);
      const nativeRef = required(session.initialState.nativeRef);
      const saveGate = deferred<undefined>();
      const actualSave = promptWindowsStore.savePromptWindows;
      const saveSpy = vi
        .spyOn(promptWindowsStore, "savePromptWindows")
        .mockImplementation(async (...args) => {
          await saveGate.promise;
          return actualSave(...args);
        });

      now = 2_000;
      transport.result.reject(new AntigravityTransportError("unavailable", "temporary failure"));
      await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledOnce());

      expect((session as AntigravitySession).currentPromptWindows()).toEqual([
        { submittedAtMs: 1_000, returnedAtMs: 2_000 },
      ]);
      expect(
        await session.execute({
          type: "turn.steer",
          turnId: turnId("t1"),
          input: [{ type: "text", text: "steer after failure" }],
        }),
      ).toMatchObject({ ok: false, error: { code: "invalidState" } });

      now = 3_000;
      systemStep(db, 2, "post-error-idle", "task_notification");
      stampStep(db, 2, 3_000);
      answerStep(db, 3, "IDLE_AFTER_ERROR", "post-error-idle");
      stampStep(db, 3, 3_100);
      const snapshot = await session.readSnapshot();
      assert(snapshot.ok);
      expect(snapshot.value.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual([
        "turn-0",
        "wake-2",
      ]);

      saveGate.resolve(undefined);
      await completed(outputs, "t1");
      expect(
        await readPromptWindows(nativeRef.nativeSessionId, { HOME: home, USERPROFILE: home }),
      ).toEqual([{ submittedAtMs: 1_000, returnedAtMs: 2_000 }]);
      await session.close();
      await adapter.close();
    } finally {
      db.close();
    }
  });
});

describe("native session titles", () => {
  async function storeSummary(
    home: string,
    conversationId: string,
    fields: { title: string; preview?: string },
  ): Promise<void> {
    const root = path.join(home, ".gemini", "antigravity-cli");
    await mkdir(root, { recursive: true });
    const db = new DatabaseSync(path.join(root, "conversation_summaries.db"));
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER,
        last_modified_time TEXT, workspace_uris TEXT, status TEXT,
        parent_conversation_id TEXT, killed INTEGER
      )`);
      db.prepare(
        `INSERT OR REPLACE INTO conversation_summaries VALUES (
          ?, ?, ?, 0, '2026-11-26 00:00:00.000000+00:00', '[]',
          'CASCADE_RUN_STATUS_IDLE', '', 0)`,
      ).run(conversationId, fields.title, fields.preview ?? "");
    } finally {
      db.close();
    }
  }
  async function homeFixture(): Promise<string> {
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-native-title-"));
    directories.push(home);
    return home;
  }

  it("publishes realtime session_info_update titles", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    transport.eventHandler?.({ type: "session.info", title: "  Fix\n  sidebar title  " });
    await setImmediate();
    expect(events(outputs)).toContainEqual({
      type: "session.title.changed",
      title: "Fix sidebar title",
    });
  });
  it("ignores empty and duplicate titles but forwards updates", async () => {
    const { adapter, transports } = fixture();
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    for (const title of ["", "   ", "Same", "Same", "Updated"])
      transport.eventHandler?.({ type: "session.info", title });
    transport.eventHandler?.({ type: "session.info" });
    await setImmediate();
    expect(events(outputs).filter((event) => event.type === "session.title.changed")).toEqual([
      { type: "session.title.changed", title: "Same" },
      { type: "session.title.changed", title: "Updated" },
    ]);
  });
  it("delivers an openSession-buffered session.info only after session.state.changed", async () => {
    const { adapter, transports } = fixture({}, (transport) => {
      transport.queuedSessionEvents.push({ type: "session.info", title: "Early title" });
    });
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    await start(session, transports);
    const emitted = events(outputs);
    const stateIndex = emitted.findIndex(
      (event) => event.type === "session.state.changed" && event.state.nativeRef !== undefined,
    );
    const titleIndex = emitted.findIndex((event) => event.type === "session.title.changed");
    expect(stateIndex).toBeGreaterThanOrEqual(0);
    expect(titleIndex).toBeGreaterThan(stateIndex);
    expect(emitted.at(titleIndex)).toMatchObject({ title: "Early title" });
  });
  it("restores a stored title on lazy resume without starting a transport", async () => {
    const home = await homeFixture();
    const id = randomUUID();
    await storeSummary(home, id, { title: "Stored resume title" });
    const { adapter, transports } = fixture({ environment: { HOME: home, USERPROFILE: home } });
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "resume", cwd: process.cwd(), nativeRef: ref(id) }),
    );
    await vi.waitFor(() =>
      expect(events(outputs)).toContainEqual({
        type: "session.title.changed",
        title: "Stored resume title",
      }),
    );
    expect(transports).toHaveLength(0);
    await session.close();
  });
  it("falls back to the stored title after a turn without a realtime title", async () => {
    const home = await homeFixture();
    const { adapter, transports } = fixture({ environment: { HOME: home, USERPROFILE: home } });
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    await storeSummary(home, required(transport.sessionId), { title: "Late DB title" });
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs);
    await vi.waitFor(() =>
      expect(events(outputs)).toContainEqual({
        type: "session.title.changed",
        title: "Late DB title",
      }),
    );
  });
  it("keeps a realtime title over the stored one after the turn", async () => {
    const home = await homeFixture();
    const { adapter, transports } = fixture({ environment: { HOME: home, USERPROFILE: home } });
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "create", cwd: process.cwd() }),
    );
    const transport = await start(session, transports);
    transport.eventHandler?.({ type: "session.info", title: "Live Title" });
    await storeSummary(home, required(transport.sessionId), { title: "Old DB Title" });
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs);
    await setImmediate();
    expect(events(outputs).filter((event) => event.type === "session.title.changed")).toEqual([
      { type: "session.title.changed", title: "Live Title" },
    ]);
  });
  it("never reports the preview column as a title", async () => {
    const home = await homeFixture();
    const id = randomUUID();
    await storeSummary(home, id, { title: "", preview: "First user prompt text" });
    const { adapter, transports } = fixture({ environment: { HOME: home, USERPROFILE: home } });
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "resume", cwd: process.cwd(), nativeRef: ref(id) }),
    );
    await setImmediate();
    const transport = await start(session, transports);
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(outputs);
    await setImmediate();
    expect(events(outputs).filter((event) => event.type === "session.title.changed")).toEqual([]);
  });
  it("degrades silently when the summaries database is missing or unreadable", async () => {
    const home = await homeFixture();
    const { adapter, transports } = fixture({ environment: { HOME: home, USERPROFILE: home } });
    const missing = await sessionOf(
      await adapter.open({ kind: "resume", cwd: process.cwd(), nativeRef: ref(randomUUID()) }),
    );
    await setImmediate();
    const root = path.join(home, ".gemini", "antigravity-cli");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "conversation_summaries.db"), "not a sqlite database");
    const corrupt = await sessionOf(
      await adapter.open({ kind: "resume", cwd: process.cwd(), nativeRef: ref(randomUUID()) }),
    );
    await setImmediate();
    const transport = await start(corrupt.session, transports);
    transport.result.resolve({ stopReason: "end_turn" });
    await completed(corrupt.outputs);
    await setImmediate();
    const titles = [...missing.outputs, ...corrupt.outputs]
      .map((output) => (output.kind === "event" ? output.event : null))
      .filter((event) => event?.type === "session.title.changed");
    expect(titles).toEqual([]);
    await missing.session.close();
    await corrupt.session.close();
  });
  it("tolerates closing a lazy resume while its stored title read is in flight", async () => {
    const home = await homeFixture();
    const id = randomUUID();
    await storeSummary(home, id, { title: "Racing title" });
    const { adapter, transports } = fixture({ environment: { HOME: home, USERPROFILE: home } });
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "resume", cwd: process.cwd(), nativeRef: ref(id) }),
    );
    await session.close();
    await setImmediate();
    expect(transports).toHaveLength(0);
    expect(
      events(outputs).filter((event) => event.type === "session.title.changed").length,
    ).toBeLessThanOrEqual(1);
  });
  it.each(["immediate", "delayed"] as const)(
    "discovers live invoke_subagent native identity from SQLite (%s commit) when ACP omits rawOutput",
    async (timing) => {
      const home = await homeFixture();
      const parentId = randomUUID();
      const childId = randomUUID();
      const toolCallId = "call_17202114470638498018";
      const nativeOutput = `Created the following subagent:\n{\n  "conversationId": "${childId}"\n}\nThe subagent will send you a message when it has completed its task.`;
      const genericStepPayload = Buffer.concat([
        bytes(5, bytes(4, textField(1, toolCallId))),
        bytes(140, bytes(2, textField(1, nativeOutput))),
      ]);

      const parentDb = await createNativeHistoryDatabase(home, parentId);
      try {
        userStep(parentDb, 0, "Inspect repo with subagent");
      } finally {
        parentDb.close();
      }

      const summariesPath = path.join(
        home,
        ".gemini",
        "antigravity-cli",
        "conversation_summaries.db",
      );
      const summaryDb = new DatabaseSync(summariesPath);
      try {
        summaryDb.exec(
          "CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, status TEXT)",
        );
        summaryDb
          .prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?)")
          .run(childId, parentId, "CASCADE_RUN_STATUS_RUNNING");
      } finally {
        summaryDb.close();
      }
      const childTranscriptPath = path.join(
        home,
        ".gemini",
        "antigravity-cli",
        "brain",
        childId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      await mkdir(path.dirname(childTranscriptPath), { recursive: true });
      await writeFile(
        childTranscriptPath,
        `${JSON.stringify({ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Audit" })}\n`,
      );

      const { adapter, transports } = fixture({
        environment: { HOME: home, USERPROFILE: home },
        subagentObservationTimeoutMs: 5_000,
      });
      const { session, outputs } = await sessionOf(
        await adapter.open({ kind: "resume", cwd: home, nativeRef: ref(parentId) }),
      );
      try {
        const transport = await start(session, transports);
        const writeGenericStep = () => {
          const liveDb = new DatabaseSync(
            nativeBoundaries.nativeConversationDbPath(parentId, home),
          );
          try {
            liveDb
              .prepare("INSERT INTO steps VALUES (?, ?, ?, ?)")
              .run(1, 132, 3, genericStepPayload);
          } finally {
            liveDb.close();
          }
        };
        transport.handler?.onEvent({
          type: "tool.call",
          toolCallId,
          name: "invoke_subagent",
          args: {
            Model: "flash",
            Role: "C1 Diff Auditor",
            TypeName: "research",
            Prompt: "Audit uncommitted changes.",
          },
        });
        if (timing === "immediate") writeGenericStep();
        transport.handler?.onEvent({
          type: "tool.update",
          toolCallId,
          status: "completed",
        });
        if (timing === "delayed") writeGenericStep();

        await vi.waitFor(() => {
          expect(events(outputs)).toContainEqual(
            expect.objectContaining({
              type: "item.completed",
              snapshot: expect.objectContaining({
                item: expect.objectContaining({
                  type: "subagentDelegation",
                  subagents: [
                    expect.objectContaining({
                      subagentId: childId,
                      nativeSubagentId: childId,
                      description: "C1 Diff Auditor",
                      role: "research",
                      model: "flash",
                      background: true,
                      status: "running",
                    }),
                  ],
                }),
              }),
            }),
          );
        });

        // Finish the child while the parent turn is still open and verify live completion tracking.
        const doneDb = new DatabaseSync(summariesPath);
        try {
          doneDb
            .prepare(
              "UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE' WHERE conversation_id = ?",
            )
            .run(childId);
        } finally {
          doneDb.close();
        }
        await writeFile(
          childTranscriptPath,
          `${JSON.stringify({ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Audit" })}\n${JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "Audit finished" })}\n`,
        );

        await vi.waitFor(() => {
          expect(events(outputs)).toContainEqual({
            type: "subagent.state.changed",
            nativeSubagentId: childId,
            status: "completed",
            resultSummary: "Audit finished",
          });
        });

        transport.result.resolve({ stopReason: "end_turn" });
        await completed(outputs);
      } finally {
        await session.close();
      }
    },
  );
  it("discovers live batch swarm(action=add) workers from SQLite when ACP omits rawOutput and publishes post_message summaries", async () => {
    const home = await homeFixture();
    const parentId = randomUUID();
    const worker1 = randomUUID();
    const worker2 = randomUUID();
    const toolCallId = "call_18078305155195351805";
    const nativeOutput = JSON.stringify({
      status: "added",
      names: ["pn-1", "pn-2"],
      model: "claude-opus-5-5-high",
      model_display_name: "Claude Opus 5.5 (High)",
      conversation_ids: [worker1, worker2],
      open_board: "Run /swarm board (default shortcut alt+s) to open the live board.",
    });
    const genericStepPayload = Buffer.concat([
      bytes(5, bytes(4, textField(1, toolCallId))),
      bytes(140, bytes(2, textField(1, nativeOutput))),
    ]);

    const parentDb = await createNativeHistoryDatabase(home, parentId);
    try {
      userStep(parentDb, 0, "/swarm Audit both slices");
    } finally {
      parentDb.close();
    }

    const summariesPath = path.join(
      home,
      ".gemini",
      "antigravity-cli",
      "conversation_summaries.db",
    );
    const summaryDb = new DatabaseSync(summariesPath);
    try {
      summaryDb.exec(
        "CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, status TEXT)",
      );
      const insert = summaryDb.prepare(
        "INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?)",
      );
      insert.run(worker1, parentId, "CASCADE_RUN_STATUS_RUNNING");
      insert.run(worker2, parentId, "CASCADE_RUN_STATUS_RUNNING");
    } finally {
      summaryDb.close();
    }

    const workerTranscriptPath = (id: string) =>
      path.join(
        home,
        ".gemini",
        "antigravity-cli",
        "brain",
        id,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
    for (const id of [worker1, worker2]) {
      const file = workerTranscriptPath(id);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(
        file,
        `${JSON.stringify({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content: "[swarm] assigned" })}\n`,
      );
    }

    const { adapter, transports } = fixture({
      environment: { HOME: home, USERPROFILE: home },
      subagentObservationTimeoutMs: 5_000,
    });
    const { session, outputs } = await sessionOf(
      await adapter.open({ kind: "resume", cwd: home, nativeRef: ref(parentId) }),
    );
    try {
      const transport = await start(session, transports);
      transport.handler?.onEvent({
        type: "tool.call",
        toolCallId,
        name: "swarm",
        title: "Run swarm",
        args: {
          action: "add",
          name: "pn",
          n: 2,
          model: "claude-opus-5-5-high",
          brief: "Inspect the assigned slice.",
        },
      });
      const liveDb = new DatabaseSync(nativeBoundaries.nativeConversationDbPath(parentId, home));
      try {
        liveDb.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)").run(1, 132, 3, genericStepPayload);
      } finally {
        liveDb.close();
      }
      transport.handler?.onEvent({
        type: "tool.update",
        toolCallId,
        status: "completed",
      });

      await vi.waitFor(() => {
        expect(events(outputs)).toContainEqual(
          expect.objectContaining({
            type: "item.completed",
            snapshot: expect.objectContaining({
              item: expect.objectContaining({
                type: "subagentDelegation",
                operation: "spawn",
                prompt: "Inspect the assigned slice.",
                subagents: [
                  expect.objectContaining({
                    subagentId: worker1,
                    nativeSubagentId: worker1,
                    description: "pn-1",
                    role: "worker",
                    model: "claude-opus-5-5",
                    reasoningEffort: "high",
                    background: true,
                    status: "running",
                  }),
                  expect.objectContaining({
                    subagentId: worker2,
                    nativeSubagentId: worker2,
                    description: "pn-2",
                    role: "worker",
                    model: "claude-opus-5-5",
                    reasoningEffort: "high",
                    background: true,
                    status: "running",
                  }),
                ],
              }),
            }),
          }),
        );
      });

      const doneDb = new DatabaseSync(summariesPath);
      try {
        const update = doneDb.prepare(
          "UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE' WHERE conversation_id = ?",
        );
        update.run(worker1);
        update.run(worker2);
      } finally {
        doneDb.close();
      }
      for (const [id, reply] of [
        [worker1, "@coordinator [done] slice 1 ok"],
        [worker2, "@coordinator [done] slice 2 ok"],
      ] as const) {
        await writeFile(
          workerTranscriptPath(id),
          [
            {
              step_index: 0,
              source: "SYSTEM",
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "[swarm]",
            },
            {
              step_index: 1,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              status: "DONE",
              tool_calls: [{ name: "post_message", args: { text: JSON.stringify(reply) } }],
            },
            {
              step_index: 2,
              source: "MODEL",
              type: "GENERIC",
              status: "DONE",
              content: '{"status":"posted","seq":2}',
            },
          ]
            .map((step) => JSON.stringify(step))
            .join("\n") + "\n",
        );
      }

      await vi.waitFor(() => {
        expect(events(outputs)).toContainEqual({
          type: "subagent.state.changed",
          nativeSubagentId: worker1,
          status: "completed",
          resultSummary: "@coordinator [done] slice 1 ok",
        });
        expect(events(outputs)).toContainEqual({
          type: "subagent.state.changed",
          nativeSubagentId: worker2,
          status: "completed",
          resultSummary: "@coordinator [done] slice 2 ok",
        });
      });

      transport.result.resolve({ stopReason: "end_turn" });
      await completed(outputs);
    } finally {
      await session.close();
    }
  });
});

describe("Antigravity non-blocking schedule decoupling", () => {
  interface TrackedPrompt {
    parts: readonly AntigravityPromptInputPart[];
    handler: AntigravityActivePromptHandler;
    deferred: ReturnType<typeof deferred<AntigravityPromptResult>>;
    parked: boolean;
  }

  function enableParking(transport: FakeTransport) {
    const prompts: TrackedPrompt[] = [];
    let active: TrackedPrompt | null = null;
    const parked = new Set<TrackedPrompt>();
    transport.prompt = vi.fn(
      (parts: readonly AntigravityPromptInputPart[], handler: AntigravityActivePromptHandler) => {
        const entry: TrackedPrompt = {
          parts,
          handler,
          deferred: deferred<AntigravityPromptResult>(),
          parked: false,
        };
        active = entry;
        prompts.push(entry);
        transport.parts = parts;
        transport.handler = handler;
        transport.result = entry.deferred;
        void entry.deferred.promise
          .then(
            () => {
              if (active === entry) {
                active = null;
                transport.handler = undefined;
              }
              const wasParked = parked.delete(entry);
              if (wasParked && parked.size === 0 && active === null && !transport.isClosed) {
                transport.options.onParkedPromptSettled?.();
              }
            },
            () => {
              if (active === entry) {
                active = null;
                transport.handler = undefined;
              }
              parked.delete(entry);
            },
          )
          .catch(() => undefined);
        return entry.deferred.promise;
      },
    );
    transport.parkActivePrompt = vi.fn(() => {
      if (!active || transport.isClosed) return false;
      active.parked = true;
      parked.add(active);
      active = null;
      transport.handler = undefined;
      return true;
    });
    transport.hasParkedPrompt = vi.fn(() => parked.size > 0);
    transport.close = vi.fn(async () => {
      transport.isClosed = true;
      if (active) active.deferred.resolve({ stopReason: "cancelled" });
      for (const entry of parked) entry.deferred.resolve({ stopReason: "cancelled" });
      parked.clear();
      active = null;
      transport.handler = undefined;
    });
    return { prompts, parked };
  }

  async function appendTranscript(
    home: string,
    sessionId: string,
    step: Record<string, unknown>,
  ): Promise<void> {
    const file = path.join(
      home,
      ".gemini",
      "antigravity-cli",
      "brain",
      sessionId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    await mkdir(path.dirname(file), { recursive: true });
    await fs.promises.appendFile(file, `${JSON.stringify(step)}\n`, "utf8");
  }

  async function makeHome(): Promise<{ home: string; env: NodeJS.ProcessEnv }> {
    const home = await mkdtemp(path.join(os.tmpdir(), "agy-schedule-decouple-"));
    directories.push(home);
    const dataDir = path.join(home, "codexhost-data");
    return {
      home,
      env: {
        HOME: home,
        USERPROFILE: home,
        CODEXHOST_DATA_DIR: dataDir,
      },
    };
  }

  it("completes Turn early for DurationSeconds timer, keeps background work alive, and persists finite prompt window", async () => {
    const { home, env } = await makeHome();
    let controller!: ReturnType<typeof enableParking>;
    const { adapter, transports } = fixture(
      {
        environment: env,
        backgroundWaitSettleMs: 15,
        backgroundWaitFallbackMs: 60,
        backgroundWaitRetryDelaysMs: [15, 25, 40],
      },
      (transport) => {
        controller = enableParking(transport);
      },
    );
    const { session, outputs } = await sessionOf(await adapter.open({ kind: "create", cwd: home }));
    try {
      const transport = await start(session, transports, "t1");
      const sessionId = required(transport.sessionId);
      const handler = required(controller.prompts[0]?.handler);

      handler.onEvent({
        type: "tool.call",
        toolCallId: "sched-1",
        name: "schedule",
        args: { DurationSeconds: 172_800, Prompt: "Check status in 48h" },
        status: "in_progress",
      });
      handler.onEvent({
        type: "tool.update",
        toolCallId: "sched-1",
        status: "completed",
        rawOutput: "Tool is running as a background task with task id: sess/timer-48h",
      });
      handler.onEvent({ type: "agent.text", text: "Timer scheduled for 48 hours." });
      await appendTranscript(home, sessionId, {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_200, size: 100_000 });

      // Underlying session/prompt is never resolved, yet the turn completes promptly.
      await completed(outputs, "t1", 2_000);
      expect(transport.parkActivePrompt).toHaveBeenCalledTimes(1);
      expect(session.hasBackgroundWork()).toBe(true);

      const windows = await readPromptWindows(sessionId, env);
      expect(windows).toHaveLength(1);
      expect(Number.isFinite(windows[0]!.returnedAtMs)).toBe(true);
      expect(windows[0]!.returnedAtMs).toBeGreaterThanOrEqual(windows[0]!.submittedAtMs);
    } finally {
      await session.close();
    }
  });

  it("allows subsequent turn.start while parked, parks follow-up turn under active timer, and clears background work on manage_task(kill)", async () => {
    const { home, env } = await makeHome();
    let controller!: ReturnType<typeof enableParking>;
    const { adapter, transports } = fixture(
      {
        environment: env,
        backgroundWaitSettleMs: 15,
        backgroundWaitFallbackMs: 60,
        backgroundWaitRetryDelaysMs: [15, 25, 40],
      },
      (transport) => {
        controller = enableParking(transport);
      },
    );
    const { session, outputs } = await sessionOf(await adapter.open({ kind: "create", cwd: home }));
    try {
      const transport = await start(session, transports, "t1");
      const sessionId = required(transport.sessionId);

      // Turn 1: schedule a 48h timer and reply.
      const h1 = required(controller.prompts[0]?.handler);
      h1.onEvent({
        type: "tool.call",
        toolCallId: "sched-1",
        name: "schedule",
        args: { DurationSeconds: 172_800, Prompt: "Remind me in 48h" },
        status: "in_progress",
      });
      h1.onEvent({
        type: "tool.update",
        toolCallId: "sched-1",
        status: "completed",
        rawOutput: "Tool is running as a background task with task id: sess/timer-48h",
      });
      h1.onEvent({ type: "agent.text", text: "Scheduled." });
      await appendTranscript(home, sessionId, {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_000, size: 100_000 });
      await completed(outputs, "t1", 2_000);
      expect(session.hasBackgroundWork()).toBe(true);

      // Turn 2: immediately send a follow-up turn while Turn 1's prompt is still parked.
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t2"),
          input: [{ type: "text", text: "Read README.md" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t2" } });
      await vi.waitFor(() => expect(controller.prompts).toHaveLength(2));

      // Mirror real agy: Turn 2 supersedes Turn 1's parked prompt on the wire.
      controller.prompts[0]!.deferred.resolve({ stopReason: "end_turn" });
      await setImmediate();

      // Turn 2 reads a file and replies without calling schedule; the original 48h timer still keeps
      // Turn 2's prompt open in agy, so Turn 2 also settles early.
      const h2 = required(controller.prompts[1]?.handler);
      h2.onEvent({
        type: "tool.call",
        toolCallId: "read-1",
        name: "read_file",
        args: { Path: "README.md" },
        status: "in_progress",
      });
      h2.onEvent({
        type: "tool.update",
        toolCallId: "read-1",
        status: "completed",
        rawOutput: "# Project",
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_500, size: 100_000 });
      h2.onEvent({ type: "agent.text", text: "README describes the project." });
      await appendTranscript(home, sessionId, {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_800, size: 100_000 });
      await completed(outputs, "t2", 2_000);
      expect(transport.parkActivePrompt).toHaveBeenCalledTimes(2);
      expect(session.hasBackgroundWork()).toBe(true);

      // Turn 3: kill the timer via manage_task and return end_turn normally.
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t3"),
          input: [{ type: "text", text: "Cancel the timer" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t3" } });
      await vi.waitFor(() => expect(controller.prompts).toHaveLength(3));
      controller.prompts[1]!.deferred.resolve({ stopReason: "end_turn" });
      await setImmediate();

      const h3 = required(controller.prompts[2]?.handler);
      h3.onEvent({
        type: "tool.call",
        toolCallId: "kill-1",
        name: "manage_task",
        args: { Action: "kill", TaskId: "timer-48h" },
        status: "in_progress",
      });
      h3.onEvent({
        type: "tool.update",
        toolCallId: "kill-1",
        status: "completed",
        rawOutput: 'Task "timer-48h" killed',
      });
      h3.onEvent({ type: "agent.text", text: "Timer cancelled." });
      h3.onResponse?.();
      controller.prompts[2]!.deferred.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t3", 2_000);
      expect(session.hasBackgroundWork()).toBe(false);
    } finally {
      await session.close();
    }
  });

  it("publishes timer wake after early settle as turn.autonomous.completed without duplicating when old prompt later resolves", async () => {
    const { home, env } = await makeHome();
    const sessionId = randomUUID();
    const db = await createNativeHistoryDatabase(home, sessionId);
    let controller!: ReturnType<typeof enableParking>;
    try {
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      userStep(db, 0, "Set a short timer");

      const { adapter, transports } = fixture(
        {
          environment: env,
          backgroundWaitSettleMs: 15,
          backgroundWaitFallbackMs: 60,
          backgroundWaitRetryDelaysMs: [15, 25, 40],
        },
        (transport) => {
          controller = enableParking(transport);
        },
      );
      const { session, outputs } = await sessionOf(
        await adapter.open({ kind: "resume", cwd: home, nativeRef: ref(sessionId) }),
      );
      try {
        const transport = await start(session, transports, "t1");
        const h1 = required(controller.prompts[0]?.handler);
        h1.onEvent({
          type: "tool.call",
          toolCallId: "sched-short",
          name: "schedule",
          args: { DurationSeconds: 15, Prompt: "Wake up and report" },
          status: "in_progress",
        });
        h1.onEvent({
          type: "tool.update",
          toolCallId: "sched-short",
          status: "completed",
          rawOutput: "Tool is running as a background task with task id: sess/timer-15s",
        });
        h1.onEvent({ type: "agent.text", text: "Waiting 15 seconds." });
        await appendTranscript(home, sessionId, {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
        });
        transport.eventHandler?.({ type: "usage.context", used: 900, size: 100_000 });
        await completed(outputs, "t1", 2_000);

        const windows = await readPromptWindows(sessionId, env);
        expect(windows).toHaveLength(1);
        const wakeAtMs = windows[0]!.returnedAtMs + 50;

        // Timer fires while Turn 1 is parked: SQLite records wake step after returnedAtMs.
        systemStep(db, 2, "timer-wake");
        answerStep(db, 3, "Timer fired!", "timer-wake");
        stampStep(db, 2, wakeAtMs);
        transport.eventHandler?.({ type: "agent.text", text: "Timer fired!" });

        await vi.waitFor(
          () =>
            expect(
              events(outputs).filter((event) => event.type === "turn.autonomous.completed"),
            ).toHaveLength(1),
          { timeout: 3_000 },
        );
        const autonomous = events(outputs).find(
          (event) => event.type === "turn.autonomous.completed",
        );
        assert(autonomous?.type === "turn.autonomous.completed");
        expect(autonomous.snapshot.nativeTurnRef.nativeTurnKey).toBe("wake-2");

        // Underlying parked session/prompt eventually resolves after the wake finishes.
        controller.prompts[0]!.deferred.resolve({ stopReason: "end_turn" });
        await setImmediate();
        expect(transport.hasParkedPrompt?.()).toBe(false);
        expect(events(outputs).filter((event) => event.type === "turn.completed")).toHaveLength(1);
        expect(
          events(outputs).filter((event) => event.type === "turn.autonomous.completed"),
        ).toHaveLength(1);
        expect(events(outputs).filter((event) => event.type === "session.faulted")).toEqual([]);
      } finally {
        await session.close();
      }
    } finally {
      db.close();
    }
  });

  it("handles both non-daemon and daemon CronExpression schedules accurately", async () => {
    const { home, env } = await makeHome();
    let controller!: ReturnType<typeof enableParking>;
    const { adapter, transports } = fixture(
      {
        environment: env,
        backgroundWaitSettleMs: 15,
        backgroundWaitFallbackMs: 60,
        backgroundWaitRetryDelaysMs: [15, 25, 40],
      },
      (transport) => {
        controller = enableParking(transport);
      },
    );
    const { session, outputs } = await sessionOf(await adapter.open({ kind: "create", cwd: home }));
    try {
      // Non-daemon cron (IsDaemon omitted / false): settles early without blocking Turn completion.
      const transport = await start(session, transports, "t-nondaemon");
      const sessionId = required(transport.sessionId);
      const h1 = required(controller.prompts[0]?.handler);
      h1.onEvent({
        type: "tool.call",
        toolCallId: "cron-fg",
        name: "schedule",
        args: { CronExpression: "*/5 * * * *", Prompt: "Poll every 5m" },
        status: "in_progress",
      });
      h1.onEvent({
        type: "tool.update",
        toolCallId: "cron-fg",
        status: "completed",
        rawOutput: "Tool is running as a background task with task id: sess/cron-fg-1",
      });
      h1.onEvent({ type: "agent.text", text: "Non-daemon cron active." });
      await appendTranscript(home, sessionId, {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_100, size: 100_000 });
      await completed(outputs, "t-nondaemon", 2_000);
      expect(transport.parkActivePrompt).toHaveBeenCalledTimes(1);
      expect(session.hasBackgroundWork()).toBe(true);

      // Kill the non-daemon cron before testing IsDaemon: true.
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t-kill-fg"),
          input: [{ type: "text", text: "Kill non-daemon cron" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t-kill-fg" } });
      await vi.waitFor(() => expect(controller.prompts).toHaveLength(2));
      controller.prompts[0]!.deferred.resolve({ stopReason: "end_turn" });
      await setImmediate();
      const h2 = required(controller.prompts[1]?.handler);
      h2.onEvent({
        type: "tool.call",
        toolCallId: "kill-fg",
        name: "manage_task",
        args: { Action: "kill", TaskId: "cron-fg-1" },
        status: "completed",
        rawOutput: 'Task "cron-fg-1" killed',
      });
      h2.onResponse?.();
      controller.prompts[1]!.deferred.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t-kill-fg", 2_000);
      expect(session.hasBackgroundWork()).toBe(false);

      // Daemon cron (IsDaemon: true): official end_turn returns normally, keeping hasBackgroundWork() true.
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t-daemon-1"),
          input: [{ type: "text", text: "Start daemon cron" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t-daemon-1" } });
      await vi.waitFor(() => expect(controller.prompts).toHaveLength(3));
      const h3 = required(controller.prompts[2]?.handler);
      h3.onEvent({
        type: "tool.call",
        toolCallId: "cron-daemon-1",
        name: "schedule",
        args: { CronExpression: "0 * * * *", IsDaemon: true, Prompt: "Hourly daemon" },
        status: "completed",
        rawOutput: "Tool is running as a background task with task id: sess/daemon-1",
      });
      h3.onEvent({ type: "agent.text", text: "Daemon cron running." });
      h3.onResponse?.();
      controller.prompts[2]!.deferred.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t-daemon-1", 2_000);
      expect(transport.parkActivePrompt).toHaveBeenCalledTimes(1);
      expect(session.hasBackgroundWork()).toBe(true);

      // Clear via manage_task(kill).
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t-daemon-kill"),
          input: [{ type: "text", text: "Kill daemon cron" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t-daemon-kill" } });
      await vi.waitFor(() => expect(controller.prompts).toHaveLength(4));
      const h4 = required(controller.prompts[3]?.handler);
      h4.onEvent({
        type: "tool.call",
        toolCallId: "kill-daemon-1",
        name: "manage_task",
        args: { Action: "kill", TaskId: "daemon-1" },
        status: "completed",
        rawOutput: 'Task "daemon-1" killed',
      });
      h4.onResponse?.();
      controller.prompts[3]!.deferred.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t-daemon-kill", 2_000);
      expect(session.hasBackgroundWork()).toBe(false);

      // Clear via manage_task(list) reporting no background tasks.
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t-daemon-2"),
          input: [{ type: "text", text: "Start second daemon cron" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t-daemon-2" } });
      await vi.waitFor(() => expect(controller.prompts).toHaveLength(5));
      const h5 = required(controller.prompts[4]?.handler);
      h5.onEvent({
        type: "tool.call",
        toolCallId: "cron-daemon-2",
        name: "schedule",
        args: { CronExpression: "0 * * * *", IsDaemon: true, Prompt: "Hourly daemon 2" },
        status: "completed",
        rawOutput: "Tool is running as a background task with task id: sess/daemon-2",
      });
      h5.onResponse?.();
      controller.prompts[4]!.deferred.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t-daemon-2", 2_000);
      expect(session.hasBackgroundWork()).toBe(true);

      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t-daemon-list"),
          input: [{ type: "text", text: "List tasks" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t-daemon-list" } });
      await vi.waitFor(() => expect(controller.prompts).toHaveLength(6));
      const h6 = required(controller.prompts[5]?.handler);
      h6.onEvent({
        type: "tool.call",
        toolCallId: "list-empty",
        name: "manage_task",
        args: { Action: "list" },
        status: "completed",
        rawOutput: "No background tasks are currently running.",
      });
      h6.onResponse?.();
      controller.prompts[5]!.deferred.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t-daemon-list", 2_000);
      expect(session.hasBackgroundWork()).toBe(false);

      // Clear via turn.cancel (agy session/cancel kills background tasks).
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t-daemon-3"),
          input: [{ type: "text", text: "Start third daemon cron" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t-daemon-3" } });
      await vi.waitFor(() => expect(controller.prompts).toHaveLength(7));
      const h7 = required(controller.prompts[6]?.handler);
      h7.onEvent({
        type: "tool.call",
        toolCallId: "cron-daemon-3",
        name: "schedule",
        args: { CronExpression: "0 * * * *", IsDaemon: true, Prompt: "Hourly daemon 3" },
        status: "completed",
        rawOutput: "Tool is running as a background task with task id: sess/daemon-3",
      });
      h7.onResponse?.();
      controller.prompts[6]!.deferred.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t-daemon-3", 2_000);
      expect(session.hasBackgroundWork()).toBe(true);

      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t-cancel"),
          input: [{ type: "text", text: "Cancel me" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t-cancel" } });
      await vi.waitFor(() => expect(controller.prompts).toHaveLength(8));
      expect(await session.execute({ type: "turn.cancel", turnId: turnId("t-cancel") })).toEqual({
        ok: true,
        value: { cancellationRequested: true },
      });
      controller.prompts[7]!.deferred.resolve({ stopReason: "cancelled" });
      await completed(outputs, "t-cancel", 2_000);
      expect(session.hasBackgroundWork()).toBe(false);
    } finally {
      await session.close();
    }
  });

  it("does not settle early while a non-daemon run_command is still running alongside a schedule", async () => {
    const { home, env } = await makeHome();
    let controller!: ReturnType<typeof enableParking>;
    const { adapter, transports } = fixture(
      {
        environment: env,
        backgroundWaitSettleMs: 15,
        backgroundWaitFallbackMs: 50,
        backgroundWaitRetryDelaysMs: [15, 20],
      },
      (transport) => {
        controller = enableParking(transport);
      },
    );
    const { session, outputs } = await sessionOf(await adapter.open({ kind: "create", cwd: home }));
    try {
      const transport = await start(session, transports, "t1");
      const sessionId = required(transport.sessionId);
      const handler = required(controller.prompts[0]?.handler);

      handler.onEvent({
        type: "tool.call",
        toolCallId: "sched-1",
        name: "schedule",
        args: { DurationSeconds: 172_800, Prompt: "Check in 48h" },
        status: "completed",
        rawOutput: "Tool is running as a background task with task id: sess/timer-48h",
      });
      handler.onEvent({
        type: "tool.call",
        toolCallId: "cmd-1",
        name: "run_command",
        args: { CommandLine: "sleep 15", IsDaemon: false },
        status: "in_progress",
      });
      handler.onEvent({ type: "agent.text", text: "Waiting for command to finish..." });
      await appendTranscript(home, sessionId, {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_100, size: 100_000 });

      // Wait longer than settleMs + fallbackMs: must NOT settle while non-daemon command is active.
      await new Promise((resolve) => setTimeout(resolve, 140));
      expect(events(outputs).filter((event) => event.type === "turn.completed")).toHaveLength(0);
      expect(transport.parkActivePrompt).not.toHaveBeenCalled();

      // Now finish the command and deliver the final assistant reply.
      handler.onEvent({
        type: "tool.update",
        toolCallId: "cmd-1",
        status: "completed",
        rawOutput: { output: "done", exit_code: 0 },
      });
      handler.onEvent({ type: "agent.text", text: "Command finished; timer remains scheduled." });
      await appendTranscript(home, sessionId, {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_400, size: 100_000 });

      await completed(outputs, "t1", 2_000);
      expect(transport.parkActivePrompt).toHaveBeenCalledTimes(1);
      expect(session.hasBackgroundWork()).toBe(true);
    } finally {
      await session.close();
    }
  });

  it("clears non-daemon schedules when the last parked prompt resolves naturally without clearing daemon crons or park-replace", async () => {
    const { home, env } = await makeHome();
    let controller!: ReturnType<typeof enableParking>;
    const { adapter, transports } = fixture(
      {
        environment: env,
        backgroundWaitSettleMs: 15,
        backgroundWaitFallbackMs: 60,
        backgroundWaitRetryDelaysMs: [15, 25, 40],
      },
      (transport) => {
        controller = enableParking(transport);
      },
    );
    const { session, outputs } = await sessionOf(await adapter.open({ kind: "create", cwd: home }));
    try {
      const transport = await start(session, transports, "t-cron-only");
      const sessionId = required(transport.sessionId);
      const h1 = required(controller.prompts[0]?.handler);
      h1.onEvent({
        type: "tool.call",
        toolCallId: "cron-fg-1",
        name: "schedule",
        args: { CronExpression: "*/5 * * * *", Prompt: "Check status" },
        status: "completed",
        rawOutput: "Tool is running as a background task with task id: sess/cron-fg-1",
      });
      h1.onEvent({ type: "agent.text", text: "Non-daemon cron scheduled." });
      await appendTranscript(home, sessionId, {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_000, size: 100_000 });
      await completed(outputs, "t-cron-only", 2_000);
      expect(session.hasBackgroundWork()).toBe(true);

      // Parked prompt resolves naturally with no active replacement prompt -> clears non-daemon cron.
      controller.prompts[0]!.deferred.resolve({ stopReason: "end_turn" });
      await vi.waitFor(() => expect(session.hasBackgroundWork()).toBe(false));

      // Mixed non-daemon + daemon cron: natural resolve clears only the non-daemon cron.
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t-mixed"),
          input: [{ type: "text", text: "Start both crons" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t-mixed" } });
      await vi.waitFor(() => expect(controller.prompts).toHaveLength(2));
      const h2 = required(controller.prompts[1]?.handler);
      h2.onEvent({
        type: "tool.call",
        toolCallId: "cron-fg-2",
        name: "schedule",
        args: { CronExpression: "*/5 * * * *", Prompt: "Temporary poll" },
        status: "completed",
        rawOutput: "Tool is running as a background task with task id: sess/cron-fg-2",
      });
      h2.onEvent({
        type: "tool.call",
        toolCallId: "cron-daemon-keep",
        name: "schedule",
        args: { CronExpression: "0 * * * *", IsDaemon: true, Prompt: "Hourly daemon" },
        status: "completed",
        rawOutput: "Tool is running as a background task with task id: sess/daemon-keep",
      });
      h2.onEvent({ type: "agent.text", text: "Both crons running." });
      await appendTranscript(home, sessionId, {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_300, size: 100_000 });
      await completed(outputs, "t-mixed", 2_000);
      expect(session.hasBackgroundWork()).toBe(true);

      // park-replace: start t-replace before resolving prompts[1]; non-daemon cron stays alive until t-replace finishes.
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t-replace"),
          input: [{ type: "text", text: "Follow up while parked" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t-replace" } });
      await vi.waitFor(() => expect(controller.prompts).toHaveLength(3));
      controller.prompts[1]!.deferred.resolve({ stopReason: "end_turn" });
      await setImmediate();
      expect(session.hasBackgroundWork()).toBe(true);

      const h3 = required(controller.prompts[2]?.handler);
      h3.onEvent({ type: "agent.text", text: "Still polling." });
      await appendTranscript(home, sessionId, {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        status: "DONE",
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_600, size: 100_000 });
      await completed(outputs, "t-replace", 2_000);
      expect(session.hasBackgroundWork()).toBe(true);

      // Natural resolve clears cron-fg-2 but preserves cron-daemon-keep.
      controller.prompts[2]!.deferred.resolve({ stopReason: "end_turn" });
      await vi.waitFor(() => expect(transport.hasParkedPrompt?.()).toBe(false));
      expect(session.hasBackgroundWork()).toBe(true);

      // Killing the daemon cron now leaves zero active schedules.
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t-kill-daemon"),
          input: [{ type: "text", text: "Kill daemon" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t-kill-daemon" } });
      await vi.waitFor(() => expect(controller.prompts).toHaveLength(4));
      const h4 = required(controller.prompts[3]?.handler);
      h4.onEvent({
        type: "tool.call",
        toolCallId: "kill-daemon",
        name: "manage_task",
        args: { Action: "kill", TaskId: "daemon-keep" },
        status: "completed",
        rawOutput: 'Task "daemon-keep" killed',
      });
      h4.onResponse?.();
      controller.prompts[3]!.deferred.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t-kill-daemon", 2_000);
      expect(session.hasBackgroundWork()).toBe(false);
    } finally {
      await session.close();
    }
  });

  it("routes autonomous wake permissions and questions to a valid wake owner after parking without relaxing session checks", async () => {
    const { home, env } = await makeHome();
    let controller!: ReturnType<typeof enableParking>;
    const { adapter, transports } = fixture(
      {
        environment: env,
        backgroundWaitSettleMs: 15,
        backgroundWaitFallbackMs: 60,
        backgroundWaitRetryDelaysMs: [15, 25, 40],
      },
      (transport) => {
        controller = enableParking(transport);
      },
    );
    const { session, outputs } = await sessionOf(await adapter.open({ kind: "create", cwd: home }));
    try {
      const transport = await start(session, transports, "t-park");
      const sessionId = required(transport.sessionId);
      const h1 = required(controller.prompts[0]?.handler);

      h1.onEvent({
        type: "tool.call",
        toolCallId: "sched-wake",
        name: "schedule",
        args: { DurationSeconds: 120, Prompt: "Run check" },
        status: "completed",
        rawOutput: "Tool is running as a background task with task id: sess/wake-timer",
      });
      h1.onEvent({ type: "agent.text", text: "Waiting." });
      await appendTranscript(home, sessionId, {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_000, size: 100_000 });
      await completed(outputs, "t-park", 2_000);
      expect(transport.hasParkedPrompt?.()).toBe(true);

      // Wrong sessionId must still be rejected.
      await expect(
        required(transport.interactionHandler).onPermission({
          sessionId: "wrong-session",
          toolCall: { toolCallId: "wake-wrong", name: "run_command", kind: "execute" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        }),
      ).resolves.toEqual({ outcome: { outcome: "cancelled" } });

      // Autonomous wake emits a tool call, permission request, and question while Turn 1 is parked.
      transport.eventHandler?.({
        type: "tool.call",
        toolCallId: "wake-cmd-1",
        name: "run_command",
        kind: "execute",
        args: { command: "echo hi" },
        status: "in_progress",
      });
      const permissionPromise = required(transport.interactionHandler).onPermission({
        sessionId,
        toolCall: { toolCallId: "wake-cmd-1", name: "run_command", kind: "execute" },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      });
      const questionPromise = required(transport.interactionHandler).onElicitation({
        sessionId,
        toolCallId: "wake-ask-1",
        mode: "form",
        message: "Proceed?",
        requestedSchema: {
          type: "object",
          properties: { confirm: { type: "string", title: "Confirm" } },
        },
      } as Parameters<AntigravityActivePromptHandler["onElicitation"]>[0]);

      await vi.waitFor(() =>
        expect(outputs.filter((output) => output.kind === "interaction")).toHaveLength(2),
      );
      const wakeInteractions = outputs.flatMap((output) =>
        output.kind === "interaction" ? [output.interaction] : [],
      );
      const approval = wakeInteractions.find((item) => item.type === "approval");
      const question = wakeInteractions.find((item) => item.type === "question");
      assert(approval?.type === "approval");
      assert(question?.type === "question");
      expect(approval.turnId).not.toBe("t-park");
      expect(question.turnId).toBe(approval.turnId);
      expect(events(outputs)).toContainEqual({
        type: "turn.autonomous.started",
        turnId: approval.turnId,
        input: [],
      });

      expect(
        await session.execute({
          type: "interaction.respond",
          interactionId: approval.interactionId,
          response: { type: "approval", actionId: "allow" },
        }),
      ).toEqual({ ok: true, value: { accepted: true } });
      await expect(permissionPromise).resolves.toEqual({
        outcome: { outcome: "selected", optionId: "allow" },
      });
      // Wake owner stays open until its remaining question is answered.
      expect(
        events(outputs).some(
          (event) => event.type === "turn.completed" && event.turnId === approval.turnId,
        ),
      ).toBe(false);

      expect(
        await session.execute({
          type: "interaction.respond",
          interactionId: question.interactionId,
          response: { type: "question", answers: { confirm: ["yes"] }, cancelled: false },
        }),
      ).toEqual({ ok: true, value: { accepted: true } });
      await expect(questionPromise).resolves.toEqual({
        action: "accept",
        content: { confirm: "yes" },
      });
      expect(events(outputs)).toContainEqual({
        type: "turn.completed",
        turnId: approval.turnId,
        ephemeral: true,
        outcome: { status: "succeeded" },
      });

      // Late permission for the already-settled wake tool must be cancelled.
      await expect(
        required(transport.interactionHandler).onPermission({
          sessionId,
          toolCall: { toolCallId: "wake-cmd-1", name: "run_command", kind: "execute" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        }),
      ).resolves.toEqual({ outcome: { outcome: "cancelled" } });

      // Follow-up user turn succeeds cleanly after wake interaction completes.
      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t-after-wake"),
          input: [{ type: "text", text: "All good" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t-after-wake" } });
      await vi.waitFor(() => expect(controller.prompts).toHaveLength(2));
      controller.prompts[1]!.handler.onResponse?.();
      controller.prompts[1]!.deferred.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t-after-wake", 2_000);
    } finally {
      await session.close();
    }
  });

  it("blocks early settle while a non-daemon run_command backgrounded past WaitMsBeforeAsync is still running alongside a schedule", async () => {
    const { home, env } = await makeHome();
    let controller!: ReturnType<typeof enableParking>;
    const { adapter, transports } = fixture(
      {
        environment: env,
        backgroundWaitSettleMs: 15,
        backgroundWaitFallbackMs: 60,
        backgroundWaitRetryDelaysMs: [15, 25, 40],
      },
      (transport) => {
        controller = enableParking(transport);
      },
    );
    const { session, outputs } = await sessionOf(await adapter.open({ kind: "create", cwd: home }));
    try {
      const transport = await start(session, transports, "t-bg-cmd");
      const sessionId = required(transport.sessionId);
      const h1 = required(controller.prompts[0]?.handler);

      h1.onEvent({
        type: "tool.call",
        toolCallId: "sched-bg-1",
        name: "schedule",
        status: "completed",
        args: { DurationSeconds: 180, Prompt: "check release" },
        rawOutput: `Tool is running as a background task with task id: ${sessionId}/task-10`,
      });
      h1.onEvent({
        type: "tool.call",
        toolCallId: "cmd-bg-1",
        name: "run_command",
        kind: "execute",
        status: "in_progress",
        args: { CommandLine: "sleep 12 && echo ok", WaitMsBeforeAsync: 10000 },
      });
      // Command exceeds WaitMsBeforeAsync and settles on ACP as completed while running in background.
      h1.onEvent({
        type: "tool.update",
        toolCallId: "cmd-bg-1",
        status: "completed",
        rawOutput: `Tool is running as a background task with task id: ${sessionId}/task-11`,
      });
      h1.onEvent({
        type: "agent.text",
        text: "Command moved to background, waiting for output...",
      });
      await appendTranscript(home, sessionId, {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [],
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_100, size: 100_000 });

      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(
        events(outputs).some(
          (event) => event.type === "turn.completed" && event.turnId === "t-bg-cmd",
        ),
      ).toBe(false);

      // Once transcript records background command completion and the model posts its final reply,
      // the Turn settles cleanly on the remaining schedule.
      await appendTranscript(home, sessionId, {
        step_index: 2,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `Task id "${sessionId}/task-11" finished with result:\nCommand exited with code 0.`,
      });
      h1.onEvent({ type: "agent.text", text: "Command finished successfully." });
      await appendTranscript(home, sessionId, {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [],
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_500, size: 100_000 });

      await completed(outputs, "t-bg-cmd", 2_000);
      expect(transport.hasParkedPrompt?.()).toBe(true);
      expect(session.hasBackgroundWork()).toBe(true);
    } finally {
      await session.close();
    }
  });

  it("settles a non-schedule Turn when transcript confirms DONE even if session/prompt never resolves, and accepts follow-up turn.start", async () => {
    const { home, env } = await makeHome();
    let controller!: ReturnType<typeof enableParking>;
    const { adapter, transports } = fixture(
      {
        environment: env,
        backgroundWaitSettleMs: 15,
        backgroundWaitFallbackMs: 60,
        backgroundWaitRetryDelaysMs: [15, 25, 40],
      },
      (transport) => {
        controller = enableParking(transport);
      },
    );
    const { session, outputs } = await sessionOf(await adapter.open({ kind: "create", cwd: home }));
    try {
      const transport = await start(session, transports, "t-no-sched-done");
      const sessionId = required(transport.sessionId);
      const h1 = required(controller.prompts[0]?.handler);

      h1.onEvent({ type: "agent.text", text: "Done — ready for your next input." });
      await appendTranscript(home, sessionId, {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [],
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_200, size: 100_000 });

      await completed(outputs, "t-no-sched-done", 2_000);
      expect(transport.parkActivePrompt).toHaveBeenCalledTimes(1);

      expect(
        await session.execute({
          type: "turn.start",
          turnId: turnId("t-no-sched-followup"),
          input: [{ type: "text", text: "Proceed to step 2" }],
        }),
      ).toEqual({ ok: true, value: { turnId: "t-no-sched-followup" } });
      await vi.waitFor(() => expect(controller.prompts).toHaveLength(2));
      controller.prompts[1]!.handler.onResponse?.();
      controller.prompts[1]!.deferred.resolve({ stopReason: "end_turn" });
      await completed(outputs, "t-no-sched-followup", 2_000);
    } finally {
      await session.close();
    }
  });

  it("does not settle a non-schedule Turn while a non-daemon background run_command is still running", async () => {
    const { home, env } = await makeHome();
    let controller!: ReturnType<typeof enableParking>;
    const { adapter, transports } = fixture(
      {
        environment: env,
        backgroundWaitSettleMs: 15,
        backgroundWaitFallbackMs: 60,
        backgroundWaitRetryDelaysMs: [15, 25, 40],
      },
      (transport) => {
        controller = enableParking(transport);
      },
    );
    const { session, outputs } = await sessionOf(await adapter.open({ kind: "create", cwd: home }));
    try {
      const transport = await start(session, transports, "t-no-sched-bg-cmd");
      const sessionId = required(transport.sessionId);
      const h1 = required(controller.prompts[0]?.handler);

      h1.onEvent({
        type: "tool.call",
        toolCallId: "cmd-no-sched-1",
        name: "run_command",
        kind: "execute",
        status: "in_progress",
        args: { CommandLine: "sleep 12 && echo ok", WaitMsBeforeAsync: 10000 },
      });
      h1.onEvent({
        type: "tool.update",
        toolCallId: "cmd-no-sched-1",
        status: "completed",
        rawOutput: `Tool is running as a background task with task id: ${sessionId}/task-21`,
      });
      h1.onEvent({ type: "agent.text", text: "Waiting for background command..." });
      await appendTranscript(home, sessionId, {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [],
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_100, size: 100_000 });

      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(
        events(outputs).some(
          (event) => event.type === "turn.completed" && event.turnId === "t-no-sched-bg-cmd",
        ),
      ).toBe(false);

      await appendTranscript(home, sessionId, {
        step_index: 2,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `Task id "${sessionId}/task-21" finished with result:\nCommand exited with code 0.`,
      });
      h1.onEvent({ type: "agent.text", text: "Background command finished." });
      await appendTranscript(home, sessionId, {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [],
      });
      transport.eventHandler?.({ type: "usage.context", used: 1_500, size: 100_000 });

      await completed(outputs, "t-no-sched-bg-cmd", 2_000);
      expect(transport.parkActivePrompt).toHaveBeenCalledTimes(1);
    } finally {
      await session.close();
    }
  });
});
